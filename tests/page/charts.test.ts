// Reading the charts by touch and keys, and on narrow phones.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const TREND = 'section[aria-labelledby=history] svg[aria-label^="Download and upload speed"]';
const HOURS = 'section[aria-labelledby=times] svg[aria-label*="each hour"]';
const MONTHS = 'section[aria-labelledby=times] svg[aria-label*="each month"]';
const SPEED = 'svg[aria-label^="Speed over time"]';
/** Noon on the 10th, so that no time zone puts it in another month. */
const noon = (monthsBack: number) => new Date(2026, 5 - monthsBack, 10, 12).getTime();

const tip = (p: Page, chart: string) => p.eval((s) => (document.querySelector(s)!.nextElementSibling as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "", chart);
const focus = (p: Page, chart: string) => p.eval((s) => document.querySelector<SVGElement>(s)!.focus(), chart);
/** What a finger on the middle of the chart makes the browser send. */
const finger = async (p: Page, chart: string, ...types: string[]) => {
  await p.eval((s, types) => {
    const e = document.querySelector(s)!;
    const r = e.getBoundingClientRect();
    for (const type of types) e.dispatchEvent(new PointerEvent(type, { pointerType: "touch", clientX: r.left + r.width / 2, clientY: r.top + 60, bubbles: type !== "pointerleave" }));
  }, chart, types);
  await p.settle();
};

test("arrow keys read the charts of earlier tests, hours and months", async () => {
  const p = await b.page({ storage: { "speedtest.history": history([entry(noon(0), { download: 300 }), entry(noon(1), { download: 200 }), entry(noon(2), { download: 100 })]) } });
  for (const [chart, last, before] of [[TREND, / 300 Download 41\.0 Upload$/, / 200 Download /], [MONTHS, /Down 300, up 41\.0$/, /Down 200, /]] as const) {
    await focus(p, chart);
    assert.equal(await tip(p, chart), "", "nothing is read before a key is pressed");
    await p.key("ArrowLeft");
    assert.match(await tip(p, chart), last, "the newest first");
    await p.key("ArrowLeft");
    assert.match(await tip(p, chart), before);
    await p.key("Home");
    assert.match(await tip(p, chart), / 100/);
    await p.key("Escape");
    assert.equal(await tip(p, chart), "", "Escape");
  }
  await focus(p, HOURS);
  await p.key("ArrowRight");
  assert.match(await tip(p, HOURS), /No tests$/, "midnight");
  for (let i = 0; i < 12; i++) await p.key("ArrowRight");
  assert.match(await tip(p, HOURS), /200 Mbps, 3 tests$/, "noon");
  await p.key("Tab");
  assert.equal(await tip(p, HOURS), "", "left with Tab");
  await p.close();
});

test("a tap leaves its reading open, but scrolling the page over a chart doesn't", async () => {
  const p = await b.page({ width: 375, storage: { "speedtest.history": history([entry(noon(0)), entry(noon(1)), entry(noon(2))]) } });
  for (const chart of [TREND, HOURS, MONTHS]) {
    await finger(p, chart, "pointerdown", "pointerup", "pointerleave");
    assert.notEqual(await tip(p, chart), "", `${chart}: tapped`);
    await finger(p, chart, "pointerdown", "pointercancel", "pointerleave");
    assert.equal(await tip(p, chart), "", `${chart}: scrolled`);
  }
  await p.click("Start test");
  await p.tell("engine", { type: "progress", progress: { phase: "download", t: 4500, value: 50 } });
  await finger(p, SPEED, "pointerdown", "pointerup", "pointerleave");
  assert.notEqual(await tip(p, SPEED), "", "tapped");
  await finger(p, SPEED, "pointerdown", "pointercancel", "pointerleave");
  assert.equal(await tip(p, SPEED), "", "scrolled");
  await p.close();
});

test("the name of the latest month isn't cut off on a small phone", async () => {
  const p = await b.page({ width: 320, storage: { "speedtest.history": history(Array.from({ length: 12 }, (_, i) => entry(noon(i) - HOUR))) } });
  const names = await p.until((s) => {
    const svg = document.querySelector<SVGSVGElement>(s)!;
    const box = svg.getBoundingClientRect();
    if (box.width > 320 || Math.abs(svg.viewBox.baseVal.width - box.width) > 1) return null; // not drawn for this width yet
    return [...svg.querySelectorAll(".month")].map((t) => { const r = t.getBoundingClientRect(); return { left: r.left, right: r.right, end: box.right }; });
  }, MONTHS);
  assert.equal(names.length, 4);
  for (const [i, n] of names.entries()) {
    assert.ok(n.right <= n.end + 0.5, `name ${i} ends ${n.right - n.end} px outside`);
    if (i) assert.ok(n.left >= names[i - 1]!.right - 0.5, `name ${i} covers the one before`);
  }
  await p.close();
});
