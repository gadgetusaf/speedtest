// Move to another device, and the rows themselves, with damaged and hostile input.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MAX_FILE } from "../../web/backup.ts";
import { seal, secrets, unseal } from "../../web/move.ts";
import { type Entry, tidyName } from "../../web/record.ts";
import { ALL, browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const MOVE = "section[aria-labelledby=move]";
const STATUS = `${MOVE} [role=status]`;
const CODE = "ABCDEFGHJKMNPQRS";
const NOON = Date.UTC(2026, 5, 1, 12);
const T = {
  start: "Receive on this device",
  damaged: "What arrived was damaged, so nothing was added. Make a new code and try again.",
  lost: "The connection to the other device broke. Nothing was added. Make a new code and try again.",
  nothing: "Nothing is waiting under this code. Check it, keep the other device's page open, and make a new code if this one was used before.",
  busy: "Too many tries or transfers right now. Wait a few minutes and try again.",
  notWhole: "That isn't a whole code. It has 16 letters and numbers.",
  badLink: "That link's code is damaged. Scan it again, or type the code.",
  sent: "Sent. Finish on the other device. Your tests stay here too.",
  undone: "Taken back. Everything is as it was.",
};

/** Making a key is slow on purpose, so each page makes one per code only once. */
const QUICK = `{
  const [take, make] = [SubtleCrypto.prototype.importKey, SubtleCrypto.prototype.deriveBits];
  const codes = new WeakMap(), made = new Map();
  SubtleCrypto.prototype.importKey = async function (how, raw, ...rest) {
    const key = await take.call(this, how, raw, ...rest);
    codes.set(key, String(raw));
    return key;
  };
  SubtleCrypto.prototype.deriveBits = function (how, key, size) {
    const code = codes.get(key);
    if (!made.has(code)) made.set(code, make.call(this, how, key, size));
    return made.get(code);
  };
}`;
/** What the other end answers, instead of the server. Until it has one, it stays silent. */
interface Answer { status?: number; body?: string; headers?: Record<string, string>; fail?: boolean; cut?: boolean }
type Kind = "wait" | "send" | "receive";
const NETWORK = `{
  const real = window.fetch;
  window.__calls = []; window.__answers = { wait: [], send: [], receive: [] }; window.__asking = { wait: [], send: [], receive: [] };
  window.fetch = async (url, o = {}) => {
    const m = String(url).match(/api\\/move\\/([^/]*)\\/(\\w+)$/);
    if (!m) return real(url, o);
    window.__calls.push({ room: m[1], what: m[2], body: o.body ? btoa(Array.from(o.body, (x) => String.fromCharCode(x)).join("")) : "" });
    o.signal?.throwIfAborted();
    const asking = window.__asking[m[2]];
    const a = window.__answers[m[2]].shift() ?? await new Promise((ok, no) => {
      asking.push(ok);
      o.signal?.addEventListener("abort", () => { if (asking.includes(ok)) asking.splice(asking.indexOf(ok), 1); no(o.signal.reason); });
    });
    if (a.fail) throw new TypeError("Failed to fetch");
    const bytes = Uint8Array.from(atob(a.body ?? ""), (c) => c.charCodeAt(0));
    const body = a.cut ? new ReadableStream({ start(c) { c.enqueue(bytes); c.error(new TypeError("network error")); } }) : bytes;
    return new Response(a.status === 204 ? null : body, { status: a.status ?? 200, headers: a.headers });
  };
}`;
const page = (o: PageOptions = {}) => b.page({ open: ["history", "move"], ...o, before: NETWORK + QUICK + (o.before ?? "") });
const answer = (p: Page, what: Kind, ...as: Answer[]) => p.eval((what, as) => {
  const { __answers, __asking } = window as any;
  for (const a of as) __asking[what].length ? __asking[what].shift()(a) : __answers[what].push(a);
}, what, as);
const calls = (p: Page): Promise<{ room: string; what: Kind; body: string }[]> => p.eval(() => (window as any).__calls);

const base64 = (x: Uint8Array | string) => Buffer.from(x as string).toString("base64");
const { room: ROOM, key: KEY } = await secrets(CODE);
const sealed = async (text: string): Promise<Answer> => ({ body: base64(await seal(text, KEY)) });
const file = (more: object = {}) => JSON.stringify({ app: "speedtest", version: 1, tests: [], ...more });
const packed = (...es: Entry[]): string[] => JSON.parse(history(es));

const says = (p: Page) => p.text(STATUS);
const buttons = (p: Page): Promise<string[]> => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].map((x) => x.innerText), MOVE);
const listed = (p: Page): Promise<number[]> => p.eval(() => [...document.querySelectorAll<HTMLElement>("[data-at]")].map((x) => +x.dataset.at!));
const everySaved = (p: Page) => p.eval(() => JSON.stringify(Object.entries(localStorage).sort()));

