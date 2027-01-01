// One big download against many, on the page.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toHash } from "../../web/record.ts";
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
const NOW = Date.now();
const BOX = ".single";
const GO = "Compare with a single download";
const used = (p: Page) => p.saved("speedtest.data").then((d) => d?.used ?? 0);
const workers = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
async function tested(p: Page, more = {}) {
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: result(more) });
}
const steps = async (p: Page, step: number, value: number, seconds: number) => {
  for (let i = 1; i <= seconds * 10; i++) await p.tell("engine", { type: "step", step: { step, value, t: i * 100 } });
};

test("after a test it compares, counts the data and saves nothing", () => on({}, async (p) => {
  assert.equal(await p.count(BOX), 0, "not before a test");
  await tested(p);
  assert.match(await p.text(BOX), /about 20 seconds and up to about 990 MB/);
  const before = [await used(p), JSON.stringify(await p.eval(() => localStorage.getItem("speedtest.history")))];
  await p.eval(() => document.querySelector<HTMLElement>(".single button")!.focus());
  await p.click(GO);
  assert.equal((await p.asked("engine"))[0].single, true);
  await steps(p, 1, 200, 1);
  assert.match(await p.text(`${BOX} [role=status]`), /One download alone, 1 of 3\./);
  assert.equal(await p.eval(() => document.activeElement!.textContent), "Stop comparing");
  assert.equal(await p.text(".meter > button"), "Stop");
  assert.equal(await p.eval(() => [...document.querySelectorAll("section[aria-labelledby=wifi] button")].every((x) => (x as HTMLButtonElement).disabled)), true, "no other test may start");
  await steps(p, 2, 800, 1);
  await p.tell("engine", { type: "compared", found: { first: 210, all: 900, again: 210, crowded: false } });
  assert.match(await p.text(`${BOX} .verdict`), /All together 900 Mbps, one download alone 210\./);
  assert.ok(Math.abs((await used(p)) - (before[0] as number) - 0.125) < 1e-9, "1 s at 200 and 1 s at 800 Mbps");
  assert.equal(JSON.stringify(await p.eval(() => localStorage.getItem("speedtest.history"))), before[1]);
  await p.click("Run again");
  await p.tell("engine", { type: "done", result: result() });
  assert.equal(await p.count(`${BOX} .verdict`), 0, "an old answer doesn't stay with a new result");
}));

test("stopping it counts what it moved, and the page can test again", () => on({}, async (p) => {
  await tested(p);
  for (const button of ["Stop comparing", "Stop"]) {
    const was = await used(p);
    await p.click((await p.count(`${BOX} .verdict`)) ? "Compare again" : GO);
    await steps(p, 1, 400, 1);
    await p.click(button);
    await p.until(() => /Comparison stopped/.test(document.querySelector(".single")!.textContent!));
    assert.ok(Math.abs((await used(p)) - was - 0.05) < 1e-9);
  }
  assert.match(await p.text(".results"), /480/, "the result stays");
  await p.click("Run again");
  assert.match(await p.text(".status"), /Measuring ping/);
}));

test("a refusal, a failure and a shared connection are said in words", () => on({}, async (p) => {
  await tested(p);
  await p.click(GO);
  await p.tell("engine", { type: "error", message: "", refusal: { reason: "hourly", retryAfter: 600 } });
  assert.match(await p.text(BOX), /Your network has run a lot of tests recently/);
  await p.click(GO);
  await p.tell("engine", { type: "error", message: "Download stalled" });
  assert.match(await p.text(BOX), /couldn't finish \(Download stalled\)/);
  await p.click(GO);
  await p.tell("engine", { type: "compared", found: null });
  assert.match(await p.text(BOX), /This can't be compared here/);
}));

test("it asks before it passes the data limit", () => on({ storage: { "speedtest.history": history([entry(NOW - HOUR)]) } }, async (p) => {
  await tested(p);
  await p.eval(() => { const d = JSON.parse(localStorage.getItem("speedtest.data")!); localStorage.setItem("speedtest.data", JSON.stringify({ ...d, used: 4.2, limit: 5 })); });
  const n = await workers(p);
  await p.click(GO);
  await p.until(() => document.querySelector("dialog")?.open);
  assert.match(await p.text("dialog"), /needs up to 990 MB, and you've used 4\.2 GB of the 5\.0 GB/);
  await p.click("Don't test");
  await p.until(() => !document.querySelector("dialog"));
  assert.equal(await workers(p), n);
  await p.click(GO);
  await p.until(() => document.querySelector("dialog")?.open);
  await p.click("Test anyway");
  await p.until((n) => (window as any).__workers.engine.length === n + 1, n);
}));

test("only after a new result of one's own", async () => {
  const old = entry(NOW - HOUR);
  await on({ path: `/${toHash(old)}`, storage: { "speedtest.history": history([old]) } }, async (p) => assert.equal(await p.count(BOX), 0));
  await on({ storage: { "speedtest.history": history([old]) } }, async (p) => {
    assert.equal(await p.count(BOX), 0);
    await tested(p, { shared: true });
    assert.equal(await p.count(BOX), 0, "all downloads share one connection anyway");
  });
  await on({}, async (p) => { // another result on screen ends it, or it would go on unseen
    await tested(p);
    await p.click(GO);
    await steps(p, 1, 400, 1);
    const was = await used(p);
    await p.eval((h) => (location.hash = h), toHash(old));
    await p.until(() => (window as any).__workers.engine.at(-1).ended);
    await p.until((was) => JSON.parse(localStorage.getItem("speedtest.data")!).used > was, was);
    await p.click("Close this result");
    assert.match(await p.text(BOX), /Comparison stopped/);
  });
});

test("it fits a small phone, also in the dark", () => on({ width: 320, dark: true }, async (p) => {
  await tested(p);
  await p.click(GO);
  await p.tell("engine", { type: "compared", found: { first: 210, all: 900, again: 210, crowded: false } });
  assert.ok(await p.eval(() => document.documentElement.scrollWidth <= 320));
  if (process.env.SHOTS) await p.screenshot(`${process.env.SHOTS}/single.png`);
}));

test("no verdict if the page was in the background for a part of it", () => on({}, async (p) => {
  await tested(p);
  const hide = (h: boolean) => p.eval((h) => { Object.defineProperty(document, "hidden", { value: h, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }, h);
  const found = { type: "compared", found: { first: 400, all: 420, again: 400, crowded: false } };
  await p.click(GO);
  await steps(p, 1, 400, 1);
  await hide(true);
  await hide(false);
  await p.tell("engine", found);
  assert.match(await p.text(`${BOX} .verdict`), /in the background, so there's no clear answer yet/);
  await p.click("Compare again");
  await steps(p, 1, 400, 1);
  await p.tell("engine", found);
  assert.match(await p.text(`${BOX} .verdict`), /about as fast as several/, "the next one counts");
}));
