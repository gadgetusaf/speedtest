// Moving to another device, and the rows around it: twice, out of order, interrupted, asleep.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toBackup } from "../../web/backup.ts";
import { seal, secrets, unseal } from "../../web/move.ts";
import { type Entry, encode } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const MOVE = "section[aria-labelledby=move]";
const SAYS = `${MOVE} div [role=status]`;
const CLOSED_ROWS_SAY = "main > div > [role=status]";
const SHOWN_CODE = /\b[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}\b/;
const CODE = "ABCDEFGHJKMNPQRS";
const OTHER = "SRQPNMKJHGFEDCBA";
const T = Date.UTC(2026, 4, 5, 12);
const desk = entry(T, {}, "Desk");
const sofa = entry(T + 60_000, { download: 77 }, "Sofa");

const backup = (...entries: Entry[]) => toBackup({ entries, plan: { download: 0, upload: 0 }, crowded: new Set(), watches: [], found: null });
const sealed = async (code: string, text: string) => [...(await seal(text, (await secrets(code)).key))];

/** The other device's side is played by `answer`; screen locks are counted; the pause before a retry is skipped. */
const STUBS = `
  const realFetch = window.fetch, realTimeout = window.setTimeout;
  window.setTimeout = (f, ms, ...a) => realTimeout(f, ms === 1500 ? 0 : ms, ...a);
  window.calls = [];
  window.fetch = (url, o) => {
    const m = /^\\/api\\/move\\/(\\w+)\\/(\\w+)$/.exec(String(url));
    if (!m) return realFetch(url, o);
    return new Promise((ok, no) => {
      const c = { room: m[1], what: m[2], state: "open", body: o.body && [...o.body], ok, no };
      window.calls.push(c);
      const stop = () => { if (c.state === "open") { c.state = "aborted"; no(o.signal.reason); } };
      if (o.signal.aborted) stop(); else o.signal.addEventListener("abort", stop);
    });
  };
  window.locks = [];
  Object.defineProperty(navigator, "wakeLock", { value: { request: () => new Promise((ok, no) => {
    const l = { released: 0, give: () => ok({ release: async () => void l.released++ }), refuse: () => no(new DOMException("Low battery", "NotAllowedError")) };
    window.locks.push(l);
    if (!window.slowLock) l.give();
  }) } });
`;
const open = (o: PageOptions = {}) => b.page({ ...o, before: STUBS + (o.before ?? "") });
const withDesk = { "speedtest.history": history([desk]) };

/** Waits for request number n (from 0) to the relay, and checks what it is. */
async function call(p: Page, n: number, what: string): Promise<{ room: string; body: number[] | null }> {
  const c = await p.until((n) => { const c = (window as any).calls[n]; return c && { room: c.room, what: c.what, body: c.body }; }, n);
  assert.equal(c.what, what, `request ${n}`);
  return c;
}
/** status 0: the connection fails. */
const answer = (p: Page, n: number, status: number, body: number[] | null = null, headers = {}) =>
  p.eval((n, status, body, headers) => {
    const c = (window as any).calls[n];
    c.state = "answered";
    if (status) c.ok(new Response(body && new Uint8Array(body), { status, headers }));
    else c.no(new TypeError("Failed to fetch"));
  }, n, status, body, headers);
const state = (p: Page, n: number) => p.eval((n) => (window as any).calls[n].state, n);
const says = (p: Page, text: string) =>
  p.until((s, t) => document.querySelector<HTMLElement>(s)?.textContent === t, SAYS, text).catch(async (e) => {
    assert.equal(await p.eval((s) => document.querySelector(s)?.textContent, SAYS), text, e.message);
  });
