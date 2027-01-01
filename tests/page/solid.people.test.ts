// Helping someone, moving and My homes, where things overlap, come late or are pressed twice.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { Msg } from "../../web/help.ts";
import { LIFE, Line, newMe } from "../../web/helpline.ts";
import type { Home } from "../../web/homes.ts";
import { newCode } from "../../web/move.ts";
import { browser, type Page, sleep } from "./browser.ts";
import { entry, history, result } from "./samples.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-people-"));
let b: Awaited<ReturnType<typeof browser>>;
before(async () => {
  process.env.ADMIN_PASSWORD = "page tests only";
  b = await browser("-homes=10", `-data-dir=${dir}`, "-contact=ann@example.com", "-metrics-addr=127.0.0.1:0");
  delete process.env.ADMIN_PASSWORD;
});
after(async () => {
  await b?.close();
  rmSync(dir, { recursive: true, force: true });
});

// --- Helping someone

const CARD = "section[aria-label='Help from someone else']";
const BAR = "[aria-label='Someone is helping']";
const TOOLS = "*/assets/later-*.js";
/** Otherwise it would hand out the tools again after a reload. */
const NO_WORKER = `Object.defineProperty(Navigator.prototype, "serviceWorker", { value: undefined });`;
const says = (p: Page, where: string, what: string) => p.until((s, t) => !!document.querySelector<HTMLElement>(s)?.innerText.includes(t), where, what);
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400; i++, await sleep(20)) if (ok()) return;
  assert.fail(`never: ${what}`);
}
const lines: Line[] = [];
afterEach(() => { for (const l of lines.splice(0)) l.leave(); }); // or a test that failed would never end
/** The helper is a line of this file's own, so that what arrives can be read. */
function helper(code: string) {
  Object.assign(globalThis, { location: { origin: b.base } });
  const s = { heard: [] as Msg[], ends: [] as string[], met: 0, greet: [] as Msg[], line: null as unknown as Line };
  s.line = new Line({
    role: "helper", code, me: newMe(), peer: null, until: Date.now() + LIFE, onpeer() {},
    onlink: (l) => { if (l === "connected") s.met++; }, onend: (e) => s.ends.push(e), greet: () => s.greet, hear: (m) => s.heard.push(m),
  });
  lines.push(s.line);
  void s.line.start();
  return s;
}
const live = { type: "progress", progress: { phase: "download", value: 87.6, t: 500 } };

for (const [when, during] of [["during it", true], ["after it", false]] as const) {
  test(`a test started after a reload, whose tools came only ${when}, still reaches the helper`, async () => {
    const code = newCode();
    const h = helper(code);
    const p = await b.page({ path: `/#help=${code}`, hold: TOOLS, early: true, before: NO_WORKER });
    await p.held("pass");
    await says(p, CARD, "Someone wants to help");
    await p.click("Let them watch", CARD);
    await until(() => h.met === 1, "they meet");
    await p.held("wait");
    await p.send("Network.setCacheDisabled", { cacheDisabled: true }); // or the tools would be there at once
    await p.reload();
    assert.equal(await p.count(CARD), 0, "the card isn't back yet");
    await p.click("Start test", "main");
    if (during) {
      await p.held("pass");
      await says(p, BAR, "They can see your tests");
      await until(() => h.met === 2, "they meet again");
      await p.tell("engine", live);
      await until(() => h.heard.some((m) => m.t === "live"), "the helper sees it run");
      await p.tell("engine", { type: "done", result: result({ download: 321 }) });
    } else {
      await sleep(5200); // as long as a test waits for the tools
      await p.tell("engine", { type: "done", result: result({ download: 321 }) });
      await p.held("pass");
      await says(p, BAR, "They can see your tests");
    }
    await until(() => h.heard.some((m) => m.t === "result"), "the result arrives");
    assert.equal(await p.eval(() => JSON.parse(sessionStorage.getItem("speedtest.help.helped")!).tests.length), 1, "and would again");
    h.line.stop();
    await says(p, CARD, "The other person stopped");
    await p.close();
  });
}

