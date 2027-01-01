// "Does the speed last?": one direction for a minute, if the owner allows it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ALL, browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser("-long-test"); });
after(() => b?.close());
const NOW = Date.now();
const BOX = "section[aria-labelledby=lasts]";
const GO = "Test for 60 seconds";
const OPEN = [...ALL, "lasts"];
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page({ open: OPEN, ...o });
  await use(p);
  await p.close();
}
const used = (p: Page) => p.saved("speedtest.data").then((d) => d?.used ?? 0);
/** Ten readings a second, all at once. */
const readings = (p: Page, way: string, speeds: number[]) => p.eval((way, speeds) => {
  const w = (window as any).__workers.engine.at(-1);
  speeds.forEach((value, s) => { for (let i = 1; i <= 10; i++) w.tell({ type: "progress", progress: { phase: way, value, t: s * 1000 + i * 100 } }); });
}, way, speeds);
const minute = (from: number, to: number) => Array.from({ length: 60 }, (_, s) => (s < 25 ? from : to));
const end = (p: Page, found = {}) => p.tell("engine", { type: "lasted", found: { crowded: false, shared: false, ...found } });

test("it isn't there unless the owner turned it on", async () => {
  const off = await b.also();
  const p = await off.page({ open: OPEN });
  assert.equal(await p.count("#wifi"), 1);
  assert.equal(await p.count(BOX), 0);
  await p.close();
});

test("a download that falls: the chart, the words and the data, and nothing in the history", () => on({ storage: { "speedtest.history": history([entry(NOW - HOUR, { download: 800, upload: 40 })]) } }, async (p) => {
  assert.match(await p.text(BOX), /last download speed, it takes about 6\.0 GB/);
  const old = await p.eval(() => localStorage.getItem("speedtest.history"));
  await p.eval(() => [...document.querySelectorAll<HTMLElement>("section[aria-labelledby=lasts] button")].at(0)!.focus());
  await p.click(GO, BOX);
  const asked = (await p.asked("engine"))[0];
  assert.deepEqual([asked.long, asked.warmup + asked.duration, asked.early], ["download", 60, false]);
  assert.equal(await p.text(".meter > button"), "Stop");
  assert.equal(await p.eval(() => [...document.querySelectorAll("section[aria-labelledby=wifi] button, section[aria-labelledby=device] button")].every((x) => (x as HTMLButtonElement).disabled)), true, "no other test may start");
  await readings(p, "download", minute(800, 400));
  await p.settle();
  assert.equal(await p.count(`${BOX} .plot path.line`), 1);
  await end(p);
  await p.until((s) => /fell from 800 to 400 Mbps/.test(document.querySelector(`${s} .verdict`)?.textContent ?? ""), BOX);
  assert.doesNotMatch(await p.text(BOX), /throttl|provider/i);
  assert.equal(await p.eval(() => document.activeElement!.textContent), "Test again", "the button keeps the focus");
  assert.match(await p.text(`${BOX} .legend`), /^\s*Download\s*$/);
  assert.ok(Math.abs((await used(p)) - (25 * 800 + 35 * 400) / 8000) < 1e-6);
  assert.equal(await p.eval(() => localStorage.getItem("speedtest.history")), old);
}));

test("upload, without a result to go by", () => on({}, async (p) => {
  assert.match(await p.text(BOX), /75 MB at 10 Mbps.*7\.5 GB at 1,000 Mbps/);
  await p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input[value=upload]`)!.click(), BOX);
  await p.click(GO, BOX);
  assert.equal((await p.asked("engine"))[0].long, "upload");
  await readings(p, "upload", minute(40, 40));
  await end(p);
  await p.until((s) => /upload was about the same/.test(document.querySelector(s)!.textContent!), BOX);
  await p.click("Test again", BOX);
  await readings(p, "upload", minute(40, 10));
  await end(p, { crowded: true });
  await p.until((s) => /can't be told.*Other people were testing/.test(document.querySelector(s)!.textContent!), BOX);
}));

test("Stop works at once from both buttons, and counts what moved", () => on({}, async (p) => {
  for (const inside of [BOX, ".meter"]) {
    const was = await used(p);
    await p.click((await p.count(`${BOX} .plot`)) || /Test stopped/.test(await p.text(BOX)) ? "Test again" : GO, BOX);
    await readings(p, "download", [400]);
    await p.click("Stop", inside);
    await p.until((s) => /Test stopped/.test(document.querySelector(s)!.textContent!), BOX);
    assert.equal(await p.eval(() => (window as any).__workers.engine.at(-1).ended), true);
    assert.ok(Math.abs((await used(p)) - was - 0.05) < 1e-9);
  }
  await p.click("Start test").catch(() => p.click("Run again"));
  assert.match(await p.text(".status"), /Measuring ping/);
  assert.equal(await p.eval((s) => [...document.querySelectorAll<HTMLButtonElement>(`${s} button`)][0]!.disabled, BOX), true, "not beside another test");
}));

test("it asks before it passes the data limit, and says why it was refused or cut off", () => on({}, async (p) => {
  await p.eval(() => { const d = new Date(); localStorage.setItem("speedtest.data", JSON.stringify({ from: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`, used: 1, before: 0, limit: 5, day: 1 })); });
  await p.click(GO, BOX);
  await p.until(() => document.querySelector("dialog")?.open);
  assert.match(await p.text("dialog"), /up to 7\.5 GB/);
  await p.click("Don't test");
  await p.until(() => !document.querySelector("dialog"));
  assert.equal(await p.eval(() => (window as any).__workers.engine.length), 0);
  const go = async (button: string) => {
    await p.click(button, BOX);
    await p.until(() => document.querySelector("dialog")?.open);
    await p.click("Test anyway");
  };
  await go(GO);
  await p.tell("engine", { type: "error", message: "", refusal: { reason: "client_daily", retryAfter: 3600 } });
  await p.until((s) => /used its share of this site's data/.test(document.querySelector(s)!.textContent!), BOX);
  const n = await p.eval(() => (window as any).__workers.engine.length);
  await go("Test again");
  await p.until((n) => (window as any).__workers.engine.length > n, n);
  await readings(p, "download", Array(36).fill(10));
  await p.tell("engine", { type: "error", message: "Download failed: HTTP 404", failure: "site" });
  await p.until((s) => /ended the test early/.test(document.querySelector(s)!.textContent!), BOX);
}));

test("it fits a small phone, also in the dark", () => on({ width: 320, dark: true }, async (p) => {
  await p.click(GO, BOX);
  await readings(p, "download", minute(800, 400));
  await end(p);
  await p.until((s) => !!document.querySelector(`${s} .verdict`), BOX);
  assert.ok(await p.eval(() => document.documentElement.scrollWidth <= 320));
  if (process.env.SHOTS) await p.screenshot(`${process.env.SHOTS}/long.png`);
}));
