// For people who use a keyboard, a screen reader or a magnified page: the focus is never
// lost, what is read out has its place on the page beforehand, and charts can be zoomed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}
const METER = "section[aria-label=Test]";
const ANSWER = "section[aria-labelledby=answer]";
const GUIDE = ".tool:has(#guide)";
const MONITOR = "section[aria-labelledby=monitor]";
const REPEAT = "section[aria-labelledby=repeat]";
const WALK = "section[aria-labelledby=walk]";
const focus = (p: Page, name: string, inside: string) =>
  p.eval((n, s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((x) => x.textContent!.trim() === n)!.focus(), name, inside);
const focused = (p: Page) => p.eval(() => (document.activeElement === document.body ? "nothing" : document.activeElement!.textContent!.trim()));
const onMain = (p: Page) => p.eval((s) => document.activeElement === document.querySelector(`${s} > button`), METER);
const tests = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
/** Months apart, so that every chart is there. */
const noon = (monthsBack: number) => new Date(2026, 5 - monthsBack, 10, 12).getTime();
/** Slow, but others were testing, so the answer is to run it again. */
const slowed = result({ download: 5, crowded: true });
const stamp = (d = new Date()) => `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-01`;
const three = history([entry(noon(0)), entry(noon(1)), entry(noon(2))]);

test("two fingers can zoom in on each chart, and its reading has a place before it is read", () => on({ storage: { "speedtest.history": three } }, async (p) => {
  await p.click("Start test");
  for (const t of [100, 5000, 9900]) await p.tell("engine", { type: "progress", progress: { phase: "download", t, value: 50 } });
  for (const chart of ['svg[aria-label^="Speed over time"]', 'svg[aria-label^="Download and upload speed"]', 'svg[aria-label*="each hour"]', 'svg[aria-label*="each month"]']) {
    const touch = await p.eval((s) => getComputedStyle(document.querySelector(s)!).touchAction, chart);
    assert.deepEqual(touch.split(" ").sort(), ["pan-y", "pinch-zoom"], chart);
    await p.eval((s) => {
      (window as any).__place = document.querySelector(s)!.parentElement!.querySelector("[role=status]");
      document.querySelector<SVGElement>(s)!.focus();
    }, chart);
    const says = () => p.eval(() => { const e = (window as any).__place as HTMLElement | null; return e && e.isConnected ? e.innerText.trim() : "no place"; });
    assert.equal(await says(), "", chart);
    await p.key("Home");
    await p.key("End");
    assert.match(await says(), /\d/, chart);
    await p.key("Escape");
    assert.equal(await says(), "", chart);
  }
}));

test("Run again in the answer leaves the keyboard on the button that stops the test", () => on({ open: null }, async (p) => {
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: slowed });
  await focus(p, "Run again", ANSWER);
  await p.key("Enter");
  await p.until((s) => document.querySelector(`${s} > button`)!.textContent === "Stop", METER);
  assert.equal(await p.count(ANSWER), 0, "the button just pressed is gone");
  assert.ok(await onMain(p), await focused(p));
  await p.key("Enter");
  await p.until((s) => document.querySelector(`${s} > button`)!.textContent !== "Stop", METER);
  assert.equal(await tests(p), 2);
}));

test("Run a test in the guide does so too", () => on({}, async (p) => {
  await p.fill(`${GUIDE} input[value=slow]`, true);
  await focus(p, "Run a test", GUIDE);
  await p.key("Enter");
  await p.until((s) => document.querySelector(`${s} > button`)!.textContent === "Stop", METER);
  assert.ok(await onMain(p), await focused(p));
}));

test("Run again past the data limit asks, and after no the keyboard is on the main button", () => on({ open: null, storage: { "speedtest.data": { from: stamp(), used: 0.95, before: 0, limit: 1, day: 1 } } }, async (p) => {
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: slowed });
  await focus(p, "Run again", ANSWER);
  await p.key("Enter");
  await p.until(() => document.querySelector("dialog")?.open);
  await p.key("Escape");
  await p.until(() => !document.querySelector("dialog"));
  assert.ok(await onMain(p), await focused(p));
  assert.equal(await tests(p), 1);
}));

test("It just froze keeps the focus while it can't be used, and then does nothing", () => on({}, async (p) => {
  const T = Date.now() - 60_000;
  const watch = (more = {}) => ({ watch: { start: T, end: T + 30_000, pings: 15, usual: 12, paused: 0, drops: [] }, ...more });
  const presses = async () => (await p.asked("monitor")).filter((m) => m === "froze").length;
  await p.click("Start watching", MONITOR);
  await p.tell("monitor", watch());
  await focus(p, "It just froze", MONITOR);
  await p.key("Enter");
  assert.equal(await presses(), 1);
  await p.tell("monitor", watch({ restarting: true }));
  assert.equal(await p.eval(() => document.activeElement!.ariaDisabled), "true");
  for (const [key, code] of [["Enter", "Enter"], [" ", "Space"]] as const) await p.key(key, code);
  await p.eval(() => (document.activeElement as HTMLElement).click());
  assert.equal(await presses(), 1, "pressed while it was faded");
  assert.equal(await focused(p), "It just froze");
  await p.tell("monitor", watch());
  await p.key("Enter");
  assert.equal(await presses(), 2, "it works again");
}));

test("the alert of a slow repeated test appears in a place that was there", () => on({ storage: { "speedtest.history": history([entry(Date.now() - HOUR)]) } }, async (p) => {
  await p.fill(`${REPEAT} input[type=checkbox]`, true);
  await p.eval((s) => void ((window as any).__places = [...document.querySelectorAll(`${s} [role=status]`)]), REPEAT);
  await p.click("Start repeating", REPEAT);
  await p.until(() => document.querySelector(".running"));
  await p.tell("engine", { type: "done", result: result({ download: 5 }) });
  await p.until((s) => document.querySelector(`${s} .slow`), REPEAT);
  assert.ok(await p.eval(() => ((window as any).__places as HTMLElement[]).some((e) => e.isConnected && /^Below your limit:.*5/.test(e.innerText))));
  await p.click("Stop repeating", REPEAT);
}));

test("the Wi-Fi walk tells where you are in a place that was there", () => on({}, async (p) => {
  await p.eval((s) => void ((window as any).__places = [...document.querySelectorAll(`${s} [role=status]`)]), WALK);
  await focus(p, "I'm beside the router, start", WALK);
  await p.key("Enter");
  await p.until(() => ((window as any).__places as HTMLElement[]).some((e) => e.isConnected && e.innerText.startsWith("Now: ")));
  assert.equal(await focused(p), "Finish");
  await p.click("Finish", WALK);
}));