/** Types the code, and waits for the outcome. */
async function get(p: Page, a: Answer, code = CODE) {
  await answer(p, "receive", a);
  await p.click(T.start, MOVE);
  await p.fill(`${MOVE} input`, code);
  await p.click("Get the tests", MOVE);
  await p.until((s) => {
    const names = [...document.querySelectorAll(`${s} button`)].map((x) => x.textContent);
    return names.includes("Don't add") || names.includes("Receive on this device");
  }, MOVE);
}
/** The same numbers every time. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <X>(xs: readonly X[]): X => xs[below(xs.length)]! };
}

// Every test has its own page and storage, so a few can run at once.
describe("moving with hostile input", { concurrency: 4 }, () => {
test("each refusal while receiving is explained, and changes nothing", async () => {
  const p = await page({ storage: { "speedtest.history": history([entry(NOON)]) } });
  const saved = await everySaved(p);
  const page502 = base64("<h1>Bad gateway</h1>");
  for (const [what, a, text] of [
    ["404", { status: 404 }, T.nothing],
    ["429", { status: 429 }, T.busy],
    ["503 from the site", { status: 503, headers: { "Retry-After": "60" } }, T.busy],
    ["503 from something in between", { status: 503, body: page502 }, T.lost],
    ["502 with a page", { status: 502, body: page502 }, T.lost],
    ["504", { status: 504 }, T.lost],
    ["no network", { fail: true }, T.lost],
    ["cut off half way", { ...(await sealed(file({ tests: packed(entry(1)) }))), cut: true }, T.lost],
  ] as [string, Answer, string][]) {
    await get(p, a);
    assert.equal(await says(p), text, what);
    assert.deepEqual(await buttons(p), ["Send from this device", T.start], what);
    assert.equal(await everySaved(p), saved, what);
  }
  await p.close();
});

test("data changed on the way is refused, whatever was changed", async () => {
  const p = await page();
  const saved = await everySaved(p);
  const good = await seal(file({ tests: packed(entry(NOON)) }), KEY);
  const flip = (i: number) => { const x = good.slice(); x[i]! ^= 1; return x; };
  const other = await secrets("ABCDEFGHJKMNPQRT");
  for (const [what, bytes] of [
    ["empty", new Uint8Array()], ["one byte", good.slice(0, 1)], ["only the start", good.slice(0, 12)],
    ["last byte missing", good.slice(0, -1)], ["a byte more", new Uint8Array([...good, 0])],
    ["first bit", flip(0)], ["middle bit", flip(good.length >> 1)], ["last bit", flip(good.length - 1)],
    ["a web page", Buffer.from("<!doctype html><title>Sign in to Wi-Fi</title>")],
    ["not encrypted", Buffer.from(file({ tests: packed(entry(NOON)) }))],
    ["for another code", await seal(file({ tests: packed(entry(NOON)) }), other.key)],
  ] as [string, Uint8Array][]) {
    await get(p, { body: base64(bytes) });
    assert.equal(await says(p), T.damaged, what);
    assert.equal(await everySaved(p), saved, what);
  }
  // The very same data unchanged is fine, so it was the change that was refused.
  await get(p, { body: base64(good) });
  assert.equal(await p.text(`${MOVE} p`), "Ready to add: 1 test.");
  await p.close();
});

test("a tiny transfer that unpacks to more than the limit is refused, and one at the limit isn't", async () => {
  const p = await page();
  const text = file({ tests: packed(entry(NOON)) });
  const over = await sealed(text.padEnd(MAX_FILE + 1));
  assert.ok(over.body!.length < 20_000);
  await get(p, over);
  assert.equal(await says(p), T.damaged);
  await get(p, await sealed(text.padEnd(MAX_FILE)));
  assert.equal(await p.text(`${MOVE} p`), "Ready to add: 1 test.");
  await p.close();
});

test("well encrypted data that isn't our backup is called damaged", async () => {
  const p = await page();
  const saved = await everySaved(p);
  const tests = packed(entry(NOON));
  for (const text of [
    "", " ", "null", "5", "[]", "{}", `"${CODE}"`, "NaN", file({ tests }).slice(0, -1), file({ tests }) + "}", "[".repeat(200_000),
    file({ tests, version: 2 }), file({ tests, version: "1" }), file({ tests, app: "other" }), file({ tests, app: ["speedtest"] }),
    file({ tests: null }), file({ tests: tests[0] }), file({ tests: { 0: tests[0], length: 1 } }), JSON.stringify([JSON.parse(file({ tests }))]),
  ]) {
    await get(p, await sealed(text));
    const what = text.slice(0, 80);
    assert.equal(await says(p), T.damaged, what);
    assert.deepEqual(await buttons(p), [T.start], what);
    assert.equal(await everySaved(p), saved, what);
  }
  await p.close();
});

test("however a backup is damaged, nothing is saved unasked, and undo brings back what was here", async () => {
  const mine = [entry(NOON, {}, "Mine")];
  const p = await page({ storage: { "speedtest.history": history(mine), "speedtest.watches": watches([]) } });
  const good = file({
    plan: { download: 500, upload: 50 }, crowded: [NOON - 1], tests: packed(entry(NOON - 1, {}, "Desk"), entry(NOON - 2), entry(NOON), entry(NOON - 3)),
    watches: [{ start: 5e11, end: 5e11 + 9000, pings: 5, usual: 9, paused: 0, drops: [{ kind: "dropout", start: 5e11, end: 5e11 + 100 }] }],
  });
  const r = random(20261228);
  const outcomes = { damaged: 0, asked: 0 };
  for (let i = 0; i < 30; i++) {
    let text = good;
    for (let n = 1 + r.below(2); n > 0; n--) {
      const [at, size] = [r.below(text.length), r.below(12)];
      text = text.slice(0, at) + r.pick(["", "0", "-", "9999999999", '"', ",", "null", "{", "_", "\u0000", "é", "1e999"]) + text.slice(at + r.pick([0, 1, size]));
    }
    const what = `input ${i}: ${text}`;
    let ours = false;
    try {
      const f = JSON.parse(text);
      ours = f?.app === "speedtest" && f.version === 1 && Array.isArray(f.tests);
    } catch { /* not ours */ }

    const saved = await everySaved(p);
    await get(p, await sealed(text));
    assert.equal(await everySaved(p), saved, `saved before a yes, ${what}`);
    if (!ours) {
      outcomes.damaged++;
      assert.equal(await says(p), T.damaged, what);
      continue;
    }
    if (!(await buttons(p)).includes("Add to this device")) {
      assert.match(await says(p), /^Nothing new to add\./, what);
      continue;
    }
    outcomes.asked++;
    const offer = await p.text(`${MOVE} p`);
    assert.match(offer, /^Ready to add: /, what);
    await p.click("Add to this device", MOVE);
    assert.equal(await says(p), offer.replace("Ready to add:", "Added"), what);
    assert.ok((await listed(p)).includes(NOON), what);
    await p.click("Undo", MOVE);
    assert.equal(await says(p), T.undone, what);
    assert.deepEqual(
      [await p.saved("speedtest.history"), await p.saved("speedtest.plan"), await p.saved("speedtest.watches"), await p.saved("speedtest.crowded")],
      [packed(...mine), { download: 0, upload: 0 }, [], []], what);
  }
  assert.ok(outcomes.damaged >= 5 && outcomes.asked >= 5, `both should happen: ${JSON.stringify(outcomes)}`);
  await p.close();
});

