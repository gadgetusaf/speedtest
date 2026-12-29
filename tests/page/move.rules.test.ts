// What "Move to another device" and the rows promise, with the server's answers made up here.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { restore, toBackup } from "../../web/backup.ts";
import type { Watch } from "../../web/drops.ts";
import type { Found } from "../../web/finder.ts";
import { readCode, seal, secrets, toLink, unseal } from "../../web/move.ts";
import { qr } from "../../web/qr.ts";
import type { Entry } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, found, history, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const MOVE = "section[aria-labelledby=move]";
const CODE = "ABCDEFGHJKMNPQRS";
const MINUTE = 60_000;
const T = Date.UTC(2026, 5, 15, 12);
const NOTHING = "Nothing is waiting under this code. Check it, keep the other device's page open, and make a new code if this one was used before.";
const watch: Watch = { start: T, end: T + 9e5, pings: 400, usual: 12, paused: 0, drops: [] };
const finder: Found = { id: "0123456789abcdef", made: T, outages: [], hours: [{ at: T, watched: 3_600_000, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 1, internetPing: 12 }] };

/** Holds every request of a move until `answer`. The pause before a retry takes no time. */
const WIRE = `
  const net = window.fetch, later = window.setTimeout; window.__wire = [];
  window.setTimeout = (f, ms, ...a) => later(f, ms >= 1000 && ms < 5000 ? 0 : ms, ...a);
  window.fetch = (url, o) => {
    const m = /\\/api\\/move\\/([^/]+)\\/(\\w+)$/.exec(String(url));
    if (!m) return net(url, o);
    return new Promise((ok, no) => {
      const c = { room: m[1], what: m[2], body: o.body ? btoa(String.fromCharCode(...o.body)) : "", ok, no, open: true, aborted: false };
      const end = () => { c.open = false; c.aborted = true; no(o.signal.reason); };
      if (o.signal.aborted) end(); else o.signal.addEventListener("abort", end);
      window.__wire.push(c);
    });
  };`;

interface Asked { room: string; what: string; body: string; aborted: boolean }
const wire = (p: Page): Promise<Asked[]> => p.eval(() => (window as any).__wire.map(({ room, what, body, aborted }: any) => ({ room, what, body, aborted })));
const waitFor = (p: Page, what: string) => p.until((w) => (window as any).__wire.some((c: any) => c.open && c.what === w), what);
/** Status 0 is a broken connection. */
async function answer(p: Page, what: string, status: number, body?: Uint8Array, headers: Record<string, string> = {}): Promise<void> {
  await waitFor(p, what);
  await p.eval((what, status, body, headers) => {
    const c = (window as any).__wire.find((c: any) => c.open && c.what === what);
    c.open = false;
    if (!status) return c.no(new TypeError("Failed to fetch"));
    c.ok(new Response(body === null ? null : Uint8Array.from(atob(body), (x) => x.charCodeAt(0)), { status, headers }));
  }, what, status, body ? Buffer.from(body).toString("base64") : null, headers);
}

async function visit(o: PageOptions, use: (p: Page) => Promise<void>): Promise<void> {
  const p = await b.page({ ...o, before: WIRE + (o.before ?? "") });
  try {
    await use(p);
  } catch (e) {
    await p.close().catch(() => {});
    throw e;
  }
  await p.close();
}
const status = (p: Page) => p.text(`${MOVE} [role=status]`);
const says = async (p: Page, text: string, why = "") => {
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.textContent === t, `${MOVE} [role=status]`, text)
    .catch(async () => assert.equal(await p.eval((s) => document.querySelector(s)!.textContent, `${MOVE} [role=status]`), text, why));
};
const buttons = (p: Page): Promise<string[]> =>
  p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].filter((x) => x.checkVisibility()).map((x) => x.textContent!.trim()), MOVE);
