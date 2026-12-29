import assert from "node:assert/strict";
import { test } from "node:test";
import { byHour, slowTimes } from "./hours.ts";
import { NO_PLAN } from "./plan.ts";
import type { Entry } from "./record.ts";
import { slowest, summarize, within } from "./report.ts";
import { loadCheck, NEW_CHECK, saveCheck, wifiVerdict } from "./wifi.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const result = (download: number, upload = 20) => ({ ping, download, upload, downloadPing: null, uploadPing: null });
const at = (day: number, hour: number, down: number, up = 20): Entry => ({ at: new Date(2026, 5, day, hour, 5).getTime(), result: result(down, up) });

const none = new Set<number>();

test("finds the slow part of the day", () => {
  const es = [1, 2, 3].flatMap((d) => [at(d, 9, 500 + d), at(d, 20, 300 + d)]);
  const s = slowTimes(es, none);
  assert.ok(s.enough);
  assert.match(s.text, /^Evenings \(.+\) have 40% slower download than mornings: usually 302 Mbps, not 502\. Upload is about the same\.$/);
  const h = byHour(es);
  assert.deepEqual([h.length, h[9]!.count, h[9]!.download, h[10]!.count], [24, 3, 502, 0]);
});

test("gives no verdict on thin or mixed evidence", () => {
  assert.equal(slowTimes([], none).enough, false);
  // Plenty of tests, but all on one day.
  assert.equal(slowTimes([6, 7, 8, 18, 19, 20].map((h) => at(1, h, h < 12 ? 500 : 100)), none).enough, false);
  const mixed = [[1, 9, 500], [2, 9, 100], [3, 9, 510], [1, 20, 90], [2, 20, 300], [3, 20, 520]] as const;
  assert.match(slowTimes(mixed.map((m) => at(...m)), none).text, /varies too much/);
  assert.match(slowTimes([1, 2, 3].flatMap((d) => [at(d, 9, 500), at(d, 20, 450)]), none).text, /^No slow time/);
});

test("a busy server isn't a slow time of day", () => {
  const es = [1, 2, 3].flatMap((d) => [at(d, 9, 500), at(d, 20, 490)]);
  const busy = [4, 5, 6, 7].map((d) => at(d, 20, 100));
  assert.match(slowTimes([...es, ...busy], none).text, /^Evenings .* slower download/);
  assert.match(slowTimes([...es, ...busy], new Set(busy.map((e) => e.at))).text, /^No slow time/);
  assert.equal(slowTimes(busy, new Set(busy.map((e) => e.at))).enough, false);
});

const check = { ...NEW_CHECK, room: "Attic" };
const say = (...a: Parameters<typeof wifiVerdict>) => { const v = wifiVerdict(...a)!; return [v.headline, ...v.notes].join(" "); };

test("tells Wi-Fi loss from a slow provider", () => {
  const plan = { download: 500, upload: 20 };
  assert.equal(wifiVerdict([result(500)], [result(100), result(110)], check, plan), null);
  const lost = say([result(480), result(500)], [result(100), result(96)], check, plan);
  assert.match(lost, /loses speed on the way to “Attic”.*80% lower there: 98\.0 Mbps, against 490 by the router.*provider looks fine/);
  const provider = say([result(200), result(210)], [result(195), result(205)], { ...check, cable: true }, plan);
  assert.match(provider, /about as fast as the cable.*Even on the cable you got 41% .*points to your provider/);
  assert.match(say([result(200), result(210)], [result(195), result(205)], check, plan), /repeat the first step on a cable/);
  assert.match(say([result(500), result(150)], [result(200), result(210)], check, NO_PLAN), /varied too much.*Enter your plan/);
  assert.match(say([result(500), result(500)], [result(500, 5), result(500, 6)], check, NO_PLAN), /Upload is 7\d% lower/);
  assert.doesNotMatch(say([result(0, 0), result(0, 0)], [result(0, 0), result(0, 0)], check, NO_PLAN), /NaN|Infinity/);
});

test("a check survives a reload, and junk doesn't break it", () => {
  let kept = "";
  const c = { cable: true, room: "Attic", near: [5, 6], far: [] };
  saveCheck({ setItem: (_, v) => void (kept = v) }, c);
  assert.deepEqual(loadCheck({ getItem: () => kept }), c);
  for (const bad of [null, "{", "5", '{"near":5,"far":["x"],"room":7}']) assert.deepEqual(loadCheck({ getItem: () => bad }), NEW_CHECK);
});

test("sums up tests for a report", () => {
  const es = [at(3, 9, 100), at(2, 9, 400), at(1, 9, 500)];
  const [down, up] = summarize(es, { download: 500, upload: 0 });
  assert.deepEqual(down, { name: "Download", plan: 500, usual: 400, slowest: 100, low: 1 });
  assert.equal(up!.low, null);
  assert.deepEqual(slowest(es, 2).map((e) => e.result.download), [100, 400]);
  assert.deepEqual([within(es, 0, 0).length, within(es, 1, es[0]!.at + 1).length], [3, 1]);
});