test("an old backup with junk in it gives only its good tests, and names stay text", async () => {
  const name = "<img src=x onerror=__hit=1>";
  const [good] = packed(entry(NOON, {}, name));
  const p = await page();
  // As the first version made them: no sessions, finder results or crowded tests.
  await get(p, await sealed(file({
    plan: { download: "<b>1</b>", upload: -5 },
    tests: [good, good, null, 7, ["x"], good!.replace("1_", "2_"), good!.replace("_480_", "_1e9_"), good!.replace("_480_", "_-480_"), good!.replace("_480_", "_NaN_")],
  })));
  assert.equal(await p.text(`${MOVE} p`), "Ready to add: 1 test. 1 test is already here. 7 tests couldn't be read.");
  await p.click("Add to this device", MOVE);
  assert.equal(await says(p), "Added 1 test. 1 test is already here. 7 tests couldn't be read.");
  assert.deepEqual(await p.saved("speedtest.history"), [good]);
  assert.deepEqual(await p.saved("speedtest.plan"), { download: 0, upload: 0 });
  assert.ok((await p.text("section[aria-labelledby=history]")).includes(name));
  assert.deepEqual(await p.eval(() => [(window as any).__hit ?? null, document.querySelectorAll("main img").length]), [null, 0]);
  await p.close();
});