const isOpen = (p: Page, id = "move") => p.eval((id) => document.querySelector<HTMLDetailsElement>(`section[aria-labelledby=${id}] details`)!.open, id);
const summary = (p: Page): Promise<string> => p.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.innerText.replace(/\s+/g, " ").trim(), MOVE);
const toggle = async (p: Page) => { await p.eval(() => document.querySelector<HTMLElement>("#move")!.click()); await p.settle(); };
const tests = async (p: Page) => ((await p.saved<string[] | null>("speedtest.history")) ?? []).length;
const codeShown = async (p: Page) =>
  (await p.until((s) => /\b[0-9A-Z]{4}(-[0-9A-Z]{4}){3}\b/.exec(document.querySelector<HTMLElement>(s)!.textContent!)?.[0], MOVE));

const START = ["Send from this device", "Receive on this device"];
const pack = (entries: Entry[], more: { plan?: { download: number; upload: number }; watches?: Watch[]; found?: Found } = {}) =>
  toBackup({ entries, plan: more.plan ?? { download: 0, upload: 0 }, crowded: new Set(), watches: more.watches ?? [], found: more.found ?? null });
const parcel = async (text: string, code = CODE) => seal(text, (await secrets(code)).key);

/** Types a code as a visitor would, from the first screen. */
async function type(p: Page, code: string) {
  if (!(await p.count(`${MOVE} input`))) await p.click("Receive on this device", MOVE);
  await p.fill(`${MOVE} input`, code);
  await p.click("Get the tests", MOVE);
}

