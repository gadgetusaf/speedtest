import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fromHash, toHash, type FromHome } from "../../web/home/back.ts";
import { about, cleanAbout, cleanSite, HomeError, keyFrom, lineRefusal, phoneRefusal, testLine } from "../../web/home/finder.ts";
import { addRoom, freshLine, loadVisit, saveVisit, type Visit } from "../../web/home/rooms.ts";
import { howText, judge, numbers, short, tooSlow, verdict, type Seen } from "../../web/home/verdict.ts";

const seen = (phone: number, line: number, more: Partial<Seen> = {}): Seen => ({
  phone: { download: phone, upload: phone }, line: { download: line, upload: line },
  how: "cable", port: 0, crowded: false, busy: false, vpn: false, slow: false, ...more,
});

test("the limits are 80% and 125% of the line, without either itself", () => {
  for (const [phone, kind] of [[79.9, "wifi"], [80, "same"], [100, "same"], [125, "same"], [125.1, "line"], [0, "unclear"]] as const)
    assert.equal(judge(seen(phone, 100), "download"), kind, `${phone}`);
  // 0.8 can't be written exactly in binary, in either order.
  assert.equal(judge(seen(0.8 * 0.3, 0.3), "download"), "same");
  assert.equal(judge(seen(NaN, 100), "download"), "unclear");
});

test("download and upload are judged by themselves, and download leads", () => {
  const v = verdict({ ...seen(1, 1), phone: { download: 50, upload: 300 }, line: { download: 500, upload: 40 } })!;
  assert.deepEqual([v.download, v.upload], ["wifi", "line"]);
  assert.equal(v.headline, "Your Wi-Fi is the limit here.");
  assert.ok(v.notes.includes("For upload: Your internet line is the limit."), v.notes.join("\n"));
  assert.ok(verdict(seen(50, 100))!.notes.includes("The same goes for upload."));
  assert.equal(verdict({ ...seen(1, 1), line: null }), null);
});

test("a finder on Wi-Fi never blames the line", () => {
  for (const phone of [10, 79, 81, 100, 126, 900]) {
    const v = verdict(seen(phone, 100, { how: "wifi" }))!;
    assert.ok(phone < 80 ? v.headline === "The limit is somewhere in your Wi-Fi." : v.download === "unclear", `${phone}: ${v.headline}`);
    assert.doesNotMatch(`${v.headline} ${v.notes.join(" ")}`, /line is/);
  }
});

