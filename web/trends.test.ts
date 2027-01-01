import assert from "node:assert/strict";
import { test } from "node:test";
import { restore, toBackup as pack } from "./backup.ts";
import { loadCrowded, saveCrowded } from "./crowded.ts";
import { NO_PLAN, type Plan } from "./plan.ts";
import { type Entry, load, MAX_ENTRIES, save, toCsv } from "./record.ts";
import { trend } from "./trends.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const at = (year: number, month: number, day: number, hour: number, down: number, up = 20, name = ""): Entry =>
  ({ at: new Date(year, month - 1, day, hour, day).getTime(), result: { ping, download: down, upload: up, downloadPing: null, uploadPing: null }, ...(name && { name }) });
/** A test a day at `hour`, wobbling 5% around `down`. */
const month = (y: number, m: number, hour: number, down: number, { days = 15, up = 20, name = "" } = {}) =>
  Array.from({ length: days }, (_, d) => at(y, m, d + 1, hour, down * (1 + ((d % 5) - 2) / 40), up, name));
const none = new Set<number>();
const toBackup = (entries: Entry[], plan: Plan, crowded = none) => pack({ entries, plan, crowded, watches: [], found: null });
const say = (...es: Entry[][]) => trend(es.flat(), none).text;

test("finds a change from month to month", () => {
  assert.equal(say(month(2026, 11, 20, 100), month(2026, 12, 20, 70)),
    "Compared with November: Evenings in December had 30% slower download, usually 70.0 instead of 100 Mbps.");
  assert.match(say(month(2026, 11, 20, 100), month(2026, 12, 20, 125, { up: 40 })), /had 25% faster download, .*, and upload 2\.0 times as fast, usually 40\.0 instead of 20\.0 Mbps\.$/);
  // Over new year, and past a month without tests.
  assert.match(say(month(2025, 11, 9, 100), month(2026, 1, 9, 50)), /^Compared with November 2025: Mornings in January 2026 had 50% slower/);
});

test("compares only the same times of day", () => {
  // Evenings are always slow, and December has more of them. That is no change.
  assert.equal(say(month(2026, 11, 9, 500), month(2026, 11, 20, 200), month(2026, 12, 9, 500, { days: 10 }), month(2026, 12, 20, 200, { days: 28 })),
    "No clear change from November to December. Compared: mornings, evenings.");
  assert.match(say(month(2026, 11, 9, 500), month(2026, 12, 20, 200)), /^Not enough/);
  assert.match(say(month(2026, 11, 9, 500), month(2026, 11, 20, 300), month(2026, 12, 9, 500), month(2026, 12, 20, 200)), /^Compared with November: Evenings in December had 33% slower/);
});

test("gives no verdict on too few or scattered tests", () => {
  assert.match(say([]), /^Not enough/);
  assert.match(say(month(2026, 11, 20, 100), month(2026, 12, 20, 50, { days: 9 })), /^Not enough/);
  // Ten tests, but on three days.
  const burst = Array.from({ length: 12 }, (_, i) => at(2026, 12, 1 + (i % 3), 18 + (i % 6), 50));
  assert.match(say(month(2026, 11, 20, 100), burst), /^Not enough/);
  assert.match(say(month(2025, 6, 20, 100), month(2026, 12, 20, 50)), /^Not enough/); // too long ago
  const wild = (m: number, a: number, b: number) => Array.from({ length: 12 }, (_, d) => at(2026, m, d + 1, 20, d % 2 ? a : b));
  assert.match(say(wild(11, 300, 120), wild(12, 280, 60)), /^No clear change/);
  assert.match(say(month(2026, 11, 20, 0), month(2026, 12, 20, 0)), /^No clear change/);
  // This month has just begun, so the two before it are compared.
  assert.match(say(month(2026, 10, 20, 100), month(2026, 11, 20, 60), month(2026, 12, 20, 60, { days: 2 })), /^Compared with October: Evenings in November/);
});

test("looks at one name, and leaves out crowded tests", () => {
  const attic = [month(2026, 11, 20, 500, { name: "Office" }), month(2026, 12, 20, 60, { name: "Attic" })].flat();
  assert.match(trend(attic, none).text, /^Not enough/);
  const more = trend([...attic, ...month(2026, 11, 20, 61, { name: "Attic" })], none);
  assert.equal(more.name, "Attic");
  assert.match(more.text, /^No clear change/);
  assert.deepEqual(more.months.map((m) => [m.count, m.upload]), [[15, 20], [15, 20]]);
  const slow = month(2026, 12, 21, 20);
  const es = [month(2026, 11, 20, 100), month(2026, 12, 20, 100), slow].flat();
  assert.match(trend(es, none).text, /varies|slower|No clear/);
  const t = trend(es, new Set(slow.map((e) => e.at)));
  assert.match(t.text, /^No clear change/);
  assert.equal(t.months[1]!.count, 15);
});

test("marks of crowded tests are kept apart, backed up and exported", () => {
  let kept: string | null = null;
  const store = { getItem: () => kept, setItem: (_: string, v: string) => void (kept = v) };
  const es = month(2026, 12, 20, 100, { days: 3 }).reverse();
  const c = new Set([es[1]!.at, 5]);
  saveCrowded(store, c);
  assert.deepEqual([...loadCrowded(store, es)], [es[1]!.at]); // 5 was deleted
  for (const bad of [null, "{", "5", '["x",null,-1,1.5,{}]']) assert.equal(loadCrowded({ ...store, getItem: () => bad }, es).size, 0);
  const file = toBackup(es, NO_PLAN, c);
  assert.deepEqual(restore(file, [])!.crowded, [es[1]!.at]);
  assert.deepEqual(restore(file.replace(/"crowded":\[[^\]]*\]/, '"crowded": "<b>"'), [])!.crowded, []);
  assert.deepEqual(restore(toBackup(es, NO_PLAN).replace(/"crowded":\[\],/, ""), [])!.entries, es); // an older backup
  assert.deepEqual(toCsv(es, c).split("\r\n").map((l) => l.split(",")[15]), ["other_tests_running", "", "yes", "", undefined]);
});

test("a full history stays quick and fits", () => {
  let kept = "";
  const store = { getItem: () => kept, setItem: (_: string, v: string) => void (kept = v) };
  const es = Array.from({ length: MAX_ENTRIES }, (_, i) => ({ ...at(2026, 1, 1, 0, 100 + (i % 50), 20, "Kitchen"), at: 1_780_000_000_000 - i * 1_800_000 }));
  const start = performance.now();
  save(store, es);
  const back = load(store);
  trend(back, none);
  assert.ok(performance.now() - start < 500, `${performance.now() - start} ms`);
  assert.equal(back.length, MAX_ENTRIES);
  assert.ok(kept.length < 800_000 && toBackup(es, NO_PLAN).length < 1_000_000, `${kept.length}`);
});