test("a double click or a held Enter on the helped person's button starts the test and doesn't stop it", async () => {
  const code = newCode();
  const h = helper(code);
  h.greet = [{ t: "step", n: 1, step: "test" }];
  const p = await b.page({ path: `/#help=${code}` });
  await p.click("Let them watch", CARD);
  await says(p, CARD, "Please run a test");
  const button = `${CARD} .main`;
  const ready = () => p.until((s) => document.querySelector<HTMLElement>(s)!.ariaDisabled !== "true", button);
  const running = async (how: string) => {
    await sleep(200);
    assert.equal(await p.text(button), "Stop the test", how);
    assert.equal(await p.eval(() => (window as any).__workers.engine.at(-1).ended), false, how);
  };
  await ready();
  for (const clickCount of [1, 2]) {
    // Looked up each time: the card grows as the test starts, which may or may not move the button away.
    const { x, y } = await p.eval((s) => {
      const e = document.querySelector(s)!;
      e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    }, button);
    for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
    await sleep(120);
  }
  await running("after a double click");
  await p.click("Stop the test", CARD); // a click of its own still stops it
  await says(p, CARD, "Try again");
  await p.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), button);
  const enter = { key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 };
  for (let i = 0; i < 4; i++) {
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter, autoRepeat: i > 0 });
    await sleep(60);
  }
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  await running("after holding Enter");
  await p.tell("engine", { type: "done", result: result() });
  await until(() => h.heard.some((m) => m.t === "did"), "the step is done");
  h.line.stop();
  await says(p, CARD, "The other person stopped");
  await p.close();
});

test("Stop says goodbye once, which the site's answer confirms", async () => {
  const code = newCode();
  const h = helper(code);
  const p = await b.page({ path: `/#help=${code}`, before: "window.__sockets = 0; { const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); window.__sockets++; } }; }" });
  await p.click("Let them watch", CARD);
  await until(() => h.met === 1, "they meet");
  await p.click("Stop", BAR);
  await until(() => h.ends.length > 0, "the helper hears of it");
  assert.deepEqual(h.ends, ["left"]);
  await sleep(1500);
  assert.equal(await p.eval("__sockets"), 1);
  await p.close();
});

// --- Moving

test("a code that waits lets go of its connection while another tab runs a test", async () => {
  const MOVE = "section[aria-labelledby=move]";
  const p = await b.page({
    open: ["move"], storage: { "speedtest.history": history([entry(Date.now() - 3_600_000)]) },
    before: `{ const net = window.fetch; window.__held = 0; window.fetch = (url, o) => {
      if (!/\\/api\\/move\\//.test(url)) return net(url, o);
      window.__held++;
      return new Promise((ok, no) => o.signal.addEventListener("abort", () => { window.__held--; no(o.signal.reason); }));
    }; }`,
  });
  await p.click("Send from this device", MOVE);
  await p.until("__held === 1");
  // Another tab, as tabs.ts tells of it.
  const other = (on: boolean) => p.eval((on) => { (window as any).__tab ??= new BroadcastChannel("speedtest.testing"); (window as any).__tab.postMessage({ from: 5, on }); }, on);
  await other(true);
  await p.until("__held === 0");
  await says(p, MOVE, "Paused while a speed test runs.");
  await sleep(200);
  assert.equal(await p.eval("__held"), 0);
  await other(false);
  await p.until("__held === 1");
  assert.doesNotMatch(await p.text(MOVE), /Paused/);
  // A code made while that tab tests already.
  await p.click("Cancel", MOVE);
  await p.eval(() => { (window as any).__tab.onmessage = ({ data }: MessageEvent) => { if (data.ask) (window as any).__tab.postMessage({ from: 5, on: true }); }; });
  await p.click("Send from this device", MOVE);
  await says(p, MOVE, "Paused while a speed test runs.");
  await p.until("__held === 0");
  await p.click("Cancel", MOVE);
  await p.close();
});

// --- My homes

const HOMES = ".tool:has(#homes)";
const [A, C] = ["00041061050R3GG28A1C60T3GF", "00000000000000000000000001"];
/** The site's answers about homes are made up here: each waits until the test gives one. */
const ANSWERS = `{ const net = window.fetch; window.__asked = []; window.fetch = (url, o) => {
  if (!/^\\/api\\/home/.test(url)) return net(url, o);
  return new Promise((ok, no) => window.__asked.push({
    url, body: o.body, home: () => ok(Response.json({ heard: Date.now(), silent: false, state: null, name: null, results: null, away: null, push: "" })), fail: () => no(new TypeError("no network")),
  }));
}; }`;
const asked = (p: Page, n: number) => p.until((n) => (window as any).__asked.length >= n, n);
const answer = async (p: Page, nth: number, how: "home" | "fail") => { await p.eval((i, how) => (window as any).__asked[i][how](), nth, how); await p.settle(); };
/** Answers all that is asked from now on. */
const always = (p: Page, how: "home" | "fail") => p.eval((how) => {
  for (const a of (window as any).__asked) a[how]();
  (window as any).__asked.push = (a: any) => (a[how](), 1);
}, how);
const watching = (...homes: Partial<Home>[]) => ({ "speedtest.homes": homes.map((h) => ({ seen: {}, ...h })) });
const fields = (p: Page) => p.eval(() => document.activeElement?.closest("label")?.textContent?.trim() ?? document.activeElement?.tagName);