test("what isn't known is never shown as sure", () => {
  assert.equal(verdict(seen(300, 100, { how: "unknown" }))!.headline, "Your internet line is probably the limit.");
  assert.match(verdict(seen(300, 100, { how: "unknown" }))!.notes.join(), /isn't known if the finder's computer is on a cable/);
  assert.match(verdict(seen(300, 100, { vpn: true }))!.headline, /or the VPN/);
  assert.match(howText("unknown", 0), /isn't known/);
  assert.equal(howText("cable", 1000), "The finder's computer is on a cable with 1,000 Mbps.");
  // A line's result that is too low can't make the line the limit, but the Wi-Fi all the more.
  for (const doubt of [{ crowded: true }, { busy: true }]) {
    assert.equal(judge(seen(300, 100, doubt), "download"), "unclear");
    assert.equal(judge(seen(100, 100, doubt), "download"), "unclear");
    assert.equal(judge(seen(50, 100, doubt), "download"), "wifi");
  }
});

test("a slow computer or port is named", () => {
  assert.equal(judge(seen(50, 100, { slow: true }), "download"), "unclear");
  assert.match(verdict(seen(50, 100, { slow: true }))!.notes[0]!, /too slow itself/);
  assert.equal(judge(seen(300, 100, { slow: true }), "download"), "line");
  assert.ok(tooSlow({ download: 500, upload: 10 }, 1000) && !tooSlow({ download: 499, upload: 10 }, 1000) && !tooSlow({ download: 1e5, upload: 1 }, 0));
  // Both near the port: neither says anything about what is behind it.
  const port = verdict(seen(93, 94, { port: 100 }))!;
  assert.equal(port.download, "unclear");
  assert.match(port.notes[0]!, /network port .*100 Mbps/);
  assert.match(verdict(seen(40, 94, { port: 100 }))!.notes.join(), /runs at 100 Mbps, so the real speeds may be higher/);
  assert.doesNotMatch(verdict(seen(40, 79, { port: 100 }))!.notes.join(), /port/);
});

test("every combination has words, and none that fight each other", () => {
  for (const how of ["cable", "wifi", "unknown"] as const) for (const port of [0, 100, 1000]) for (let bits = 0; bits < 16; bits++)
    for (const down of [10, 90, 100, 500]) for (const up of [10, 100, 500]) {
      const flags = { crowded: !!(bits & 1), busy: !!(bits & 2), vpn: !!(bits & 4), slow: !!(bits & 8) };
      const v = verdict({ how, port, ...flags, phone: { download: down, upload: up }, line: { download: 100, upload: 100 } })!;
      const all = [v.headline, ...v.notes];
      assert.equal(new Set(all).size, all.length, all.join("\n"));
      for (const s of all) assert.match(s, /^[A-Z].*[.)]$/);
      assert.doesNotMatch(all.join(" "), /undefined|NaN|Infinity|\(0/);
      if (v.download === "unclear") assert.notEqual(v.notes[0], "The same goes for upload.");
    }
});

const sent: FromHome = { ...seen(1, 1), at: 1_798_650_000_000, phone: { download: 212.504, upload: 94 }, line: { download: 480, upload: 51.2 }, port: 1000, busy: true };

test("a link carries all of it back", () => {
  const hash = toHash(sent);
  assert.match(hash, /^#inside=1_[0-9a-z]+_212\.5_94_480_51\.2_c_1000_b$/);
  assert.deepEqual(fromHash(hash, sent.at), { ...sent, phone: { download: 212.5, upload: 94 } });
  for (const how of ["cable", "wifi", "unknown"] as const) for (let bits = 0; bits < 16; bits++) {
    const f = { ...sent, phone: { download: 1, upload: 2 }, how, crowded: !!(bits & 1), busy: !!(bits & 2), vpn: !!(bits & 4), slow: !!(bits & 8) };
    assert.deepEqual(fromHash(toHash(f), sent.at), f);
    assert.deepEqual(verdict(fromHash(toHash(f), sent.at)!), verdict(f));
  }
});

test("a link that isn't one, or is damaged", () => {
  const good = toHash(sent);
  for (const other of ["", "#", "#r=1_x", "#homes=1", "home=1", "#HOME=1"]) assert.equal(fromHash(other), undefined, other);
  const bad = [
    "#inside=", good.slice(0, -2), `${good}x`, `${good}_1`, good.replace("=1_", "=2_"), good.replace("212.5", "-1"), good.replace("212.5", "0"), good.replace("212.5", "1e3"),
    good.replace("212.5", "."), good.replace("212.5", "1.2.3"), good.replace("212.5", "9999999"), good.replace("212.5", "٣"), good.replace("_c_", "_x_"), good.replace("_1000_", "_9999999_"),
    good.replace(/_b$/, "_bc"), good.replace(/_b$/, "_"), good.replace(/_b$/, "_<b>"), `${good}\n`, good + "0".repeat(500), good.replace("_94_", "_94%20_"),
  ];
  for (const b of bad) assert.equal(fromHash(b, sent.at), null, b);
  assert.equal(fromHash(good, sent.at - 10 * 60_000), null, "from the future");
});

test("the key and the site are read strictly", () => {
  assert.equal(keyFrom("#ABCDEFGHIJKLMNOPQRSTUVWXYZ"), "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  for (const h of ["", "#", "#ABC", "#abcdefghijklmnopqrstuvwxyz", "#ABCDEFGHIJKLMNOPQRSTUVWXYZ2", "#ABCDEFGHIJKLMNOPQRSTUVWX/.", "#ABCDEFGHIJKLMNOPQRSTUVWXYZ\n"]) assert.equal(keyFrom(h), null, h);
  assert.equal(cleanSite("https://speed.example:8443"), "https://speed.example:8443");
  for (const [from, to] of [["https://Speed.Example.com", "https://speed.example.com"], ["https://x:443", "https://x"], ["http://192.168.1.9:80", "http://192.168.1.9"], ["https://bücher.example", "https://xn--bcher-kva.example"], ["http://[fd00::1]:8080", "http://[fd00::1]:8080"]]) assert.equal(cleanSite(from), to);
  for (const s of ["https://speed.example/", "https://speed.example?x", "https://speed.example#x", "https://@speed.example", "https://speed.example\\x", " https://speed.example", "https://a b", "https://x:99999", ["https://speed.example"], "javascript:alert(1)", "https://speed.example/x", "https://a:b@speed.example", "//speed.example", "", null, {}, "data:text/html,x", "file:///x"]) assert.equal(cleanSite(s), "", `${s}`);
  const nothing = { site: "", how: "unknown", port: 0, pace: 0, left: 0, vpn: false, same: false };
  for (const x of [null, 1, "x", [], { how: "fiber", port: "1000", pace: -1, vpn: 1, same: "yes", left: Infinity }]) assert.deepEqual(cleanAbout(x), nothing);
});

test("refusals are in plain words", () => {
  for (const reason of ["busy", "testing", "hourly", "closed", "monthly", "nosite", "<b>", "constructor"]) for (const say of [phoneRefusal, lineRefusal]) {
    const s = say({ reason, retryAfter: 61 });
    assert.match(s, /^[A-Z].*\.$/);
    assert.doesNotMatch(s, /undefined|<b>|constructor/);
  }
  assert.match(lineRefusal({ reason: "hourly", retryAfter: 61 }), /in 2 minutes/);
  assert.match(lineRefusal({ reason: "monthly", retryAfter: 1 }, "20 GB of 20 GB"), /\(20 GB of 20 GB\)/);
});

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
/** Answers in this order; the last one again and again. */
function finder(...answers: [number, unknown][]): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string, o?: RequestInit) => {
    o?.signal?.throwIfAborted();
    asked.push(`${o?.method ?? "GET"} ${url.replace("http://f/K", "")}`);
    const [status, body] = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (status === 0) throw new TypeError("gone");
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return asked;
}
const never = new AbortController().signal;

test("the line's test: waiting for others, then asking until it is done", async () => {
  const waits: boolean[] = [];
  const asked = finder([429, { reason: "busy", retryAfter: 15 }], [429, { reason: "testing", retryAfter: 30 }], [202, { id: "ABC" }], [200, { state: "running" }], [200, { state: "done", down: 94, up: 20, busy: true }]);
  assert.deepEqual(await testLine("http://f/K", never, (w) => waits.push(w), 1), { download: 94, upload: 20, crowded: false, busy: true });
  assert.deepEqual(asked, ["POST /api/line", "POST /api/line", "POST /api/line", "GET /api/line/ABC", "GET /api/line/ABC"]);
  assert.deepEqual(waits, [true, true, false]);
});

test("the line's test: what can go wrong", async () => {
  const fails = async (match: RegExp, ...answers: [number, unknown][]) => {
    finder(...answers);
    await assert.rejects(testLine("http://f/K", never, () => {}, 1, 20), (e) => e instanceof HomeError && match.test(e.message));
  };
  await fails(/used up its data/, [429, { reason: "monthly", retryAfter: 1, text: "1 GB of 1 GB" }]);
  await fails(/Someone else/, [429, { reason: "busy", retryAfter: 1 }]);
  await fails(/the site is busy with other tests\.$/, [202, { id: "ABC" }], [200, { state: "failed", text: "the site is busy with other tests" }]);
  await fails(/isn't valid any more/, [403, "no"]);
  await fails(/doesn't answer/, [0, ""]);
  await fails(/lost its test/, [202, { id: "ABC" }], [404, "x"]);
  await fails(/lost its test/, [202, { id: "ABC" }], [200, { state: "done", down: 0, up: 5 }]);
  await fails(/can't test right now/, [202, { id: "../../x" }]);
  await fails(/can't test right now/, [200, "<html>"]);
  finder([500, "x"]);
  await assert.rejects(about("http://f/K"), HomeError);
});

test("the line's test: a phone that is out of reach for a moment still gets the result", async () => {
  finder([202, { id: "ABC" }], [0, ""], [0, ""], [200, { state: "done", down: 94, up: 20 }]);
  assert.equal((await testLine("http://f/K", never, () => {}, 1)).download, 94);
  finder([202, { id: "ABC" }], [0, ""]);
  await assert.rejects(testLine("http://f/K", never, () => {}, 1, 20, 20), /doesn't answer/);
});

test("the short words are as careful as the headline", () => {
  const words = (more: Partial<Seen>) => { const s = seen(300, 100, more); return short(judge(s, "download"), s); };
  assert.equal(words({}), "line is the limit");
  assert.equal(words({ how: "unknown" }), "line is probably the limit");
  assert.equal(words({ vpn: true }), "line or VPN is the limit");
});

test("stopping ends the finder's test too", async () => {
  const stop = new AbortController();
  const asked = finder([202, { id: "ABC" }], [200, { state: "running" }]);
  const run = testLine("http://f/K", stop.signal, () => {}, 5);
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(asked.at(-1), "DELETE /api/line/ABC");
});

test("the visit's list: names, its end, and what storage may hold", () => {
  let v: Visit = { rooms: [], line: null };
  const phone = { download: 1, upload: 2 };
  v = addRoom(v, { at: 1, name: "  My   room ", phone, slow: false });
  v = addRoom(v, { at: 2, name: "", phone, slow: true });
  assert.deepEqual(v.rooms.map((r) => r.name), ["My room", "Place 2"]);
  for (let i = 3; i < 40; i++) v = addRoom(v, { at: i, name: "x".repeat(99), phone, slow: false });
  assert.equal(v.rooms.length, 20);
  assert.equal(v.rooms.at(-1)!.name.length, 30);
  let text = "";
  saveVisit({ setItem: (_, s) => (text = s) }, v);
  assert.deepEqual(loadVisit({ getItem: () => text }), v);
  for (const bad of ["", "{", "null", "[]", "5", '{"rooms":5}', '{"rooms":[null,{"at":1},{"at":1,"name":"a","phone":{"download":-1,"upload":1}}],"line":{"at":1,"download":"9","upload":1}}'])
    assert.deepEqual(loadVisit({ getItem: () => bad }), { rooms: [], line: null }, bad);
});

test("the line is tested again only when it has to be", () => {
  const line = { at: 1e12, download: 1, upload: 1, crowded: false, busy: false };
  const visit = (l: typeof line) => ({ rooms: [], line: l });
  assert.ok(freshLine(visit(line), 1e12 + 29 * 60_000));
  assert.equal(freshLine(visit(line), 1e12 + 31 * 60_000), null);
  assert.equal(freshLine(visit(line), 1e12 - 31 * 60_000), null, "the clock was set back");
  assert.equal(freshLine(visit({ ...line, busy: true }), 1e12), null);
  assert.equal(freshLine({ rooms: [], line: null }, 1e12), null);
  assert.deepEqual(numbers({ phone: { download: 94, upload: 9.4 }, line: null }), ["Phone to home: 94.0 Mbps down, 9.4 Mbps up."]);
});
