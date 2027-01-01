// The Wi-Fi check, the Wi-Fi walk and the comparison of two devices, when time
// passes, the device sleeps, or the browser won't save or copy.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}
const NOW = Date.now();
const MINUTE = 60_000;
const [WIFI, WALK, DEVICE] = ["wifi", "walk", "device"].map((id) => `section[aria-labelledby=${id}]`) as [string, string, string];
const shown = (p: Page) => p.eval(() => void document.dispatchEvent(new Event("visibilitychange")));
const workers = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
const said = (p: Page, where: string, what: RegExp) => p.until((s, r) => new RegExp(r).test(document.querySelector<HTMLElement>(s)!.innerText), where, what.source);

/** A Wi-Fi check whose first spot was done this long ago. */
const halfway = (ago: number): PageOptions => ({
  storage: { "speedtest.history": history([entry(NOW - ago), entry(NOW - ago - MINUTE)]) },
  session: { "speedtest.wifi-check": { cable: false, room: "Den", near: [NOW - ago - MINUTE, NOW - ago], far: [] } },
});
const roomOff = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.textContent === "I'm in the room, test it")!.disabled, WIFI);

test("a room isn't compared with tests at the router from hours ago", async () => {
  await on(halfway(3 * HOUR), async (p) => {
    await said(p, WIFI, /over an hour old/);
    assert.equal(await roomOff(p), true);
  });
  await on(halfway(10 * MINUTE), async (p) => {
    assert.equal(await roomOff(p), false, "ten minutes are fine");
    await p.skew(HOUR);
    const n = await workers(p);
    await p.click("I'm in the room, test it", WIFI);
    await said(p, WIFI, /over an hour old/);
    assert.equal(await workers(p), n, "no test was started");
    assert.equal(await p.eval(() => (document.activeElement as HTMLInputElement).type), "radio", "the keyboard goes to the first step");
  });
  await on(halfway(10 * MINUTE), async (p) => {
    await p.skew(HOUR);
    await shown(p); // back to a page that was left open
    await said(p, WIFI, /over an hour old/);
  });
});

/** Ten times as fast as real life, with replies that take as long as told. */
const FAST = `{
  const [now, later, often] = [Date.now, setTimeout, setInterval], began = now();
  Date.now = () => began + (now() - began) * 10;
  window.setTimeout = (f, t = 0, ...a) => later(f, t / 10, ...a);
  window.setInterval = (f, t = 0, ...a) => often(f, t / 10, ...a);
  window.__takes = 10;
  window.WebSocket = class {
    static OPEN = 1; readyState = 0;
    constructor() { window.setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 20); }
    send() { window.setTimeout(() => this.readyState === 1 && this.onmessage?.({}), window.__takes); }
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  };
}`;
const START = "I'm beside the router, start";
const takes = (p: Page, ms: number) => p.eval((ms) => void ((window as any).__takes = ms), ms);

test("sleep in the middle of a walk is no gap", () => on({ before: FAST }, async (p) => {
  await takes(p, 600); // so that a check is nearly always under way
  await p.click(START, WALK);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 5, WALK);
  await p.skew(MINUTE); // ten minutes, at this speed
  await sleep(200);
  await said(p, WALK, /Reply after/);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} tbody`), /By the router/);
  assert.doesNotMatch(await p.text(`${WALK} tbody`), /\bmin/);
}));

test("a gap that was under way when the phone was locked still counts", () => on({ before: FAST }, async (p) => {
  const hide = (h: boolean) => p.eval((h) => { Object.defineProperty(document, "hidden", { value: h, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }, h);
  await p.click(START, WALK);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 5, WALK);
  await takes(p, 1e9);
  await said(p, WALK, /No reply for/);
  await hide(true);
  await takes(p, 10);
  await hide(false);
  await said(p, WALK, /Reply after/);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} tbody`), /\d s\s*$/);
}));

test("going on with another tab's walk works while storage is full", () => {
  const waits = Array.from({ length: 50 }, (_, i) => [i * 500, 10]);
  const walk = { visits: [{ room: "By the router", start: NOW - 120_000, waits }, { room: "Den", start: NOW - 90_000, waits: [] }], ways: [] };
  const full = `{ const put = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) {
    if (k === "speedtest.walk" && this.getItem(k) !== null) throw new DOMException("full", "QuotaExceededError");
    put.call(this, k, v);
  }; }`;
  return on({ before: FAST + full, storage: { "speedtest.walk": { owner: "other", on: true, at: NOW - 60_000, began: NOW - 120_000, walk } } }, async (p) => {
    await p.click("Go on here", WALK);
    await sleep(1200); // it saves, and looks for other tabs, every half second here
    assert.match(await p.text(WALK), /Now: Den/);
  });
});

test("two devices: the name is kept without a change event, the link shows if it can't be copied, and an old code goes", () => on({ before: "navigator.clipboard.writeText = async () => { throw new Error('no'); };" }, async (p) => {
  await p.eval((s) => void (document.querySelector<HTMLInputElement>(`${s} input`)!.value = "Old laptop"), DEVICE);
  const n = await workers(p);
  await p.click("Test this device", DEVICE);
  for (let i = 1; i <= 2; i++) {
    await p.until((n) => (window as any).__workers.engine.length === n, n + i);
    await p.skew(1000);
    await p.tell("engine", { type: "done", result: result() });
  }
  await p.until((s) => document.querySelector(`${s} svg[role=img]`), DEVICE);
  await p.click("Copy the link", DEVICE);
  await said(p, DEVICE, /Copy the link below/);
  assert.match(await p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input[readonly]`)!.value, DEVICE), /\/#d=1_.*_Old%20laptop$/);
  await p.skew(2 * HOUR);
  await shown(p);
  await said(p, DEVICE, /over an hour old/);
  assert.equal(await p.count(`${DEVICE} svg[role=img]`), 0);
}));