const sees = (p: Page, text: string) => p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.includes(t), MOVE, text);
const buttons = (p: Page) => p.eval((s) => [...document.querySelectorAll(`${s} button`)].map((e) => e.textContent), MOVE);
const names = async (p: Page) => ((await p.saved<string[]>("speedtest.history")) ?? []).map((t) => t.split("_")[7] ?? "");
const code = async (p: Page) => {
  const t = SHOWN_CODE.exec(await p.text(MOVE));
  assert.ok(t, "no code on the page");
  return t[0].replaceAll("-", "");
};
const startSending = async (p: Page) => {
  await p.click("Send from this device", MOVE);
  return code(p);
};
const type = async (p: Page, code: string) => {
  await p.click("Receive on this device", MOVE);
  await p.fill(`${MOVE} input`, code);
  await p.click("Get the tests", MOVE);
};
/** What has the keyboard: a control's name, or the region it is in. */
const focused = (p: Page) => p.eval((s) => {
  const e = document.activeElement!;
  if (e === document.body) return "nothing";
  if (e.matches("input")) return `field ${(e as HTMLInputElement).labels![0]!.textContent!.trim()}`;
  if (e.matches("button, summary")) return e.textContent!.trim();
  return e.closest(s) ? "the move tool" : e.tagName;
}, MOVE);
const isOpen = (p: Page, id: string) => p.eval((id) => document.getElementById(id)!.closest("details")!.open, id);

test("a sender whose row is closed goes on, sends what is saved by then, and says so", async () => {
  const from = await b.page({ storage: withDesk });
  await from.eval((v) => localStorage.setItem("speedtest.history", v), history([sofa, desk])); // as another tab would
  const sent = await startSending(from);
  await from.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.click(), MOVE);
  assert.match(await from.text(`${MOVE} summary`), /^Move to another device\s+Waiting\s+For the other device, until /);

  const to = await b.page({ path: `/#move=${sent}`, open: [] });
  await sees(to, "Ready to add: 2 tests.");
  await from.until((s) => document.querySelector(s)!.textContent === "Move to another device: Sent. Finish on the other device. Your tests stay here too.", CLOSED_ROWS_SAY);
  assert.equal(await isOpen(from, "move"), false);
  assert.doesNotMatch(await from.text(`${MOVE} summary`), /Waiting|Moving/);
  assert.deepEqual(await names(from), ["Sofa", "Desk"]);
  await from.close();
  await to.close();
});

test("reloading before agreeing adds nothing, and doesn't use the link again", async () => {
  const p = await open({ path: `/?x=1#move=${CODE}`, storage: { "speedtest.history": history([]) } });
  await call(p, 0, "receive");
  await answer(p, 0, 200, await sealed(CODE, backup(desk)));
  await sees(p, "Ready to add: 1 test.");
  assert.equal(await p.eval("location.href"), `${b.base}/?x=1`);
  await p.reload();
  assert.deepEqual(await buttons(p), ["Receive on this device"]);
  assert.equal(await p.eval("calls.length"), 0);
  assert.deepEqual(await names(p), []);
  await p.close();
});

test("a sender outlasts dropped connections and a restarting server, under one code", async () => {
  const p = await open({ storage: withDesk });
  const shown = await startSending(p);
  const { room, key } = await secrets(shown);
  for (const [n, status] of [0, 503, 502, 204].entries()) {
    assert.equal((await call(p, n, "wait")).room, room, `room after ${n} answers`);
    await answer(p, n, status);
  }
  await call(p, 4, "wait");
  assert.equal(await code(p), shown);
  await answer(p, 4, 200);
  const sent = await call(p, 5, "send");
  assert.equal(sent.room, room);
  assert.deepEqual(JSON.parse(await unseal(new Uint8Array(sent.body!), key)).tests, [encode(desk, true)]);
  await says(p, "Sending…");
  await answer(p, 5, 204);
  await says(p, "Sent. Finish on the other device. Your tests stay here too.");
  await p.close();
});

test("a device that slept past the code's 10 minutes says it is too old", async () => {
  const p = await open({ storage: withDesk });
  await startSending(p);
  await call(p, 0, "wait");
  await p.skew(9 * 60_000);
  await answer(p, 0, 204);
  await call(p, 1, "wait"); // still good after 9
  await p.skew(61_000);
  await answer(p, 1, 0); // sleep broke the connection
  await says(p, "That code is over 10 minutes old. Make a new one.");
  assert.deepEqual(await buttons(p), ["Send from this device", "Receive on this device"]);
  assert.doesNotMatch(await p.text(MOVE), SHOWN_CODE);
  assert.equal(await p.eval("calls.length"), 2);
  await p.close();
});