test("with storage full, moved tests are shown with a warning, and undo leaves the saved ones whole", async () => {
  const mine = history([entry(NOON)]);
  const p = await page({
    storage: { "speedtest.history": mine },
    before: `const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === "speedtest.history" && v.length > (this.getItem(k) ?? "").length) throw new DOMException("full", "QuotaExceededError");
        set.call(this, k, v);
      };`,
  });
  const warning = "This browser won't let the page save anything";
  assert.ok(!(await p.text("section[aria-labelledby=history]")).includes(warning));
  await get(p, await sealed(file({ tests: packed(entry(NOON + 1), entry(NOON - 1)) })));
  await p.click("Add to this device", MOVE);
  assert.deepEqual(await listed(p), [NOON + 1, NOON, NOON - 1]);
  assert.ok((await p.text("section[aria-labelledby=history]")).includes(warning));
  await p.click("Undo", MOVE);
  assert.equal(await says(p), T.undone);
  assert.deepEqual(await listed(p), [NOON]);
  assert.equal(JSON.stringify(await p.saved("speedtest.history")), mine);
  assert.ok(!(await p.text("section[aria-labelledby=history]")).includes(warning));
  await p.close();
});

test("with storage blocked, rows still open and tests still move both ways", async () => {
  const p = await page({ before: `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });` });
  const isOpen = () => p.eval((s) => document.querySelector<HTMLDetailsElement>(`${s} details`)!.open, MOVE);
  assert.equal(await isOpen(), false);
  await p.eval(() => document.querySelector<HTMLElement>("#move")!.click());
  assert.equal(await isOpen(), true);
  assert.deepEqual(await buttons(p), [T.start]);
  await get(p, await sealed(file({ tests: packed(entry(NOON), entry(NOON - 1)) })));
  await p.click("Add to this device", MOVE);
  assert.equal(await says(p), "Added 2 tests. This browser couldn't save them, so they'll be gone when you close the page.");
  await p.click("Done", MOVE);
  assert.deepEqual(await listed(p), [NOON, NOON - 1]);
  // What was only kept in memory can be sent on.
  await answer(p, "wait", { status: 200 });
  await answer(p, "send", { status: 204 });
  await p.click("Send from this device", MOVE);
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText === t, STATUS, T.sent);
  assert.equal((await calls(p)).at(-1)!.what, "send");
  await p.close();
});

