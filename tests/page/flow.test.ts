// The page when a press is doubled, storage is full, a tab closes or links are broken.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { toHash as homeHash } from "../../web/home/back.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}
const NOW = Date.now();
const STATUS = ".meter > [role=status]";
const done = (more = {}) => ({ type: "done", result: result(more) });
const progress = (phase: string, value: number, t: number) => ({ type: "progress", progress: { phase, value, t } });
const engines = (p: Page) => p.eval(() => (window as any).__workers.engine.map((w: any) => w.ended) as boolean[]);
const month = () => { const d = new Date(); return `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-01`; };
/** Refuses to save anything, and still reads what is there. */
const FULL = `Storage.prototype.setItem = function () { throw new DOMException("full", "QuotaExceededError"); };`;

describe("flow", { concurrency: 3 }, () => {
test("a double click on the button starts one test, and a third press later stops it", () => on({}, async (p) => {
  await p.click("Start test");
  await p.tell("engine", done());
  const press = (detail: number) => p.eval((detail) => void document.querySelector(".meter > button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail })), detail);
  await press(1);
  await p.settle();
  await press(2);
  await p.settle();
  assert.deepEqual(await engines(p), [true, false], "still running");
  await press(1);
  await p.until((s) => document.querySelector(s)!.textContent === "Test stopped.", STATUS);
}));

test("holding Enter starts one test and doesn't stop it", () => on({}, async (p) => {
  await p.eval(() => document.querySelector<HTMLElement>(".meter > button")!.focus());
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
  await p.settle();
  for (let i = 0; i < 3; i++) await p.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", autoRepeat: true, ...key });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  await p.settle();
  assert.deepEqual(await engines(p), [false]);
}));

test("a data limit holds even if it couldn't be saved", () => on({
  storage: { "speedtest.history": history([entry(NOW - HOUR)]), "speedtest.data": { from: month(), used: 4.9, before: 0, limit: 0, day: 1 } }, before: FULL,
}, async (p) => {
  await p.fill(".meter select", "5");
  await p.eval(() => window.dispatchEvent(new StorageEvent("storage")));
  await p.click("Start test");
  await p.until(() => document.querySelector("dialog")?.open);
  assert.match(await p.text("dialog"), /4\.9 GB of the 5\.0 GB/);
  assert.deepEqual(await engines(p), []);
}));

test("closing the page during a test counts the data it used", () => on({}, async (p) => {
  await p.click("Start test");
  for (let i = 1; i <= 20; i++) await p.tell("engine", progress("download", 400, i * 100));
  await p.reload();
  assert.ok(Math.abs((await p.saved("speedtest.data")).used - 0.1) < 1e-9, "2 seconds of 400 Mbps");
}));

test("a page that Back brings back shows what was saved meanwhile", () => on({ storage: { "speedtest.history": history([entry(NOW - 2 * HOUR)]) } }, async (p) => {
  await p.eval((h) => { localStorage.setItem("speedtest.history", h); window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); }, history([entry(NOW - HOUR), entry(NOW - 2 * HOUR)]));
  await p.until(() => document.querySelectorAll("a[data-at]").length === 2);
}));

test("a tab that watches elsewhere doesn't make this one read every test again", () => on({
  storage: { "speedtest.history": history([entry(NOW - HOUR)]) },
  before: `window.__reads = []; const get = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { window.__reads.push(k); return get.call(this, k); };`,
}, async (p) => {
  const watch = { start: NOW - HOUR, end: NOW - HOUR + 60_000, pings: 30, usual: 12, paused: 0, drops: [] };
  const reads = await p.eval((w) => {
    localStorage.setItem("speedtest.watches", w);
    (window as any).__reads.length = 0;
    window.dispatchEvent(new StorageEvent("storage", { key: "speedtest.watches" }));
    return (window as any).__reads as string[];
  }, watches([watch]));
  assert.ok(reads.includes("speedtest.watches"));
  assert.ok(!reads.includes("speedtest.history"), reads.join());
  await p.until(() => /Last time: no dropouts/.test(document.querySelector("section[aria-labelledby=monitor] .news")!.textContent!));
}));

test("a test inside the home, opened in a new tab, counts in this one too", () => on({}, async (p) => {
  const lat = (median: number) => ({ median, min: median, max: median + 2, jitter: 1, spikes: 0, count: 40 });
  await p.fill("section[aria-labelledby=results] label:first-child input", "300");
  const hash = homeHash({ at: NOW - HOUR, phone: { download: 40, upload: 30 }, line: { download: 290, upload: 35 }, how: "cable", port: 1000, crowded: false, busy: false, vpn: false, slow: false });
  await p.eval((h) => { localStorage.setItem("speedtest.home-result", h); window.dispatchEvent(new StorageEvent("storage", { key: "speedtest.home-result" })); }, hash);
  await p.click("Start test");
  await p.tell("engine", done({ download: 40, upload: 30, ping: lat(12), downloadPing: lat(14), uploadPing: lat(15) }));
  assert.match(await p.text("section[aria-labelledby=answer]"), /Test inside your home/);
}));

test("a broken link over a result says so, and closing it leaves the result", () => on({}, async (p) => {
  const CARD = "section[aria-label='Broken link']";
  await p.click("Start test");
  await p.tell("engine", done());
  assert.equal(await p.count(CARD), 0);
  await p.eval(() => void (location.hash = "#r=1_abc_94"));
  await p.until((s) => document.querySelector(s), CARD);
  assert.match(await p.text(CARD), /doesn't contain a readable result.*the last test you ran here/s);
  await p.click("Close", CARD);
  assert.equal(await p.count(CARD), 0);
  assert.equal(await p.eval(() => location.hash), "");
  assert.match(await p.text(".results"), /480 Mbps/);
}));

test("a test that is stopped leaves the last result within reach", () => on({ open: null }, async (p) => {
  await p.click("Start test");
  await p.tell("engine", done());
  assert.equal(await p.count(".last"), 0);
  await p.click("Run again");
  await p.click("Stop");
  await p.until(() => document.querySelector(".last"));
  assert.match(await p.text(".last"), /480/);
}));

test("the screen stays on while a test moves data, and may sleep after it", () => on({
  before: "window.__locks = [0, 0]; Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => (window.__locks[0]++, { release: async () => void window.__locks[1]++ }) } });",
}, async (p) => {
  const locks = () => p.eval(() => (window as any).__locks as number[]);
  await p.click("Start test");
  assert.deepEqual(await locks(), [0, 0]);
  await p.tell("engine", progress("download", 400, 100));
  await p.tell("engine", progress("upload", 40, 100));
  assert.deepEqual(await locks(), [1, 0]);
  await p.tell("engine", done());
  assert.deepEqual(await locks(), [1, 1]);
}));
});