// Each has its own page and storage, so a few can run at once.
describe("move", { concurrency: 3 }, () => {

test("sending is offered for tests, drop logs or finder results, and not when there is nothing", async () => {
  const cases: [string, Record<string, unknown>, string[]][] = [
    ["nothing", {}, START.slice(1)],
    ["one test", { "speedtest.history": history([entry(T)]) }, START],
    ["one drop monitor session", { "speedtest.watches": watches([watch]) }, START],
    ["finder results", { "speedtest.finder": found(finder) }, START],
  ];
  await Promise.all(cases.map(([what, storage, expected]) =>
    visit({ storage }, async (p) => assert.deepEqual(await buttons(p), expected, what))));
});

test("the waiting screen shows one code as text and as a readable QR code, and until when it works", async () => {
  await visit({ path: "/?from=mail", storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    await p.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await p.eval((t) => void ((window as any).__skew += t - Date.now()), Date.UTC(2026, 5, 15, 13, 55, 5));
    await p.click("Send from this device", MOVE);
    const code = readCode(await codeShown(p))!;
    assert.ok(code, "a whole code");
    const drawn = await p.eval((s) => {
      const svg = document.querySelector(`${s} svg[role=img]`)!;
      return { box: svg.getAttribute("viewBox"), d: svg.querySelector("path")!.getAttribute("d")!, name: svg.getAttribute("aria-label") };
    }, MOVE);
    // A camera needs an empty edge of 4 dots. The link leaves out the query.
    const dots = qr(toLink(`${b.base}/`, code))!;
    assert.equal(drawn.box, `0 0 ${dots.length + 8} ${dots.length + 8}`);
    const dark = [...drawn.d.matchAll(/M(\d+) (\d+)/g)].map((m) => `${+m[1]! - 4},${+m[2]! - 4}`);
    assert.deepEqual(dark, dots.flatMap((row, y) => row.flatMap((on, x) => (on ? [`${x},${y}`] : []))), "the QR code holds this page's address and the code");
    assert.equal(drawn.name, "QR code that opens this page with the code above");
    // 10 minutes after 13:55.
    assert.match((await p.text(MOVE)).replace(/\s/g, " "), /The code works once, until 2:05 PM\./);
    await toggle(p);
    assert.equal(await summary(p), "Move to another device Waiting For the other device, until 2:05 PM");
  });
});

test("everything saved here is sent, readable only with the code on the screen", async () => {
  const mine = [entry(T + 5, {}, "Küche"), entry(T)];
  const storage = {
    "speedtest.history": history(mine), "speedtest.watches": watches([watch]), "speedtest.finder": found(finder),
    "speedtest.plan": { download: 500, upload: 50 }, "speedtest.crowded": [T],
  };
  await visit({ storage }, async (p) => {
    await p.click("Send from this device", MOVE);
    const { room, key } = await secrets(readCode(await codeShown(p))!);
    await answer(p, "wait", 200);
    await waitFor(p, "send");
    await says(p, "Sending…");
    assert.deepEqual(await buttons(p), ["Cancel"]);
    const asked = await wire(p);
    assert.deepEqual(asked.map((a) => [a.what, a.room]), [["wait", room], ["send", room]]);
    const got = restore(await unseal(new Uint8Array(Buffer.from(asked[1]!.body, "base64")), key), [])!;
    assert.deepEqual(got.entries, mine);
    assert.deepEqual([got.plan, got.crowded, got.watches.map((w) => w.start), got.found?.id], [{ download: 500, upload: 50 }, [T], [T], finder.id]);
    await answer(p, "send", 204);
    await says(p, "Sent. Finish on the other device. Your tests stay here too.");
    assert.deepEqual(await buttons(p), START);
    assert.equal(await tests(p), 2);
  });
});

test("a sender is told why it failed, and not that nothing was added", async () => {
  const old = "That code is over 10 minutes old. Make a new one.";
  const busy = "Too many tries or transfers right now. Wait a few minutes and try again.";
  const lost = "The connection to the other device broke. Make a new code and try again.";
  await visit({ storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    const cases: [string, [string, number, Record<string, string>?][], string][] = [
      ["wait 410", [["wait", 410]], old],
      ["wait 429", [["wait", 429]], busy],
      ["wait 503 from this server", [["wait", 503, { "Retry-After": "60" }]], busy],
      ["send 409", [["wait", 200], ["send", 409]], lost],
      ["send broken off", [["wait", 200], ["send", 0]], lost],
    ];
    for (const [what, answers, text] of cases) {
      await p.click("Send from this device", MOVE);
      for (const [to, code, headers] of answers) await answer(p, to, code, undefined, headers);
      await says(p, text, what);
      assert.deepEqual(await buttons(p), START, what);
    }
  });
});

test("a sender keeps waiting through broken connections, until the code is 10 minutes old", async () => {
  await visit({ storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    await p.click("Send from this device", MOVE);
    const code = await codeShown(p);
    // A proxy's own 503 has no Retry-After, and isn't a refusal.
    for (const status of [204, 0, 503]) await answer(p, "wait", status);
    await waitFor(p, "wait");
    await p.skew(9.5 * MINUTE);
    await answer(p, "wait", 204);
    await waitFor(p, "wait");
    assert.equal(await codeShown(p), code, "the same code at 9.5 minutes");
    const asked = await wire(p);
    assert.equal(asked.length, 5);
    assert.equal(new Set(asked.map((a) => a.room)).size, 1);
    await p.skew(0.5 * MINUTE);
    await answer(p, "wait", 204);
    await says(p, "That code is over 10 minutes old. Make a new one.");
    assert.equal((await wire(p)).length, 5, "it doesn't ask again");
  });
});

test("the screen is kept on only while sending, and sending works without that", async () => {
  const lock = `window.__locks = []; Object.defineProperty(navigator, "wakeLock", { value: { request: async (type) => {
    if (window.__refuse) throw new DOMException("no", "NotAllowedError");
    const l = { type, on: true, release: async () => { l.on = false; } }; window.__locks.push(l); return l; } } });`;
  await visit({ storage: { "speedtest.history": history([entry(T)]) }, before: lock }, async (p) => {
    const locks = () => p.eval(() => (window as any).__locks.map((l: any) => [l.type, l.on]));
    await p.click("Send from this device", MOVE);
    await waitFor(p, "wait");
    assert.deepEqual(await locks(), [["screen", true]]);
    await p.click("Cancel", MOVE);
    await p.until(() => !(window as any).__locks[0].on);
    await p.click("Send from this device", MOVE);
    await answer(p, "wait", 200);
    await waitFor(p, "send");
    assert.deepEqual(await locks(), [["screen", false], ["screen", true]], "still on while the data goes");
    await answer(p, "send", 204);
    await p.until(() => !(window as any).__locks[1].on);
    await p.eval(() => void ((window as any).__refuse = true));
    await p.click("Send from this device", MOVE);
    await answer(p, "wait", 200);
    await answer(p, "send", 204);
    await says(p, "Sent. Finish on the other device. Your tests stay here too.", "the screen lock was refused");
  });
});

test("only a whole code is tried, and it may be typed loosely", async () => {
  await visit({}, async (p) => {
    for (const bad of ["", "ABCD-EFGH-JKMN-PQR", "ABCD-EFGH-JKMN-PQRST", "ABCD-EFGH-JKMN-PQRU"]) {
      await type(p, "");
      await p.fill(`${MOVE} input`, bad);
      await p.click("Get the tests", MOVE);
      assert.equal(await status(p), "That isn't a whole code. It has 16 letters and numbers.", `typed "${bad}"`);
      assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, `${MOVE} input`), bad, "it can be corrected");
    }
    assert.deepEqual(await wire(p), []);
    await type(p, " oil0 – efgh jkmn-pqrs ");
    await waitFor(p, "receive");
    assert.deepEqual((await wire(p)).map((a) => [a.what, a.room]), [["receive", (await secrets("0110EFGHJKMNPQRS")).room]]);
  });
});