test("a code that isn't whole is refused here, without using up a try", async () => {
  const p = await page();
  for (const typed of [
    "", "   ", "----", "ABCD-EFGH-JKMN-PQR", "ABCD-EFGH-JKMN-PQRST", "ABCD-EFGH-JKMN-PQRU", "ABCD-EFGH-JKMN-PQR!", "ABCD-EFGH-JKMN-PQ🏠",
    "ＡＢＣＤ-EFGH-JKMN-PQRS", "АBCD-EFGH-JKMN-PQRS" /* Cyrillic А */, "ABCDEFGHJKMNPQ/.", "ABCD_EFGH_JKMN_PQRS", "ABCDEFGHJKMNPQ\u0000S", "9".repeat(100_000),
  ]) {
    const what = JSON.stringify(typed.slice(0, 40));
    await p.click(T.start, MOVE);
    assert.equal(await says(p), "", what);
    await p.fill(`${MOVE} input`, typed);
    await p.click("Get the tests", MOVE);
    assert.equal(await says(p), T.notWhole, what);
    // Still there to correct.
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input`)!.value, MOVE), typed, what);
    await p.click("Cancel", MOVE);
  }
  assert.deepEqual(await calls(p), []);
  await p.close();
});

test("a code finds its room however it is typed", async () => {
  const p = await page();
  const r = random(7);
  for (let i = 0; i < 10; i++) {
    const code = Array.from({ length: 16 }, () => r.pick([..."0101ABCDEFGHJKMNPQRSTVWXYZ23456789"])).join("");
    const typed = [...code].map((c) => {
      const like = c === "0" ? r.pick(["0", "O", "o"]) : c === "1" ? r.pick(["1", "I", "i", "L", "l"]) : r.pick([c, c.toLowerCase()]);
      return like + r.pick(["", "", "", "-", " ", "–", "—", "\u00a0", "\t"]);
    }).join("");
    await get(p, { status: 404 }, r.pick(["", " "]) + typed);
    assert.equal((await calls(p)).at(-1)?.room, (await secrets(code)).room, `${JSON.stringify(typed)} for ${code}`);
  }
  assert.equal((await calls(p)).length, 10);
  await p.close();
});

test("a damaged link explains itself, leaves the address, and drops a waiting question", async () => {
  const p = await page({ path: "/?from=mail#move=ABCD", open: [] });
  const address = () => p.eval(() => location.pathname + location.search + location.hash);
  assert.equal(await p.text(STATUS), T.badLink); // so it is open
  assert.equal(await address(), "/?from=mail");
  for (const code of ["", "%", "%F0%9F", `${CODE}${CODE}`, `${CODE}&x=1`, "<img src=x onerror=alert(1)>", "../../api/move", "ABCD-EFGH-JKMN-PQRU"]) {
    await p.click(T.start, MOVE);
    assert.equal(await says(p), "", code);
    await p.eval((c) => void (location.hash = `#move=${c}`), code);
    await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText !== "", STATUS);
    assert.equal(await says(p), T.badLink, code);
    assert.equal(await address(), "/?from=mail", code);
  }
  assert.deepEqual(await calls(p), []);

  await get(p, await sealed(file({ tests: packed(entry(NOON)) })));
  assert.ok((await buttons(p)).includes("Add to this device"));
  await p.eval(() => void (location.hash = "#move=x"));
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText !== "", STATUS);
  assert.deepEqual([await says(p), await buttons(p), await listed(p)], [T.badLink, [T.start], []]);
  await p.close();
});

test("rubbish answers while waiting don't end a code that still works", async () => {
  const p = await page({
    storage: { "speedtest.history": JSON.stringify([...packed(entry(NOON, {}, "Secret den")), "junk", 5, null, "1_zz_1"]) },
    before: "const later = window.setTimeout; window.setTimeout = (f, ms, ...a) => later(f, ms < 5000 ? 0 : ms, ...a);",
  });
  const waits: Answer[] = [{ fail: true }, { status: 500 }, { status: 502, body: base64("<h1>Oops</h1>") }, { status: 503 }, { status: 204 }, { status: 404 }];
  await p.click("Send from this device", MOVE);
  const shown = (await p.text(MOVE)).match(/\b\w{4}-\w{4}-\w{4}-\w{4}\b/)![0];
  await answer(p, "wait", ...waits);
  await p.until((n) => (window as any).__calls.length === n, waits.length + 1);
  assert.ok((await p.text(MOVE)).includes(shown), "the same code still shows");
  await answer(p, "wait", { status: 200 });
  await answer(p, "send", { status: 204 });
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText === t, STATUS, T.sent);
  const code = shown.replaceAll("-", "");
  const { room, key } = await secrets(code);
  const mine = await calls(p);
  assert.deepEqual(mine.map((c) => [c.what, c.room]), [...waits.map(() => ["wait", room]), ["wait", room], ["send", room]]);
  // Only what could be read is sent, and only encrypted.
  const body = Buffer.from(mine.at(-1)!.body, "base64");
  assert.ok(!body.includes("Secret") && !body.includes(code));
  assert.deepEqual(JSON.parse(await unseal(new Uint8Array(body), key)).tests, packed(entry(NOON, {}, "Secret den")));
  await p.close();
});

