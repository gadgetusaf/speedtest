// The finder's row: name lookups in words, and places told apart without color.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Found, Hour, Names, Outage } from "../../web/finder.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { found, HOUR } from "./samples.ts";

process.env.TZ = "UTC";
let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const ROW = "section[aria-labelledby=finder]";
const MADE = Date.UTC(2025, 5, 10, 12);
const slow: Names = { services: [[36, 0, 48, 130], [12, 0, 11, 20], [12, 0, 14, 22], [12, 0, 19, 40]] };
const FINE = [1800, 0, 0];
const hour = (n: number, more: Partial<Hour> = {}): Hour =>
  ({ at: MADE - (30 - n) * HOUR, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, providerPing: 8, steps: [FINE, FINE, [1800, 1, 0]], ...more });
const out = (n: number, fault: Outage["fault"], more: Partial<Outage> = {}): Outage => ({ start: MADE - (30 - n) * HOUR, end: MADE - (30 - n) * HOUR + 5000, fault, ...more });
const results = (more: Partial<Hour> = {}): Found => ({
  id: "HOME", made: MADE,
  outages: [out(3, "home"), out(9, "line"), out(15, "dns", { elsewhere: "yes" }), out(21, "dns", { elsewhere: "no" })],
  hours: Array.from({ length: 30 }, (_, i) => hour(i, { ...more, ...(i === 5 && { steps: [[1800, 90, 0], [1800, 90, 0], [1800, 90, 0]] }), ...(i === 12 && { steps: [FINE, FINE, [1800, 90, 0]] }) })),
});
async function open(f: Found, more: PageOptions = {}): Promise<Page> {
  return b.page({ open: ["finder"], storage: { "speedtest.finder": found(f) }, ...more });
}
const lines = (p: Page) => p.eval((r) => [...document.querySelectorAll(`${r} p.line`)].map((e) => e.textContent!), ROW);
/** Each mark: its side, and its top and bottom from the top of its lane. */
const marks = (p: Page) => p.eval((r) => [...document.querySelectorAll(`${r} svg[role=img] rect:has(title)`)].map((e) => {
  const y = e.getBoundingClientRect().y - e.closest("svg")!.getBoundingClientRect().y;
  return { side: e.getAttribute("class")!.split(" ")[0]!, top: Math.round(y % 26), bottom: Math.round((y % 26) + e.getBoundingClientRect().height), fill: getComputedStyle(e).fill };
}), ROW);

test("name lookup speed, what would have helped, and what a change costs", async () => {
  const p = await open(results({ names: slow }));
  assert.deepEqual((await lines(p)).slice(-3), [
    "Looking up website names usually takes 48 ms at your usual service and 11 ms at Cloudflare. One in ten takes longer than 130 ms at your usual service and 20 ms at Cloudflare. A faster one can make pages start sooner. You can change it in the router's settings.",
    "When name lookups failed, a public service still answered in 1 of 2 cases. Changing the name service in the router's settings would have helped then.",
    "Changing the name service isn't free: ad blockers, parental controls and company networks often work through the usual one.",
  ]);
  await p.close();
});

test("an older finder's results say nothing about name lookups", async () => {
  const f = results();
  const p = await open({ ...f, outages: f.outages.map(({ elsewhere: _, ...o }) => o) });
  assert.doesNotMatch((await lines(p)).join(" "), /name/i);
  await p.close();
});

test("each place has its own position in a lane: upper, lower, or thin in the middle", async () => {
  const p = await open(results());
  const all = await marks(p);
  assert.deepEqual([...new Set(all.map((m) => m.side))].sort(), ["home", "other", "provider"]);
  assert.equal(all.length, 6);
  for (const m of all) {
    const want = m.side === "home" ? [2, 12] : m.side === "provider" ? [14, 24] : [10, 16];
    assert.deepEqual([m.top, m.bottom], want, m.side);
  }
  // The key and the tables show the same shapes.
  const keys = await p.eval((r) => [...document.querySelectorAll(`${r} .key`)].map((k) => [k.textContent!.trim(), k.querySelector("rect")!.getAttribute("y")]), ROW);
  assert.deepEqual(keys, [["At home (upper half)", "2"], ["Line or provider (lower half)", "14"], ["Other (thin, in the middle)", "10"]]);
  assert.equal(await p.count(`${ROW} tbody svg.mark`), 6);
  await p.close();
});

test("high contrast uses the system's colors, and paper gets marks as dark as the text", async () => {
  const p = await open(results());
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
  const system = await p.eval(() => {
    const e = document.body.appendChild(document.createElement("i"));
    e.style.cssText = "color: CanvasText; forced-color-adjust: none";
    return getComputedStyle(e).color;
  });
  assert.deepEqual([...new Set((await marks(p)).map((m) => m.fill))], [system]);
  await p.send("Emulation.setEmulatedMedia", { media: "print", features: [{ name: "prefers-color-scheme", value: "light" }] });
  const ink = await p.eval(() => getComputedStyle(document.body).color);
  assert.deepEqual([...new Set((await marks(p)).map((m) => m.fill))], [ink]);
  await p.close();
});
