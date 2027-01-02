// Helping someone from afar: two real pages, through the real server.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Result } from "../../engine/types.ts";
import type { Msg } from "../../web/help.ts";
import { type End, LIFE, Line, newMe } from "../../web/helpline.ts";
import { newCode } from "../../web/move.ts";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

const HELP = "section[aria-labelledby=help]";
const CARD = "section[aria-label='Help from someone else']";
const BAR = "[aria-label='Someone is helping']";
const shot = async (p: Page, name: string) => { if (process.env.SHOTS) await p.screenshot(`${process.env.SHOTS}/${name}.png`); };
const says = (p: Page, where: string, what: RegExp) =>
  p.until((s, r) => new RegExp(r).test(document.querySelector<HTMLElement>(s)?.innerText ?? ""), where, what.source);
const open = (o: PageOptions = {}) => b.page({ open: ["help"], ...o });

/** Closes both, and gives the room back, as a client may have only a few. */
async function end(helper: Page, ...others: Page[]) {
  const name = (await helper.text(HELP)).includes("Stop watching") ? "Stop watching" : "Cancel";
  await helper.click(name, HELP);
  for (const p of [helper, ...others]) await p.close();
}
async function offer(o: PageOptions = {}): Promise<{ helper: Page; code: string }> {
  const helper = await open(o);
  await helper.click("Help someone now", HELP);
  await says(helper, HELP, /Waiting for the other person to open the link and agree/);
  return { helper, code: (await helper.text(`${HELP} .code`)).replaceAll("-", "") };
}
async function pair(o: PageOptions = {}, o2: PageOptions = {}): Promise<{ helper: Page; helped: Page; code: string }> {
  const { helper, code } = await offer(o);
  const helped = await open({ ...o2, path: `/#help=${code}` });
  await helped.click("Let them watch", CARD);
  await says(helped, CARD, /The other person is connected/);
  await says(helper, HELP, /Pick the first step/);
  return { helper, helped, code };
}
/** Plays the engine of the page: a test from start to end. */
async function runs(p: Page, r: Partial<Result> = {}, meanwhile = async () => {}) {
  await p.tell("engine", { type: "progress", progress: { phase: "ping", value: 12, t: 0 } });
  await p.tell("engine", { type: "progress", progress: { phase: "download", value: 87.6, t: 500 } });
  await meanwhile();
  await p.tell("engine", { type: "done", result: result(r) });
}
const rows = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} .tests li`)].map((e) => e.innerText.replace(/\s+/g, " ")), HELP);
const has = (p: Page, n: number) => p.until((s, n) => document.querySelectorAll(`${s} .tests li`).length === n, HELP, n);
const wide = (p: Page) => p.eval(() => document.documentElement.scrollWidth <= innerWidth);
/** Someone with a program of their own instead of the page. */
function stranger(role: "helper" | "helped", code: string, greet: Msg[] = []) {
  Object.assign(globalThis, { location: { origin: b.base } });
  const s = { ends: [] as End[], heard: [] as Msg[], line: null as unknown as Line };
  s.line = new Line({ role, code, me: newMe(), peer: null, until: Date.now() + LIFE, onlink() {}, onpeer() {}, onend: (e) => s.ends.push(e), greet: () => greet, hear: (m) => s.heard.push(m) });
  void s.line.start();
  return s;
}
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 300; i++, await sleep(20)) if (ok()) return;
  assert.fail(`never: ${what}`);
}

test("a helper sees each test live and says what to try, and finds that it is the Wi-Fi", async () => {
  const { helper, helped } = await pair({}, { storage: { "speedtest.history": history([entry(1_700_000_000_000, {}, "Old one")]) } });
  await shot(helper, "helper-start");
  assert.match(await helped.text(BAR), /They can see your tests/);
  assert.match(await helped.text(CARD), /Wait here for the first step/);

  await helper.click("Test now", HELP);
  await says(helper, HELP, /Asked: “Test now”/);
  await says(helped, CARD, /Please run a test where you are now/);
  assert.equal((await helped.asked("engine")).length, 0, "nothing starts by itself");
  await helped.click("Start the test", CARD);
  await runs(helped, { download: 100 }, async () => {
    await says(helped, CARD, /Testing\. Stay where you are/);
    await says(helper, HELP, /Testing their download/);
    await helper.until((s) => /87\.6/.test(document.querySelector(`${s} svg .value`)?.textContent ?? ""), HELP);
    assert.ok(await helper.eval((s) => [...document.querySelectorAll<HTMLButtonElement>(`${s} .steps button`)].slice(0, -1).every((x) => x.ariaDisabled === "true"), HELP));
    assert.ok(await helper.eval((s) => { // they keep the focus, and do nothing
      const [, other] = document.querySelectorAll<HTMLButtonElement>(`${s} .steps button`);
      other!.focus();
      other!.click();
      return document.activeElement === other;
    }, HELP));
    await says(helper, HELP, /Testing their download/);
    assert.equal(await helper.eval((s) => document.querySelectorAll(`${s} .steps button`)[1]!.getAttribute("aria-pressed"), HELP), "false");
    await shot(helper, "helper-live");
    await shot(helped, "helped-live");
  });
  await has(helper, 1);
  await says(helped, CARD, /Thank you\. Wait for the next step/);
  assert.deepEqual(await rows(helper), ["Where they were at first Download 100 Mbps, upload 41.0 Mbps, ping 12 ms"]);

  await helper.click("Go beside the router and test there", HELP);
  await says(helped, CARD, /stand right beside your router/);
  await helped.click("I'm there, start the test", CARD);
  await runs(helped, { download: 400 });
  await has(helper, 2);
  await helper.click("Test now", HELP);
  await says(helped, CARD, /Please run a test/);
  await helped.click("Start the test", CARD);
  await runs(helped, { download: 410 });
  await has(helper, 3);
  await says(helper, HELP, /So far: 2 of 2 beside the router, 0 of 2 at the usual spot/);
  for (const [n, pick, press] of [[4, "Go back to the usual spot and test there", "I'm there, start the test"], [5, "Test now", "Start the test"]] as const) {
    await helper.click(pick, HELP);
    await helped.until((s, t) => [...document.querySelectorAll(`${s} button`)].some((x) => x.textContent === t), CARD, press);
    await helped.click(press, CARD);
    await runs(helped, { download: 90 + n });
    await has(helper, n);
  }
  await says(helper, HELP, /Your Wi-Fi loses speed on the way to “The usual spot”/);
  await says(helper, HELP, /“you” is the person you help/);
  await shot(helper, "helper-verdict");

  await helper.click("All done, thank you", HELP);
  await says(helped, CARD, /All done\. They can't see your tests any more/);
  await says(helper, HELP, /All done\. You don't see their tests any more/);
  assert.equal(await helped.count(BAR), 0);
  assert.equal((await rows(helper)).length, 5, "still there to read");
  assert.equal(await helper.saved("speedtest.history"), null, "theirs are never saved here");
  const names = (await helped.saved<string[]>("speedtest.history")).map((t) => decodeURIComponent(t.split("_")[7] ?? ""));
  assert.deepEqual(names, ["Usual spot", "Usual spot", "By the router", "By the router", "", "Old one"]);
  for (const p of [helper, helped]) assert.equal(await p.eval(() => sessionStorage.getItem("speedtest.help.helper") ?? sessionStorage.getItem("speedtest.help.helped")), null);
  await helper.close();
  await helped.close();
});

test("nothing connects before they agree, and the code leaves the address at once", async () => {
  const { helper, code } = await offer();
  const helped = await open({ path: `/?x=1#help=${code}`, before: "window.__sockets = 0; { const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); window.__sockets++; } }; }" });
  assert.equal(await helped.eval("location.href"), `${b.base}/?x=1`);
  await says(helped, CARD, /Go on only if you know this person and asked for their help/);
  assert.equal(await helped.eval(() => document.activeElement?.getAttribute("aria-label")), "Help from someone else");
  await sleep(300);
  assert.equal(await helped.eval("__sockets"), 0);
  assert.match(await helper.text(HELP), /Waiting for the other person/);
  await helped.click("No, don't", CARD);
  assert.equal(await helped.count(CARD), 0);
  assert.equal(await helped.eval("__sockets"), 0);
  await end(helper, helped);
});