test("each way sending can fail is explained, and says nothing of adding", async () => {
  const mine = history([entry(NOON)]);
  const p = await page({ storage: { "speedtest.history": mine } });
  const lost = "The connection to the other device broke. Make a new code and try again.";
  for (const [what, wait, send, text] of [
    ["too old", { status: 410 }, null, "That code is over 10 minutes old. Make a new one."],
    ["too many", { status: 429 }, null, T.busy],
    ["server full", { status: 503, headers: { "Retry-After": "60" } }, null, T.busy],
    ["other device left", { status: 200 }, { status: 409 }, lost],
    ["too big", { status: 200 }, { status: 413 }, lost],
    ["server error", { status: 200 }, { status: 500 }, lost],
    ["a page instead of the server", { status: 200 }, { status: 200, body: base64("<h1>Sign in</h1>") }, lost],
    ["no network", { status: 200 }, { fail: true }, lost],
  ] as [string, Answer, Answer | null, string][]) {
    await answer(p, "wait", wait);
    if (send) await answer(p, "send", send);
    await p.click("Send from this device", MOVE);
    await p.until((s) => [...document.querySelectorAll(`${s} button`)].some((x) => x.textContent === "Send from this device"), MOVE);
    assert.equal(await says(p), text, what);
    assert.equal(JSON.stringify(await p.saved("speedtest.history")), mine, what);
  }
  await p.close();
});

test("sending works without a wake lock, and without a QR code when the address is too long for one", async () => {
  const p = await page({
    storage: { "speedtest.history": history([entry(NOON)]) },
    before: `Object.defineProperty(navigator, "wakeLock", { value: { request: async () => { throw new DOMException("low battery", "NotAllowedError"); } } });`,
  });
  const pictures = () => p.count(`${MOVE} [role=img]`);
  await p.click("Send from this device", MOVE);
  assert.equal(await pictures(), 1);
  await p.click("Cancel", MOVE);
  await p.eval(() => window.history.replaceState(null, "", `/${"long/".repeat(60)}`));
  await p.click("Send from this device", MOVE);
  assert.equal(await pictures(), 0);
  assert.match(await p.text(MOVE), /\b[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}\b/);
  await p.until(() => (window as any).__calls.length > 0);
  await p.click("Cancel", MOVE);
  await answer(p, "wait", { status: 200 });
  await answer(p, "send", { status: 204 });
  await p.click("Send from this device", MOVE);
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText === t, STATUS, T.sent);
  await p.close();
});

test("a browser whose encryption is missing or broken says so, and asks the server nothing", async () => {
  const storage = { "speedtest.history": history([entry(NOON)]) };
  const without = await page({ path: `/#move=${CODE}`, open: [], storage, before: `Object.defineProperty(Crypto.prototype, "subtle", { get: () => undefined });` });
  assert.equal(await without.text(`${MOVE} p`), "This needs the site's secure address, starting with https://. You can use Back up and Restore a backup instead.");
  assert.deepEqual([await buttons(without), await calls(without), await without.eval(() => location.hash)], [[], [], ""]);
  await without.close();

  const broken = await page({ storage, before: `SubtleCrypto.prototype.deriveBits = async () => { throw new DOMException("no", "OperationError"); };` });
  await get(broken, {});
  assert.equal(await says(broken), "Something went wrong. Nothing was added.");
  await broken.click("Send from this device", MOVE);
  await broken.until((s) => !document.querySelector<HTMLElement>(s)!.innerText.includes("added"), STATUS);
  await broken.until((s) => document.querySelector<HTMLElement>(s)!.innerText, STATUS);
  assert.equal(await says(broken), "Something went wrong.");
  assert.deepEqual(await calls(broken), []);
  await broken.close();
});

test("tests with any name and any speed arrive exactly as they left, through the real server", async () => {
  const r = random(42);
  const bits = ["_", "%", "%5F", "<b>", "&amp;", '"', "'", "\\", "=1+1", "🏠", "👨‍👩‍👧", "\u202e", "\u0000", "e\u0301", "𝒳", "\ufeff", "\u2028", "مرحبا", "漢字", " ", "a", "Z", "\ud800"];
  const speeds = [0, 0.01, 0.1, 9.99, 94.2, 1435, 999_999.99, 1_000_000];
  const all = Array.from({ length: 300 }, (_, i) =>
    entry(NOON - i * 61_000, { download: r.pick(speeds), upload: r.pick(speeds), ...(r.below(3) ? {} : { downloadPing: null }) },
      tidyName(Array.from({ length: r.below(40) }, () => r.pick(bits)).join(""))));
  const sender = await b.page({
    open: ["move"], storage: { "speedtest.history": history(all) },
    before: "const real = window.fetch; window.fetch = (url, o) => { window.__waiting ||= /wait$/.test(url); return real(url, o); };",
  });
  await sender.click("Send from this device", MOVE);
  const code = (await sender.text(MOVE)).match(/\b\w{4}-\w{4}-\w{4}-\w{4}\b/)![0];
  await sender.until(() => (window as any).__waiting); // only then does the code work
  const receiver = await b.page({ open: ["move"] });
  await receiver.click(T.start, MOVE);
  await receiver.fill(`${MOVE} input`, code);
  await receiver.click("Get the tests", MOVE);
  await receiver.until((s) => document.querySelector<HTMLElement>(s)!.innerText.includes("Ready to add"), MOVE);
  assert.equal(await receiver.text(`${MOVE} p`), "Ready to add: 300 tests.");
  await receiver.click("Add to this device", MOVE);
  const [left, came] = [packed(...all), await receiver.saved<string[]>("speedtest.history")];
  assert.equal(came.length, 300);
  left.forEach((t, i) => assert.equal(came[i], t, `test ${i}, named ${JSON.stringify(all[i]!.name)}`));
  await sender.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText === t, STATUS, T.sent);
  await receiver.close();
  await sender.close();
});