test("a receiver is told why it failed, nothing is added, and the code is still there to correct", async () => {
  const lost = "The connection to the other device broke. Nothing was added. Make a new code and try again.";
  const damaged = "What arrived was damaged, so nothing was added. Make a new code and try again.";
  const busy = "Too many tries or transfers right now. Wait a few minutes and try again.";
  const good = await parcel(pack([entry(T)]));
  await visit({}, async (p) => {
    const cases: [string, number, Uint8Array | undefined, string, Record<string, string>?][] = [
      ["404", 404, undefined, NOTHING],
      ["429", 429, undefined, busy],
      ["503 from this server", 503, undefined, busy, { "Retry-After": "60" }],
      ["503 from a proxy", 503, undefined, lost],
      ["504", 504, undefined, lost],
      ["broken connection", 0, undefined, lost],
      ["cut off", 200, good.slice(0, -1), damaged],
      ["made with another code", 200, await parcel(pack([entry(T)]), "0000000000000000"), damaged],
      ["whole, but not a backup", 200, await parcel('{"app":"other"}'), damaged],
    ];
    for (const [what, code, body, text, headers] of cases) {
      await type(p, CODE);
      await answer(p, "receive", code, body, headers);
      await says(p, text, what);
      assert.equal(await tests(p), 0, what);
      await p.click("Receive on this device", MOVE);
      assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, `${MOVE} input`), CODE, what);
    }
  });
});