test("an older look that ends late doesn't replace a newer answer", async () => {
  const p = await b.page({ open: ["homes"], storage: watching({ key: A, name: "Cabin" }), before: ANSWERS });
  await asked(p, 1);
  const again = async (n: number) => {
    await p.skew(12_000);
    await p.eval(() => void document.dispatchEvent(new Event("visibilitychange")));
    await asked(p, n);
  };
  await again(2);
  await answer(p, 1, "home");
  await says(p, HOMES, "In touch, but nothing sent yet");
  await answer(p, 0, "fail");
  await sleep(100);
  assert.match(await p.text(HOMES), /In touch, but nothing sent yet/);
  // One that began later and failed does count.
  await again(3);
  await answer(p, 2, "fail");
  await says(p, HOMES, "This site can't be reached");
  // An older success is still news while the newer look goes on.
  await again(4);
  await again(5);
  await answer(p, 3, "home");
  await says(p, HOMES, "In touch, but nothing sent yet");
  await answer(p, 4, "fail");
  await says(p, HOMES, "This site can't be reached");
  await p.close();
});

test("Add a home puts the keyboard in its own field, and no open question moves to the new home", async () => {
  const p = await b.page({ open: ["homes"], storage: watching({ key: A, name: "Cabin" }), before: ANSWERS });
  await always(p, "home");
  const LINK = /^The home's link or code/;
  await p.click("Details of Cabin", HOMES);
  await p.click("Rename", HOMES);
  await p.click("Add a home", HOMES);
  assert.match(await fields(p), LINK);
  assert.equal(await p.count(".panel"), 0);
  await p.click("Rename", HOMES); // it can be opened again meanwhile
  await p.fill(`${HOMES} form.new input`, "nonsense");
  await p.click("Find the home", HOMES);
  await says(p, HOMES, "That isn't a whole link or code");
  await p.settle();
  assert.match(await fields(p), LINK);
  await p.click("Delete this home for everyone", HOMES);
  await p.fill(`${HOMES} form.new input`, C);
  await p.click("Find the home", HOMES);
  await says(p, HOMES, "to this browser?");
  await p.click("Delete this home for everyone", HOMES);
  await p.click("Add this home", HOMES);
  await says(p, HOMES, "Home added.");
  assert.equal(await p.count(".panel"), 0);
  assert.deepEqual((await p.saved<Home[]>("speedtest.homes")).map((h) => [h.key, h.name]), [[A, "Cabin"], [C, undefined]]);
  await p.close();
});

test("a home whose messages can't be stopped isn't removed, unless it is the last with messages", async () => {
  const push = "https://fcm.googleapis.com/fcm/send/made-up";
  const before = `${ANSWERS} window.__ended = 0; PushManager.prototype.getSubscription = async () => ({ endpoint: "${push}", unsubscribe: async () => (window.__ended++, true) });`;
  const p = await b.page({ open: ["homes"], storage: watching({ key: A, name: "Cabin", push }, { key: C, name: "Boat", push }), before });
  await p.eval(() => navigator.serviceWorker.ready.then(() => 1));
  await always(p, "fail");
  const remove = async () => {
    await p.click("Remove from this browser", HOMES);
    await p.click("Remove", ".panel");
  };
  await p.click("Details of Cabin", HOMES);
  await remove();
  await says(p, HOMES, "This site can't be reached, so nothing is known now. The home was not removed, as messages about it would still come. Try again in a while.");
  assert.equal((await p.saved<Home[]>("speedtest.homes")).length, 2);
  assert.equal(await p.eval("__ended"), 0, "the other home's messages go on");
  assert.equal(await p.eval(() => document.querySelector(".panel button")!.ariaDisabled), "false", "it can be tried again");
  // Once the site answers, it goes.
  await always(p, "home");
  await p.click("Remove", ".panel");
  await says(p, HOMES, "Cabin was removed from this browser.");
  // Nothing can come any more without the browser's address, so the last one needs no answer.
  await always(p, "fail");
  await p.click("Details of Boat", HOMES);
  await remove();
  await says(p, HOMES, "Boat was removed from this browser.");
  assert.equal(await p.eval("__ended"), 1);
  assert.equal(await p.saved("speedtest.homes"), null);
  await p.close();
});
