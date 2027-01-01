// The numbers of the records in the site's log: kept beside the tests, and never passed to others.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { combine, MAX_FILE, restore, type Saved, takeBack, toBackup } from "../../web/backup.ts";
import { cleanNumbers, loadNumbers, NUMBERS_KEY, numbersOf, saveNumbers } from "../../web/number.ts";
import { NO_PLAN } from "../../web/plan.ts";
import { encode, type Entry, MAX_ENTRIES, toCsv, toHash } from "../../web/record.ts";

const was = globalThis.location;
afterEach(() => void (globalThis.location = was));
const on = (origin: string) => void (globalThis.location = { origin } as Location);

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null } });
const A = "ABCDEFGHIJKLMNOPQRSTUVWX27", B = "B".repeat(26);
const saved = (more: Partial<Saved> = {}): Saved => ({ entries: [], plan: NO_PLAN, crowded: new Set(), watches: [], found: null, ...more });

test("they survive a reload, and damage costs only what is damaged", () => {
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) };
  assert.equal(loadNumbers(store).size, 0);
  saveNumbers(store, new Map([[1_800_000_000_000, A], [2, B]]));
  assert.deepEqual([...loadNumbers(store)].sort(), [[1_800_000_000_000, A], [2, B]]);
  for (const bad of ["{", "null", "5", '"x"', "[]", `["${A}x"]`]) {
    box.set(NUMBERS_KEY, bad);
    assert.equal(loadNumbers(store).size, 0, bad);
  }
  assert.deepEqual([...cleanNumbers({ 1: A, 2: "<b>", 3: A.toLowerCase(), x: A, "-4": A, 5: 7 })], [[1, A]]);
  assert.deepEqual([...numbersOf(new Map([[1, A], [2, B]]), [entry(2)])], [[2, B]]);
});

test("a backup has those of its tests, and gives them only to new ones", () => {
  on("https://a.example");
  const file = toBackup(saved({ entries: [entry(2), entry(1)], numbers: new Map([[1, A], [2, B], [9, A]]) }));
  const have = saved({ entries: [entry(1)] });
  const r = restore(file, have.entries)!;
  const { next, news } = combine(have, r);
  assert.deepEqual([...next.numbers!], [[2, B]]);
  assert.deepEqual(news, ["1 test"]);
  assert.deepEqual(takeBack(next, have, next), have);
  assert.ok(!file.includes('"9"'), "of a test that isn't in it");
});

test("on another site they would name nobody's record, so they stay out", () => {
  on("https://a.example");
  const file = toBackup(saved({ entries: [entry(1)], numbers: new Map([[1, A]]) }));
  on("https://b.example");
  const r = restore(file, [])!;
  assert.deepEqual([r.entries.length, r.numbers], [1, undefined]);
  for (const records of [null, 5, "x", { site: "https://b.example" }, { site: "https://b.example", numbers: "x" }]) assert.equal(restore(JSON.stringify({ app: "speedtest", version: 1, tests: [], records }), [])!.numbers, undefined);
});

test("without any, a backup is what it was", () => assert.doesNotMatch(toBackup(saved({ entries: [entry(1)] })), /records/));

test("a full set adds little to a backup", () => {
  const entries = Array.from({ length: MAX_ENTRIES }, (_, i) => entry(1_800_000_000_000 + i));
  const all = saved({ entries });
  const more = toBackup({ ...all, numbers: new Map(entries.map((e) => [e.at, A])) }).length - toBackup(all).length;
  assert.ok(more < MAX_FILE / 15, `${more}`); // the fullest one without them leaves far more than that
});

test("a test that carries one by mistake still doesn't put it in links or tables", () => {
  const e = Object.assign(entry(1), { number: A });
  for (const text of [encode(e), encode(e, true), toHash(e), toCsv([e])]) assert.ok(!text.includes(A));
});