test("what arrives is named first, added only after a yes, and can be taken back", async () => {
  const mine = entry(T, {}, "Here");
  const theirs = pack([entry(T + 2), entry(T + 1), entry(T, {}, "There")], { plan: { download: 500, upload: 50 }, watches: [watch], found: finder });
  await visit({ storage: { "speedtest.history": history([mine]) } }, async (p) => {
    const before = await p.saved("speedtest.history");
    await type(p, CODE);
    await answer(p, "receive", 200, await parcel(theirs));
    const what = "2 tests, 1 drop monitor session, problem finder results and plan speeds. 1 test is already here.";
    await p.until((s, t) => document.querySelector(s)!.textContent!.includes(t), MOVE, `Ready to add: ${what}`);
    assert.match(await p.text(MOVE), /Add these only if you started this yourself\. Nothing that's already here changes\./);
    assert.deepEqual(await buttons(p), ["Add to this device", "Don't add"]);
    assert.deepEqual(await p.saved("speedtest.history"), before, "nothing is added yet");
    await p.click("Add to this device", MOVE);
    assert.equal(await status(p), `Added ${what}`);
    assert.deepEqual(await buttons(p), ["Undo", "Done"]);
    assert.equal(await tests(p), 3);
    assert.equal((await p.saved<string[]>("speedtest.history"))[2], before[0], "the one here keeps its name");
    assert.deepEqual(await p.saved("speedtest.plan"), { download: 500, upload: 50 });
    await p.click("Undo", MOVE);
    assert.equal(await status(p), "Taken back. Everything is as it was.");
    assert.deepEqual(await p.saved("speedtest.history"), before);
    assert.deepEqual([await p.saved("speedtest.plan"), await p.saved("speedtest.watches"), await p.saved("speedtest.finder")], [{ download: 0, upload: 0 }, [], null]);
    assert.deepEqual(await buttons(p), START);
  });
});

test("Undo leaves a test that was run since, and Done keeps everything", async () => {
  await visit({}, async (p) => {
    const add = async () => {
      await type(p, CODE);
      await answer(p, "receive", 200, await parcel(pack([entry(T)])));
      await p.until((s) => document.querySelector(s)!.textContent!.includes("Ready to add: 1 test."), MOVE);
      await p.click("Add to this device", MOVE);
      assert.equal(await status(p), "Added 1 test.");
    };
    await add();
    await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
    await p.tell("engine", { type: "done", result: result({ download: 321 }) });
    await p.until(() => JSON.parse(localStorage.getItem("speedtest.history")!).length === 2);
    await p.click("Undo", MOVE);
    const left = await p.saved<string[]>("speedtest.history");
    assert.deepEqual(left.map((t) => t.split("_")[2]), ["321"]);
    await add();
    await p.click("Done", MOVE);
    assert.equal(await status(p), "");
    assert.deepEqual(await buttons(p), START);
    assert.equal(await tests(p), 2);
  });
});

test("Don't add adds nothing, and there is no question if nothing is new", async () => {
  await visit({ storage: { "speedtest.history": history([entry(T + 1), entry(T)]) } }, async (p) => {
    await type(p, CODE);
    await answer(p, "receive", 200, await parcel(pack([entry(T + 2)])));
    await p.until((s) => document.querySelector(s)!.textContent!.includes("Ready to add: 1 test."), MOVE);
    await p.click("Don't add", MOVE);
    assert.equal(await status(p), "Nothing was added.");
    assert.equal(await tests(p), 2);
    await p.click("Receive on this device", MOVE);
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, `${MOVE} input`), "", "a used code is gone from the field");
    await type(p, CODE);
    await answer(p, "receive", 200, await parcel(pack([entry(T + 1), entry(T)])));
    await says(p, "Nothing new to add. 2 tests are already here.");
    assert.deepEqual(await buttons(p), START);
  });
});

test("a scanned link opens the row and gets the tests, without staying in the address or in the open rows", async () => {
  await visit({ path: `/?a=1#move=${CODE}`, open: ["history"] }, async (p) => {
    await waitFor(p, "receive");
    assert.equal(await isOpen(p), true);
    assert.equal(await status(p), "Getting it from the other device…");
    assert.equal(await p.eval(() => location.href), `${b.base}/?a=1`);
    assert.deepEqual((await wire(p)).map((a) => a.room), [(await secrets(CODE)).room]);
    assert.deepEqual(await p.saved("speedtest.open"), ["history"]);
    await p.eval(() => document.querySelector<HTMLElement>("#wifi")!.click());
    assert.deepEqual(await p.saved("speedtest.open"), ["history", "wifi"], "only what the visitor opened");
  });
});

test("a damaged link says so and asks the server nothing", async () => {
  await visit({ path: `/#move=${CODE.slice(1)}`, open: [] }, async (p) => {
    await says(p, "That link's code is damaged. Scan it again, or type the code.");
    assert.equal(await isOpen(p), true);
    assert.equal(await p.eval(() => location.hash), "");
    assert.deepEqual(await buttons(p), ["Receive on this device"]);
    assert.deepEqual(await wire(p), []);
  });
});

test("a link that arrives while this device waits to send takes over", async () => {
  await visit({ storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    await p.click("Send from this device", MOVE);
    await waitFor(p, "wait");
    await p.eval((c) => void (location.hash = `move=${c}`), CODE);
    await waitFor(p, "receive");
    assert.deepEqual((await wire(p)).map((a) => [a.what, a.aborted]), [["wait", true], ["receive", false]]);
    assert.equal(await status(p), "Getting it from the other device…");
    await answer(p, "receive", 404);
    await says(p, NOTHING);
  });
});