test("a transfer that breaks halfway lets go of the screen, and the next try has a new code", async () => {
  const p = await open({ storage: withDesk });
  const first = await startSending(p);
  await call(p, 0, "wait");
  assert.deepEqual(await p.eval("locks.map((l) => l.released)"), [0]);
  await answer(p, 0, 200);
  await call(p, 1, "send");
  await answer(p, 1, 409);
  // A sender isn't told that nothing was added: it wasn't getting anything.
  await says(p, "The connection to the other device broke. Make a new code and try again.");
  await p.until("locks[0].released === 1");
  const second = await startSending(p);
  assert.notEqual(second, first);
  await says(p, "");
  assert.equal((await call(p, 2, "wait")).room, (await secrets(second)).room);
  await p.close();
});

test("cancelling before the screen lock is granted still gives it back, and offers no code", async () => {
  const p = await open({ storage: withDesk, before: "window.slowLock = true;" });
  await startSending(p);
  await p.click("Cancel", MOVE);
  await p.eval("locks[0].give()");
  await p.until("locks[0].released === 1");
  assert.equal(await p.eval("calls.length"), 0);
  assert.deepEqual(await buttons(p), ["Send from this device", "Receive on this device"]);
  await says(p, "");
  await p.close();
});

test("sending works where the screen can't be kept on", async () => {
  const p = await open({ storage: withDesk, before: "window.slowLock = true;" });
  const shown = await startSending(p);
  await p.eval("locks[0].refuse()");
  assert.equal((await call(p, 0, "wait")).room, (await secrets(shown)).room);
  assert.equal(await code(p), shown);
  await p.close();
});

test("the code's end is given in the time after clocks go forward", async () => {
  const p = await open({ storage: withDesk });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  // 1:55 at night; at 2:00 it becomes 3:00.
  await p.eval((t) => { Date.now = () => t; }, Date.UTC(2026, 2, 8, 6, 55));
  await startSending(p);
  const text = (await p.text(MOVE)).replace(/\s+/g, " ");
  assert.match(text, /The code works once, until 3:05 AM\./);
  await p.close();
});

test("a link opened while waiting to send ends the sending", async () => {
  const p = await open({ storage: withDesk });
  await startSending(p);
  await call(p, 0, "wait");
  await p.eval((c) => { location.hash = `move=${c}`; }, CODE);
  assert.equal((await call(p, 1, "receive")).room, (await secrets(CODE)).room);
  assert.equal(await state(p, 0), "aborted");
  await p.until("locks[0].released === 1");
  await says(p, "Getting it from the other device…");
  await answer(p, 1, 200, await sealed(CODE, backup(sofa, desk)));
  await sees(p, "Ready to add: 1 test. 1 test is already here.");
  await p.close();
});

test("of two links in a row, only the last one counts", async () => {
  const p = await open({ path: `/#move=${CODE}` });
  await call(p, 0, "receive");
  await p.eval((c) => { location.hash = `move=${c}`; }, OTHER);
  assert.equal((await call(p, 1, "receive")).room, (await secrets(OTHER)).room);
  assert.equal(await state(p, 0), "aborted");
  await says(p, "Getting it from the other device…"); // the first one's end isn't news
  await answer(p, 1, 200, await sealed(OTHER, backup(sofa)));
  await sees(p, "Ready to add: 1 test.");
  await p.click("Add to this device", MOVE);
  assert.deepEqual(await names(p), ["Sofa"]);
  await p.close();
});

test("Cancel holds while what arrived is being unpacked", async () => {
  const p = await open({ before: `
    const decrypt = SubtleCrypto.prototype.decrypt;
    SubtleCrypto.prototype.decrypt = function (...a) { return new Promise((r) => { window.unpack = () => { const d = decrypt.apply(this, a); r(d); return d.then(() => {}); }; }); };` });
  try {
    await type(p, CODE);
    await call(p, 0, "receive");
    await answer(p, 0, 200, await sealed(CODE, backup(desk)));
    await p.until("!!window.unpack");
    await p.click("Cancel", MOVE);
    await says(p, "Stopped.");
    await p.eval("unpack()");
    // Give the wrong question every chance to appear.
    await p.eval(async (s) => { for (let i = 0; i < 30 && !document.querySelector(s)!.textContent!.includes("Ready to add"); i++) await new Promise((r) => setTimeout(r, 10)); }, MOVE);
    assert.deepEqual(await buttons(p), ["Receive on this device"]);
    await says(p, "Stopped.");
  } finally {
    await p.close();
  }
});

