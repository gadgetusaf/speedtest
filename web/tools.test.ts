import assert from "node:assert/strict";
import { test } from "node:test";
import type { Watch } from "./drops.ts";
import type { Entry } from "./record.ts";
import { finderNews, historyNews, loadOpen, monitorNews, saveOpen, timesNews } from "./tools.ts";

const box = (value?: string) => {
  let v = value ?? null;
  return { getItem: () => v, setItem: (_: string, x: string) => void (v = x), get value() { return v; } };
};
const opened = (o: Record<string, boolean>) => Object.keys(o).filter((k) => o[k]);

test("rows stay as they were left", () => {
  assert.deepEqual(opened(loadOpen(box())), ["history"]);
  assert.deepEqual(opened(loadOpen(null)), ["history"]);
  const store = box();
  saveOpen(store, "monitor", true);
  assert.deepEqual(opened(loadOpen(store)), ["history", "monitor"]);
  saveOpen(store, "history", false);
  saveOpen(store, "monitor", false);
  assert.deepEqual(opened(loadOpen(store)), []); // all closed is a choice too
  for (const bad of ["{", "5", "{}", '"history"', "null"]) assert.deepEqual(opened(loadOpen(box(bad))), ["history"], bad);
  assert.deepEqual(opened(loadOpen(box('["__proto__", 5, null, "gone", "wifi"]'))), ["wifi"]);
});

const ping = { median: 10, min: 9, max: 12, jitter: 1, spikes: 0, count: 20 };
const at = (day: number, hour: number, download: number): Entry => ({ at: new Date(2026, 5, day, hour).getTime(), result: { ping, download, upload: 40, downloadPing: null, uploadPing: null } });

test("a closed row says what is new", () => {
  assert.equal(historyNews([]), "The tests you run are listed here");
  assert.match(historyNews([at(1, 9, 5)]), /^1 test, the latest on .*2026/);
  assert.match(historyNews(Array.from({ length: 1200 }, () => at(1, 9, 5))), /^1,200 tests, /);
  const slow = [1, 2, 3].flatMap((d) => [at(d, 9, 500), at(d, 20, 300)]);
  assert.equal(timesNews(slow, new Set()), "Evenings have 40% slower download than mornings. With a report for your provider");
  assert.match(timesNews(slow.map((e) => ({ ...e, result: { ...e.result, download: 500 } })), new Set()), /^No slow time of day stands out\. /);
  assert.match(timesNews([], new Set()), /once there are enough tests/);
  const w: Watch = { start: 1, end: 9e5, pings: 400, usual: 12, paused: 0, drops: [{ kind: "dropout", start: 5, end: 9 }, { kind: "spike", start: 20, end: 30, worst: 400 }, { kind: "dropout", start: 50, end: 90 }] };
  assert.equal(monitorNews([w], true), "2 dropouts and 1 lag spike so far");
  assert.equal(monitorNews([{ ...w, drops: [] }], false), "Last time: no dropouts and no lag spikes");
  assert.equal(monitorNews([], true), "Just started");
  const now = 1_800_000_000_000;
  const o = (days: number) => ({ start: now - days * 86_400_000, end: now - days * 86_400_000 + 5000, fault: "line" as const });
  assert.match(finderNews({ id: "a", made: now, outages: [o(80), o(3)], hours: [] }), /^1 outage in 30 days, up to /);
  assert.match(finderNews({ id: "a", made: now, outages: [], hours: [] }), /^No outages in 30 days/);
  assert.match(finderNews(null), /^A free program/);
});