test("cancelling while the data is being unpacked stays cancelled", async () => {
  const p = await page({
    before: `const decrypt = SubtleCrypto.prototype.decrypt; const gate = Promise.withResolvers(); window.__open = gate.resolve;
      SubtleCrypto.prototype.decrypt = async function (...a) { window.__unpacking = true; await gate.promise; const r = await decrypt.apply(this, a); window.__unpacked = true; return r; };`,
  });
  try {
    await answer(p, "receive", await sealed(file({ tests: packed(entry(NOON)) })));
    await p.click(T.start, MOVE);
    await p.fill(`${MOVE} input`, CODE);
    await p.click("Get the tests", MOVE);
    await p.until(() => (window as any).__unpacking);
    await p.click("Cancel", MOVE);
    assert.equal(await says(p), "Stopped.");
    await p.eval(() => (window as any).__open());
    await p.until(() => (window as any).__unpacked);
    // Unpacking the rest takes a few turns; doing as much again here comes out after it.
    await p.eval(async () => {
      for (let i = 0; i < 20; i++) {
        const zip = new Blob(["x".repeat(1000)]).stream().pipeThrough(new CompressionStream("gzip"));
        await new Response(zip.pipeThrough(new DecompressionStream("gzip"))).text();
      }
    });
    assert.deepEqual([await says(p), await buttons(p)], ["Stopped.", [T.start]]);
  } finally {
    await p.close();
  }
});

test("rows survive junk in what was open, and only a person's own clicks are remembered", async () => {
  const p = await page({ open: [] });
  const opened = (): Promise<string[]> => p.eval((all) => all.filter((id) => document.querySelector<HTMLDetailsElement>(`section[aria-labelledby=${id}] details`)?.open), ALL);
  for (const [saved, rows] of [
    ["", ["history"]], ["[", ["history"]], ["null", ["history"]], ['"move"', ["history"]], ['{"move":true}', ["history"]], ["[]", []],
    ['["move","move",5,null,["wifi"],"MOVE","__proto__","<b>"]', ["move"]],
  ] as [string, string[]][]) {
    await p.eval((v) => localStorage.setItem("speedtest.open", v), saved);
    await p.reload();
    assert.deepEqual(await opened(), rows, saved);
  }
  // The link opens Move by itself, which isn't a choice.
  await p.eval(() => { localStorage.setItem("speedtest.open", '["nope"]'); location.hash = "#move=x"; });
  await p.reload();
  await p.eval(() => void (location.hash = "#move=x"));
  await p.until((s) => document.querySelector<HTMLDetailsElement>(`${s} details`)!.open, MOVE);
  const r = random(3);
  const [shown, chosen] = [new Set(["move"]), new Set<string>()];
  const rows = ALL.filter((x) => x !== "times"); // without tests, that one isn't there
  for (let i = 0; i < 40; i++) {
    const id = r.pick(i < 10 ? rows.filter((x) => x !== "move") : rows);
    await p.eval((id) => document.querySelector<HTMLElement>(`#${id}`)!.click(), id);
    await p.settle();
    const now = !shown.has(id);
    for (const s of [shown, chosen]) now ? s.add(id) : s.delete(id);
    assert.deepEqual(await opened(), ALL.filter((x) => shown.has(x)), `click ${i}, on ${id}`);
    assert.deepEqual(await p.saved("speedtest.open"), ALL.filter((x) => chosen.has(x)), `saved after click ${i}, on ${id}`);
  }
  await p.close();
});
});
