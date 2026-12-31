// The drop monitor and repeated tests beside other tabs, after sleep, and when the page goes away.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Watch } from "../../web/drops.ts";
import { browser, type Page } from "./browser.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 0, 15, 12);
const ROW = "section[aria-labelledby=monitor]";
const STATUS = `${ROW} [role=status]`;
const watch = (more: Partial<Watch> = {}): Watch => ({ start: T, end: T + 60_000, pings: 30, usual: 12, paused: 0, drops: [], ...more });
const says = (p: Page, text: string) => p.until((s, t) => document.querySelector(s)!.textContent === t, STATUS, text);
const last = async (p: Page) => (await p.asked("monitor")).at(-1);
/** What another tab says about its speed test. */
const tab = (p: Page, on: unknown) => p.eval((on) => {
  const c = new BroadcastChannel("speedtest.testing");
  c.postMessage(on);
  c.close();
}, on);

test("a speed test in another tab pauses the monitor until it ends", async () => {
  const p = await b.page();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch() });
  await tab(p, { from: 7, on: true });
  await says(p, "Paused during a speed test in another tab.");
  assert.equal(await last(p), "pause");
  for (const odd of [null, "x", { from: 7 }, { on: "no" }]) await tab(p, odd);
  assert.equal(await last(p), "pause");
  await tab(p, { from: 7, on: false });
  await says(p, "Watching.");
  assert.equal(await last(p), "resume");
  await p.close();
});

test("a speed test tells other tabs when it begins and ends", async () => {
  const p = await b.page();
  await p.eval(() => {
    (window as any).__heard = [];
    new BroadcastChannel("speedtest.testing").onmessage = (e) => (window as any).__heard.push(e.data.on);
  });
  await p.click("Start test", "section[aria-label=Test]");
  await p.until(() => (window as any).__heard.join() === "true");
  await p.click("Stop", "section[aria-label=Test]");
  await p.until(() => (window as any).__heard.join() === "true,false");
  await p.close();
});

test("closing the page during a dropout keeps the dropout", async () => {
  const p = await b.page();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch({ since: T + 20_000 }) });
  await p.reload();
  const [w] = await p.saved<Watch[]>("speedtest.watches");
  assert.deepEqual(w!.drops, [{ kind: "dropout", start: T + 20_000, end: T + 60_000 }]);
  await p.close();
});

test("without an answer since waking, or ever, it doesn't say that it's watching", async () => {
  const p = await b.page();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch({ pings: 0, usual: 0, since: T + 40_000 }) });
  assert.equal(await p.text(STATUS), "No answer yet. Something may be blocking WebSockets.");
  assert.equal(await p.saved("speedtest.watches"), null);
  await p.tell("monitor", { watch: watch() });
  assert.equal(await p.text(STATUS), "Watching.");
  await p.tell("monitor", { watch: watch(), waking: true });
  assert.equal(await p.text(STATUS), "Reconnecting after sleep.");
  await p.tell("monitor", { watch: watch() });
  assert.equal(await p.text(STATUS), "Watching.");
  await p.close();
});

test("a monitor that can't be loaded suggests a reload", async () => {
  const p = await b.page();
  await p.click("Start watching", ROW);
  await p.eval(() => (window as any).__workers.monitor.at(-1).onerror(new Event("error")));
  await p.settle();
  assert.match(await p.text(STATUS), /^The monitor couldn't start\..* reload the page/);
  await p.close();
});

test("a repeated test waits for the network, but not longer than a minute", async () => {
  const p = await b.page({ before: `
    window.__on = false; window.__beats = new Map();
    Object.defineProperty(navigator, "onLine", { get: () => window.__on });
    const [set, clear] = [window.setInterval, window.clearInterval];
    let id = 1e9;
    window.setInterval = (f, ms, ...a) => { if (ms !== 1000) return set(f, ms, ...a); __beats.set(++id, f); return id; };
    window.clearInterval = (i) => { if (!__beats.delete(i)) clear(i); };` });
  const beat = async (ms: number) => {
    await p.skew(ms);
    await p.eval(() => { for (const f of [...(window as any).__beats.values()]) f(); });
    await p.settle();
  };
  const started = () => p.eval<number>("__workers.engine.length");
  await p.click("Start repeating", "section[aria-labelledby=repeat]");
  await beat(0);
  await beat(5000);
  assert.equal(await started(), 0, "no network yet");
  await p.eval("window.__on = true");
  await beat(1000);
  assert.equal(await started(), 1, "it is back");
  await p.tell("engine", { type: "error", message: "it broke" });
  await p.eval("window.__on = false");
  await beat(31 * 60_000);
  assert.equal(await started(), 1);
  await beat(61_000);
  assert.equal(await started(), 2, "a real outage counts");
  await p.close();
});