test("the whole of receiving works from the keyboard, which never loses its place", async () => {
  const p = await open({ open: ["move"] });
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} button`)!.focus(), MOVE);
  await p.key("Enter");
  assert.equal(await focused(p), "field Code from the other device");
  await p.send("Input.insertText", { text: "abcd-efgh" });
  await p.key("Enter");
  await says(p, "That isn't a whole code. It has 16 letters and numbers.");
  assert.equal(await focused(p), "field Code from the other device");
  await p.send("Input.insertText", { text: "-jkmn-pqrs" }); // goes on where it was
  await p.key("Enter");
  assert.equal((await call(p, 0, "receive")).room, (await secrets(CODE)).room);
  assert.equal(await focused(p), "the move tool");
  await answer(p, 0, 200, await sealed(CODE, backup(desk)));
  await sees(p, "Ready to add: 1 test.");
  for (const [button, then] of [["Add to this device", "Added 1 test."], ["Undo", "Taken back. Everything is as it was."]] as const) {
    await p.until((s) => document.activeElement?.closest(s), MOVE);
    await p.key("Tab");
    assert.equal(await focused(p), button);
    await p.key("Enter");
    await says(p, then);
    assert.equal(await focused(p), "the move tool", `after ${button}`);
  }
  assert.deepEqual(await names(p), []);
  await p.close();
});

test("a code that failed is still there to correct, and gone once it worked", async () => {
  const p = await open();
  const field = () => p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input`)!.value, MOVE);
  await type(p, `${CODE.slice(0, -1)}T`);
  await call(p, 0, "receive");
  await answer(p, 0, 404);
  await says(p, "Nothing is waiting under this code. Check it, keep the other device's page open, and make a new code if this one was used before.");
  await p.click("Receive on this device", MOVE);
  assert.equal(await field(), `${CODE.slice(0, -1)}T`);
  await says(p, "");
  await p.fill(`${MOVE} input`, CODE);
  await p.click("Get the tests", MOVE);
  await call(p, 1, "receive");
  await answer(p, 1, 200, await sealed(CODE, backup(desk)));
  await sees(p, "Ready to add: 1 test.");
  await p.click("Don't add", MOVE);
  await says(p, "Nothing was added.");
  assert.deepEqual(await names(p), []);
  await p.click("Receive on this device", MOVE);
  assert.equal(await field(), "");
  await p.close();
});

test("Undo keeps a test that was run after adding", async () => {
  const p = await open({ storage: withDesk });
  await type(p, CODE);
  await call(p, 0, "receive");
  await answer(p, 0, 200, await sealed(CODE, backup(sofa, desk)));
  await sees(p, "Ready to add: 1 test. 1 test is already here.");
  await p.click("Add to this device", MOVE);
  assert.deepEqual(await names(p), ["Sofa", "Desk"]);
  await p.click("Start test", "section[aria-label=Test]");
  await p.tell("engine", { type: "done", result: result({ download: 321 }) });
  await p.until(() => JSON.parse(localStorage.getItem("speedtest.history")!).length === 3);
  await p.click("Undo", MOVE);
  await says(p, "Taken back. Everything is as it was.");
  const left = await p.saved<string[]>("speedtest.history");
  assert.deepEqual(left.map((t) => t.split("_")[2]), ["321", "480"]);
  assert.equal(left[1], encode(desk, true));
  await p.close();
});

test("a row that a link opened isn't remembered as the visitor's choice", async () => {
  const p = await open({ path: "/#move=broken", open: ["wifi"] });
  await says(p, "That link's code is damaged. Scan it again, or type the code.");
  assert.equal(await isOpen(p, "move"), true);
  await p.eval(() => document.getElementById("monitor")!.click());
  assert.deepEqual(await p.saved("speedtest.open"), ["wifi", "monitor"]);
  await p.reload();
  assert.deepEqual([await isOpen(p, "wifi"), await isOpen(p, "monitor"), await isOpen(p, "move")], [true, true, false]);
  await p.close();
});

test("Space and Enter work a row, and each press is remembered", async () => {
  const p = await open({ open: [] });
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.focus(), MOVE);
  for (const [key, now] of [[" ", true], ["Enter", false], ["Enter", true]] as const) {
    await p.key(key, key === " " ? "Space" : key);
    assert.equal(await isOpen(p, "move"), now, `after "${key}"`);
    assert.deepEqual(await p.saved("speedtest.open"), now ? ["move"] : [], `after "${key}"`);
  }
  await p.close();
});