test("a code that was typed works, and only for one pair", async () => {
  const { helper, code } = await offer();
  const helped = await open();
  await helped.click("I got a code", HELP);
  await helped.fill(`${HELP} input`, "ABCD");
  await helped.click("Go on", HELP);
  await says(helped, HELP, /isn't a whole code/);
  await helped.fill(`${HELP} input`, code.toLowerCase());
  await helped.click("Go on", HELP);
  await helped.click("Let them watch", CARD);
  await says(helper, HELP, /Pick the first step/);

  const third = await open({ path: `/#help=${code}` });
  await third.click("Let them watch", CARD);
  await says(third, CARD, /already used\. It works for one pair only/);
  const second = stranger("helper", code);
  await until(() => second.ends.length > 0, "a second helper is turned away");
  assert.deepEqual(second.ends, ["used"]);
  assert.match(await helped.text(CARD), /The other person is connected/);

  await helper.click("Stop watching", HELP);
  await says(helped, CARD, /The other person stopped\. They can't see your tests any more/);
  await says(helper, HELP, /Stopped\. You don't see their tests any more/);
  await third.click("Close", CARD);
  await third.eval((c) => void (location.hash = `help=${c}`), code); // again, once it is over
  await third.click("Let them watch", CARD);
  await says(third, CARD, /already used/);
  await third.eval((c) => void (location.hash = `help=${c}`), newCode());
  await third.click("Let them watch", CARD);
  await says(third, CARD, /Nothing is waiting under this code/);
  await third.eval(() => void (location.hash = "help=oops"));
  await says(third, CARD, /link's code is damaged/);
  assert.equal(await third.eval("location.hash"), "");
  for (const p of [helper, helped, third]) await p.close();
});

test("both come back after a reload or a lost connection, with all that happened meanwhile", async () => {
  // Counts what each page's connection carries, and can cut it.
  const cut = "{ const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); window.__ws = this; } }; }";
  const { helper, helped } = await pair({ before: cut }, { before: cut });
  await helper.click("Put a cable in", HELP);
  await helped.click("The cable is in", CARD).catch(async () => { await says(helped, CARD, /network cable/); await helped.click("The cable is in", CARD); });
  await says(helper, HELP, /They did that\. Pick the next step/);

  await helper.eval("__ws.close()"); // as when a phone's screen locks
  await says(helped, CARD, /The other person's connection was lost|The other person is connected/);
  await helper.click("Test now", HELP).catch(() => {}); // it may not be back yet
  await says(helper, HELP, /Pick the next step|Asked/);
  if (!/Asked/.test(await helper.text(HELP))) await helper.click("Test now", HELP);
  await says(helped, CARD, /Please run a test/);
  await helped.click("Start the test", CARD);
  await runs(helped, { download: 700 });
  await has(helper, 1);

  await helper.reload(); // it had the result only in memory
  await has(helper, 1);
  assert.match((await rows(helper))[0]!, /^On a cable Download 700/);
  await helped.reload();
  await says(helped, BAR, /They can see your tests/);
  await says(helped, CARD, /The other person is connected/);
  await says(helper, HELP, /They did that/);

  // The step waits for whoever wasn't there.
  await helped.eval("window.WebSocket = class { close() {} }; __ws.close()");
  await says(helped, CARD, /Your connection was lost\. Trying again/);
  await says(helper, HELP, /The other person's connection was lost/);
  assert.match(await helper.text(HELP), /If they closed the page, this code won't let them back in/);
  await helper.eval("window.WebSocket = class { close() {} }; __ws.close()");
  await says(helper, HELP, /Your connection was lost\. Trying again/);
  await helped.click("Stop", BAR); // also without a connection
  await says(helped, CARD, /Stopped\. They can't see your tests any more/);
  await end(helper);
  await helped.close();
});

test("tests they start themselves are marked so, one from before stays private, and little is sent", async () => {
  const count = "{ const send = WebSocket.prototype.send; window.__sent = []; WebSocket.prototype.send = function (d) { if (typeof d !== 'string') window.__sent.push(d.byteLength); return send.call(this, d); }; }";
  const { helper, code } = await offer();
  const helped = await open({ before: count });
  await helped.click("Start test", "main");
  await runs(helped, { download: 11 });
  await helped.eval((c) => void (location.hash = `help=${c}`), code);
  await helped.click("Let them watch", CARD);
  await says(helper, HELP, /Pick the first step/);
  await sleep(200);
  const began = performance.now();
  const before = await helped.eval<number>("__sent.length");
  await helped.click("Run again", "main");
  await runs(helped, { download: 22 }, async () => {
    for (let i = 0; i < 40; i++) { // 2 seconds of a real test's updates
      await helped.tell("engine", { type: "progress", progress: { phase: "download", value: 100 + i, t: 600 + i * 50 } });
      await sleep(45);
    }
  });
  await has(helper, 1);
  assert.match((await rows(helper))[0]!, /^Started by themselves Download 22/);
  const sent = (await helped.eval<number[]>("__sent")).slice(before);
  // One every 600 ms, and a few at the ends. How long it all takes depends on the computer.
  const most = Math.ceil((performance.now() - began) / 600) + 3;
  assert.ok(sent.length >= 4 && sent.length <= most, `${sent.length} frames, and ${most} are fine`);
  assert.ok(sent.every((n) => n < 400), `${sent}`);
  // A test that is stopped says so.
  await helped.click("Run again", "main");
  await helped.tell("engine", { type: "progress", progress: { phase: "download", value: 5, t: 500 } });
  await says(helper, HELP, /Testing their download/);
  await helped.click("Stop", "main");
  await says(helper, HELP, /Their test didn't finish/);
  await end(helper, helped);
});

test("a test for a helper asks about data first, and a refusal starts nothing", async () => {
  const month = new Date();
  const from = `${month.getFullYear()}-${`${month.getMonth() + 1}`.padStart(2, "0")}-01`;
  const { helper, helped } = await pair({}, { storage: { "speedtest.history": history([entry(1_700_000_000_000)]), "speedtest.data": { from, used: 5, before: 0, limit: 5, day: 1 } } });
  await helper.click("Test now", HELP);
  await says(helped, CARD, /Please run a test/);
  await helped.click("Start the test", CARD);
  await says(helped, "dialog", /This test needs/);
  await helped.click("Don't test", "dialog");
  await says(helped, CARD, /No test was run/);
  assert.equal((await helped.asked("engine")).length, 0);
  await helped.click("Try again", CARD);
  await helped.click("Test anyway", "dialog");
  await runs(helped);
  await has(helper, 1);
  await end(helper, helped);
});

test("a hostile helper or a hostile person helped gets nothing onto the page", async () => {
  const code = newCode();
  const evil = stranger("helper", code, [{ t: "step", n: 1, step: "<img src=x onerror=alert(1)>" } as unknown as Msg]);
  await sleep(300);
  const helped = await open({ path: `/#help=${code}` });
  await helped.click("Let them watch", CARD);
  await says(helped, CARD, /damaged or wasn't allowed, so this stopped/);
  assert.equal(await helped.count(`${CARD} img`), 0);
  await until(() => evil.ends.length > 0, "it ends for both");

  // Steps as fast as they can be sent start no test, and only the last one shows.
  const quick = newCode();
  const pushy = stranger("helper", quick, [{ t: "step", n: 1, step: "vpn" }, { t: "step", n: 2, step: "router" }, { t: "step", n: 1, step: "cable" }]);
  await sleep(300);
  await helped.eval((c) => void (location.hash = `help=${c}`), quick);
  await helped.click("Let them watch", CARD);
  await says(helped, CARD, /beside your router/);
  assert.equal((await helped.asked("engine")).length, 0);
  assert.deepEqual(pushy.heard.map((m) => m.t), ["still"], "that is all they get");
  await helped.close();
  pushy.line.stop();

  const { helper, code: theirs } = await offer();
  const liar = stranger("helped", theirs, [{ t: "result", entry: "<script>alert(1)</script>", place: "here", vpnOff: false, paused: false, crowded: false }]);
  await says(helper, HELP, /damaged or wasn't allowed, so this stopped/);
  assert.equal(await helper.count(`${HELP} script`), 0);
  await until(() => liar.ends.length > 0, "it ends for both");
  await helper.close();
});

// The test needs all six connections that browsers open to a site.
test("while connected, the browser still opens six other connections", async () => {
  const { helper, helped } = await pair();
  const opened = await helped.eval(async () => {
    const { id } = await (await fetch("/api/test", { method: "POST" })).json();
    const stop = new AbortController();
    let n = 0;
    // Big enough that none is over, and nobody reads them, so little is moved.
    for (let i = 0; i < 8; i++) void fetch(`/api/test/${id}/download?bytes=300000000`, { signal: stop.signal }).then(() => n++, () => {});
    await new Promise((r) => setTimeout(r, 1000));
    const most = n;
    stop.abort();
    void fetch(`/api/test/${id}`, { method: "DELETE" });
    return most;
  });
  assert.equal(opened, 6);
  await says(helped, CARD, /The other person is connected/);
  await end(helper, helped);
});

test("both sides fit a small screen in the dark, and work with the keyboard", async () => {
  const small = { width: 320, dark: true };
  const { helper, code } = await offer(small);
  assert.ok(await wide(helper));
  await shot(helper, "helper-code-320");
  const helped = await open({ ...small, path: `/#help=${code}` });
  assert.ok(await wide(helped));
  await shot(helped, "helped-ask-320");
  await helped.key("Tab");
  assert.equal(await helped.eval(() => document.activeElement?.textContent), "Let them watch");
  await helped.key("Enter");
  await says(helper, HELP, /Pick the first step/);
  await helper.eval((s) => document.querySelector<HTMLElement>(`${s} .steps li:nth-child(5) button`)!.focus(), HELP);
  await helper.key("Enter");
  await says(helped, CARD, /turn off your VPN/);
  await helped.eval((s) => document.querySelector<HTMLElement>(`${s} .main`)!.focus(), CARD);
  await shot(helped, "helped-step-320");
  await helped.until((s) => document.querySelector(`${s} .main`)!.ariaDisabled !== "true", CARD);
  await helped.key("Enter");
  await says(helped, CARD, /Thank you/);
  assert.ok(await helped.eval((s) => document.querySelector(s)!.contains(document.activeElement), CARD), "focus isn't lost");
  await helped.eval(() => scrollTo(0, 2000));
  await sleep(50);
  assert.equal(await helped.eval((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().top), BAR), 0, "it stays in view");
  assert.ok(await wide(helper) && await wide(helped));
  await shot(helper, "helper-320");
  await end(helper, helped);
});

test("a step that changes under the finger does nothing for a moment, and doesn't move the page again", async () => {
  const { helper, helped } = await pair();
  await helper.click("Turn off the VPN", HELP);
  await says(helped, CARD, /turn off your VPN/);
  await helper.click("Test now", HELP);
  await says(helped, CARD, /run a test where you are now/);
  const pressed = await helped.eval((s) => {
    const e = document.querySelector<HTMLButtonElement>(`${s} button.main`)!;
    e.click();
    return e.ariaDisabled;
  }, CARD);
  assert.equal(pressed, "true");
  await helped.settle();
  assert.equal((await helped.asked("engine")).length, 0, "the press was meant for the step before");
  await helped.click("Start the test", CARD);
  assert.equal((await helped.asked("engine")).length, 1);
  await end(helper, helped);
});

test("the helper's keyboard keeps its place as the other person joins, and when they leave", async () => {
  const { helper, code } = await offer();
  const wrote = await helper.eval((s) => { const e = document.querySelector(`${s} .ways p.note[role=status]`); return e && e.textContent; }, HELP);
  assert.equal(wrote, "", "the line that tells of copying is there before its text");
  await helper.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((x) => x.textContent === "Copy link")!.focus(), HELP);
  const helped = await open({ path: `/#help=${code}` });
  await helped.click("Let them watch", CARD);
  await says(helper, HELP, /Pick the first step/);
  assert.ok(await helper.eval((s) => document.querySelector(s)!.contains(document.activeElement), HELP), "the link's buttons went away");
  const first = `${HELP} .steps button`;
  await helper.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), first);
  await helped.close(); // their page is gone, but may come back
  await helper.until((s) => document.querySelector(s)!.ariaDisabled === "true", first);
  await helper.key("Enter");
  assert.ok(await helper.eval((s) => document.activeElement === document.querySelector(s), first), "the step keeps the focus");
  assert.equal(await helper.eval((s) => document.querySelector(s)!.getAttribute("aria-pressed"), first), "false", "nothing was asked");
  await end(helper);
});

test("a test that already ran when they agreed stays private", async () => {
  const { helper, code } = await offer();
  const helped = await open();
  await helped.click("Start test");
  await helped.tell("engine", { type: "progress", progress: { phase: "download", value: 87.6, t: 500 } });
  await helped.eval((c) => void (location.hash = `help=${c}`), code);
  await says(helped, CARD, /Someone wants to help/);
  await helped.click("Let them watch", CARD);
  await says(helper, HELP, /Pick the first step/);
  await sleep(1500);
  assert.doesNotMatch(await helper.text(HELP), /87\.6/);
  await helped.tell("engine", { type: "done", result: result() });
  await sleep(300);
  assert.equal((await rows(helper)).length, 0);
  assert.equal((await helped.saved("speedtest.history")) !== null, true, "it is still saved here");
  await helped.click("Run again");
  await runs(helped);
  await has(helper, 1);
  await end(helper, helped);
});

test("someone whose connection fails at first can try the same link again, and is asked again", async () => {
  const { helper, code } = await offer();
  const down = "{ const W = WebSocket; window.__down = true; window.WebSocket = function (...a) { if (!window.__down) return new W(...a); const s = { readyState: 0, close() {} }; setTimeout(() => s.onclose?.({ code: 1006 }), 10); return s; }; }";
  const helped = await open({ path: `/#help=${code}`, before: down });
  await helped.click("Let them watch", CARD);
  await sleep(4000); // its four tries take about seven seconds
  await says(helped, CARD, /This site couldn't be reached/);
  await helped.eval("window.__down = false");
  await helped.click("Try again", CARD);
  await says(helped, CARD, /Go on only if you know this person/);
  assert.equal(await helped.eval(() => document.activeElement?.getAttribute("aria-label")), "Help from someone else");
  await helped.click("Let them watch", CARD);
  await says(helper, HELP, /Pick the first step/);
  await end(helper, helped);
});