test("Cancel stops the request at every step", async () => {
  await visit({ storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    const last = async () => (await wire(p)).at(-1)!;
    await p.click("Send from this device", MOVE);
    await waitFor(p, "wait");
    await p.click("Cancel", MOVE);
    assert.deepEqual([(await last()).what, (await last()).aborted, await status(p)], ["wait", true, ""]);
    await p.click("Send from this device", MOVE);
    await answer(p, "wait", 200);
    await waitFor(p, "send");
    await p.click("Cancel", MOVE);
    assert.deepEqual([(await last()).what, (await last()).aborted, await status(p)], ["send", true, "Stopped."]);
    await type(p, CODE);
    await waitFor(p, "receive");
    await p.click("Cancel", MOVE);
    assert.deepEqual([(await last()).what, (await last()).aborted, await status(p)], ["receive", true, "Stopped."]);
    await p.click("Receive on this device", MOVE);
    await p.click("Cancel", MOVE);
    assert.deepEqual([await status(p), await buttons(p)], ["", START]);
  });
});

test("without a secure address it points to backups, also for a link", async () => {
  const before = `Object.defineProperty(crypto, "subtle", { value: undefined });`;
  await visit({ path: `/#move=${CODE}`, open: [], before, storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    assert.equal(await isOpen(p), true);
    assert.match(await p.text(MOVE), /This needs the site's secure address, starting with https:\/\/\. You can use Back up and Restore a backup instead\./);
    assert.deepEqual([await buttons(p), await wire(p)], [[], []]);
  });
});

test("a closed row carries on, says what it does, and tells screen readers how it ended", async () => {
  const idle = "Move to another device Copies everything saved here to your phone or another computer";
  await visit({ open: [], storage: { "speedtest.history": history([entry(T)]) } }, async (p) => {
    assert.equal(await summary(p), idle);
    await toggle(p);
    assert.equal(await summary(p), "Move to another device", "an open row says its news itself");
    await p.click("Send from this device", MOVE);
    await waitFor(p, "wait");
    await toggle(p);
    assert.match(await summary(p), /^Move to another device Waiting For the other device, until /);
    await answer(p, "wait", 200);
    await waitFor(p, "send");
    assert.equal(await summary(p), "Move to another device Moving Sending…");
    await answer(p, "send", 204);
    const end = "Sent. Finish on the other device. Your tests stay here too.";
    await says(p, end);
    assert.equal(await summary(p), `Move to another device ${end}`);
    const spoken = () => p.eval(() => [...document.querySelectorAll("[role=status]")].filter((e) => !e.closest("details")).map((e) => e.textContent));
    assert.ok((await spoken()).includes(`Move to another device: ${end}`), `spoken: ${await spoken()}`);
  });
});

test("the keyboard works a row and keeps its place, and a question opens a closed row", async () => {
  await visit({ open: [] }, async (p) => {
    const focused = () => p.eval((s) => { const e = document.activeElement!; return e.closest(s) ? e.tagName : `outside: ${e.tagName}`; }, MOVE);
    await p.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.focus(), MOVE);
    await p.key("Enter");
    assert.deepEqual([await isOpen(p), await p.saved("speedtest.open")], [true, ["move"]]);
    await p.click("Receive on this device", MOVE);
    assert.equal(await focused(), "INPUT");
    await p.send("Input.insertText", { text: CODE });
    await p.key("Enter");
    await waitFor(p, "receive");
    assert.equal(await focused(), "DIV", "the field is gone");
    await p.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.focus(), MOVE);
    await p.key("Enter");
    assert.deepEqual([await isOpen(p), await p.saved("speedtest.open")], [false, []]);
    await answer(p, "receive", 200, await parcel(pack([entry(T)])));
    await p.until((s) => document.querySelector<HTMLDetailsElement>(`${s} details`)!.open, MOVE);
    assert.deepEqual(await buttons(p), ["Add to this device", "Don't add"]);
    assert.equal(await focused(), "DIV");
    assert.deepEqual(await p.saved("speedtest.open"), []);
  });
});

});