test("every step fits a 320 px phone", async () => {
  const p = await open({ width: 320, open: ["move"], storage: withDesk });
  const fits = async (step: string) => assert.deepEqual(await p.eval((s) =>
    [...document.querySelectorAll<HTMLElement>(`${s} details > div *`)].filter((e) => { const r = e.getBoundingClientRect(); return r.right > 320 || r.left < 0 || e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display === "block"; }).map((e) => e.textContent), MOVE), [], step);
  await startSending(p);
  assert.equal(await p.count(`${MOVE} [role=img]`), 1);
  await fits("waiting");
  await p.click("Cancel", MOVE);
  await p.click("Receive on this device", MOVE);
  await fits("typing");
  await p.fill(`${MOVE} input`, CODE);
  await p.click("Get the tests", MOVE);
  await p.until("calls.some((c) => c.what === 'receive')");
  await answer(p, await p.eval("calls.length - 1"), 200, await sealed(CODE, backup(sofa)));
  await sees(p, "Ready to add: 1 test.");
  await fits("asking");
  await p.close();
});

test("the other device's arrival doesn't take the keyboard from a field being filled in", async () => {
  const p = await open({ storage: withDesk });
  try {
    await startSending(p);
    await call(p, 0, "wait");
    await p.eval(() => document.querySelector<HTMLElement>("section[aria-labelledby=wifi] input[type=text], section[aria-labelledby=wifi] input:not([type])")!.focus());
    assert.equal(await focused(p), "field Room name");
    await p.key("1", "Digit1");
    await answer(p, 0, 200);
    await call(p, 1, "send");
    await says(p, "Sending…");
    await p.settle();
    await p.key("2", "Digit2");
    assert.deepEqual([await focused(p), await p.eval(() => document.querySelector<HTMLInputElement>("section[aria-labelledby=wifi] input:not([type=radio])")!.value)], ["field Room name", "12"]);
  } finally {
    await p.close();
  }
});

test("a question that comes while a field elsewhere is being filled in leaves the keyboard there", async () => {
  const p = await open({ open: ["move", "wifi"] });
  try {
    await type(p, CODE);
    await call(p, 0, "receive");
    await p.eval(() => document.querySelector<HTMLElement>("section[aria-labelledby=wifi] input:not([type=radio])")!.focus());
    await answer(p, 0, 200, await sealed(CODE, backup(desk)));
    await sees(p, "Ready to add: 1 test.");
    await p.settle();
    assert.equal(await focused(p), "field Room name");
  } finally {
    await p.close();
  }
});

test("the screen is kept on again when the page comes back into view, and let go at the end", async () => {
  const p = await open({ storage: withDesk });
  await startSending(p);
  await call(p, 0, "wait");
  const released = () => p.eval("locks.map((l) => l.released)");
  await p.eval(() => void document.dispatchEvent(new Event("visibilitychange")));
  await p.until("locks.length === 2 && locks[0].released === 1");
  assert.deepEqual(await released(), [1, 0]);
  await p.click("Cancel", MOVE);
  await p.until("locks[1].released === 1");
  await p.eval(() => void document.dispatchEvent(new Event("visibilitychange")));
  await p.settle();
  assert.deepEqual(await released(), [1, 1], "nothing is asked for once it's over");
  await p.close();
});

test("a blocked network is told so on both sides, instead of a code that can't work", async () => {
  const p = await open({ storage: withDesk });
  const text = "This site doesn't accept transfers from your network. You can use Back up and Restore a backup instead.";
  await startSending(p);
  await call(p, 0, "wait");
  await answer(p, 0, 403);
  await says(p, text);
  await type(p, CODE);
  await call(p, 1, "receive");
  await answer(p, 1, 403);
  await says(p, text);
  await p.close();
});

test("a browser that can't unpack what arrives says so before a code is used up", async () => {
  const p = await open({ storage: withDesk, path: `/#move=${CODE}`, before: "delete window.DecompressionStream;" });
  await sees(p, "This browser is too old for this. You can use Back up and Restore a backup instead.");
  assert.deepEqual([await buttons(p), await p.eval("calls.length")], [[], 0]);
  await p.close();
});
