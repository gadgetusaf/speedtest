// Faults in the charts, report and card that no other test noticed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { drawCard } from "../../web/card.ts";
import type { Watch } from "../../web/drops.ts";
import { speed } from "../../web/format.ts";
import { slowTimes } from "../../web/hours.ts";
import type { Entry } from "../../web/record.ts";
import { watchedWithin } from "../../web/report.ts";
import { site } from "../../web/site.ts";
import { trend } from "../../web/trends.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const ping = { median: 20, min: 20, max: 20, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download: number): Entry => ({ at, result: { ping, download, upload: 10, downloadPing: ping, uploadPing: ping } });
const watch = (start: number, end: number, drops: [number, number][] = []): Watch =>
  ({ start, end, pings: 100, usual: 20, paused: 0, drops: drops.map(([start, end]) => ({ kind: "dropout", start, end })) });

test("monitor sessions count if any of them was in the period, up to now", () => {
  const from = NOW - 7 * DAY;
  const inside = [watch(from - DAY, from + 1), watch(from + 1, from + 2), watch(NOW, NOW + DAY)];
  const outside = [watch(from - DAY, from), watch(NOW + 1, NOW + 2)];
  assert.deepEqual(watchedWithin([...inside, ...outside], 7, NOW), inside);
  assert.deepEqual(watchedWithin([...inside, ...outside], 0, NOW), [...inside, ...outside], "all of them without a period");
});

test("what a session saw before the period is left out, and the saved session stays whole", () => {
  const from = NOW - 30 * DAY;
  const w = watch(from - 100, from + 100, [[from - 50, from], [from - 20, from + 1], [from + 10, from + 20]]);
  const [seen] = watchedWithin([w], 30, NOW);
  assert.deepEqual(seen!.drops, w.drops.slice(1));
  assert.equal(w.drops.length, 3);
});

test("a slow time is found on a link under 1 Mbps", () => {
  const at = (day: number, hour: number) => new Date(2026, 5, day, hour).getTime();
  const es = [1, 2, 3].flatMap((d) => [entry(at(d, 9), 0.9), entry(at(d, 20), 0.5)]);
  assert.equal(slowTimes(es, new Set()).brief, "Evenings have 44% slower download than mornings");
});

test("exactly twice the speed is told in times, not percent", () => {
  const month = (m: number, mbps: number) => Array.from({ length: 10 }, (_, i) => entry(new Date(2026, m, i + 1, 20).getTime(), mbps));
  assert.match(trend([...month(4, 50), ...month(5, 100)], new Set()).text, /had download 2\.0 times as fast, usually 100 instead of 50\.0 Mbps/);
});

test("0.995 Mbps rounds up to the same text as 1", () => assert.equal(speed(0.995), speed(1)));

test("text that is too wide for the card is squeezed into its room, and no more than that", async () => {
  const texts: { s: string; left: number; right: number }[] = [];
  const c = {
    font: "", textAlign: "left", fillRect() {}, beginPath() {}, arc() {}, roundRect() {}, fill() {}, moveTo() {}, lineTo() {}, stroke() {},
    measureText: (s: string) => ({ width: s.length * +/(\d+)px/.exec(c.font)![1]! * 0.6 }),
    fillText(s: string, x: number, _y: number, max = Infinity) {
      const width = Math.min(c.measureText(s).width, max);
      const left = c.textAlign === "right" ? x - width : x;
      texts.push({ s, left, right: left + width });
    },
  };
  const old = { document: globalThis.document, location: globalThis.location, name: site.name };
  const put = (o: object) => { for (const [k, value] of Object.entries(o)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }); };
  put({ document: { createElement: () => ({ getContext: () => c, toBlob: (done: (b: Blob) => void) => done(new Blob()) }) }, location: { host: "localhost", hostname: "localhost" } });
  site.name = "W".repeat(60);
  try {
    await drawCard(entry(NOW, 1_000_000));
  } finally {
    site.name = old.name;
    put({ document: old.document, location: old.location });
  }
  const [date, name] = texts as [typeof texts[0], typeof texts[0]];
  assert.ok(Math.abs(date.left - 24 - name.right) < 0.01, "the name ends just before the date");
  const number = texts.findIndex((t) => t.s === "1,000,000");
  assert.equal(texts[number + 1]!.s, "Mbps");
  assert.equal(texts[number + 1]!.left, texts[number]!.right + 12, "the unit follows the squeezed number");
});
