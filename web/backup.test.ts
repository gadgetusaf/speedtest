import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, restoredText as text, type Restored, type Saved, takeBack, toBackup as pack } from "./backup.ts";
import type { Watch } from "./drops.ts";
import type { Found, Hour } from "./finder.ts";
import { type Entry, MAX_ENTRIES } from "./record.ts";
import { NO_PLAN, type Plan } from "./plan.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, name?: string): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null }, ...(name && { name }) });
const nothing: Saved = { entries: [], plan: NO_PLAN, crowded: new Set(), watches: [], found: null };
const toBackup = (entries: Entry[], plan: Plan) => pack({ ...nothing, entries, plan });
const restoredText = (r: Restored) => text(r, combine(nothing, r).news);
const plan = { download: 100, upload: 10 };

test("a backup comes back whole on another device", () => {
  const all = [entry(3, "Kitchen_1 🏠"), entry(2), entry(1)];
  const r = restore(toBackup(all, plan), [])!;
  assert.deepEqual(r.entries, all);
  assert.deepEqual(r.plan, plan);
  assert.equal(restoredText(r), "Added 3 tests and plan speeds.");
});

test("restoring never changes or pushes out what is here", () => {
  const mine = [entry(5), entry(2, "My name")];
  const r = restore(toBackup([entry(4), entry(2, "Other"), entry(1)], NO_PLAN), mine)!;
  assert.deepEqual(r.entries, [entry(5), entry(4), entry(2, "My name"), entry(1)]);
  assert.equal(restoredText(r), "Added 2 tests. 1 test is already here.");
  const full = Array.from({ length: MAX_ENTRIES - 1 }, (_, i) => entry(1000 - i));
  const over = restore(toBackup([entry(9000), entry(8000)], NO_PLAN), full)!;
  assert.equal(over.entries.length, MAX_ENTRIES);
  assert.ok(full.every((e) => over.entries.includes(e)));
  assert.equal(over.entries[0]!.at, 9000);
  assert.match(restoredText(over), /1 test didn't fit/);
});

test("damaged and foreign files change nothing", () => {
  for (const bad of ["", "null", "5", "[]", "{}", "time_utc,download", '{"app":"speedtest","version":2,"tests":[]}', '{"app":"speedtest","version":1,"tests":{}}', '{"app":"other","version":1,"tests":[]}'])
    assert.equal(restore(bad, [entry(1)]), null, bad);
  const r = restore('{"app":"speedtest","version":1,"plan":{"download":"<b>","upload":-1},"tests":["junk",5,null,{"at":1}]}', [entry(1)])!;
  assert.deepEqual([r.entries, r.plan, r.unreadable], [[entry(1)], NO_PLAN, 4]);
});

const watch = (start: number): Watch => ({ start, end: start + 100, pings: 5, usual: 9, paused: 0, drops: [{ kind: "dropout", start, end: start + 1 }, { kind: "spike", start, end: start + 2, worst: 300 }] });
const hour = (at: number): Hour => ({ at, watched: 1000, rounds: 10, lost: 1, router: 10, provider: 9, vpn: 0, routerPing: 2, internetPing: 12 });
const found = (id: string, made: number): Found => ({ id, made, outages: [{ start: made, end: made + 5, fault: "line" }], hours: [hour(made)] });

test("everything moves over, and can be taken back", () => {
  const all: Saved = { entries: [entry(3), entry(1)], plan, crowded: new Set([3]), watches: [watch(20), watch(10)], found: found("a", 7) };
  const file = restore(pack(all), [])!;
  const { next, news } = combine(nothing, file);
  assert.deepEqual(next, all);
  assert.equal(text(file, news), "Added 2 tests, 2 drop monitor sessions, problem finder results and plan speeds.");
  assert.deepEqual(combine(next, restore(pack(all), next.entries)!).news, []); // a second time
  assert.deepEqual(takeBack(next, nothing, next), nothing);

  // What was here stays, and so does what came after.
  const mine: Saved = { entries: [entry(2)], plan: { download: 5, upload: 0 }, crowded: new Set([2]), watches: [watch(15)], found: found("b", 1) };
  const both = combine(mine, restore(pack(all), mine.entries)!);
  assert.deepEqual([both.next.plan, both.next.found, both.next.watches.map((w) => w.start)], [mine.plan, mine.found, [20, 15, 10]]);
  assert.deepEqual(both.news, ["2 tests", "2 drop monitor sessions"]);
  const later = { ...both.next, entries: [entry(9), ...both.next.entries], watches: [watch(30), ...both.next.watches], crowded: new Set([...both.next.crowded, 9]) };
  assert.deepEqual(takeBack(later, mine, both.next), { ...mine, entries: [entry(9), entry(2)], watches: [watch(30), watch(15)], crowded: new Set([2, 9]) });
});

test("hostile extras are cleaned", () => {
  const evil = { app: "speedtest", version: 1, tests: [], watches: [watch(5), watch(5), { ...watch(6), drops: [{ kind: "dropout", start: 1, end: 2, x: "<b>" }, { kind: "dropout", start: 1, end: 3 }, { kind: "<b>", start: 1, end: 2 }, null] }, { start: 9 }, 7], finder: { id: "a", made: 5, outages: [{ start: 1, end: 2, fault: "line" }, { start: 1, end: 3, fault: "line" }], hours: [[1, 1000, 10, 1, 10, 9, 0, 2, 12], [1, 1000, 10, 1, 10, 9, 0, 2, 12], "x"] } };
  const r = restore(JSON.stringify(evil), [])!;
  assert.deepEqual(r.watches.map((w) => [w.start, w.drops.length]), [[5, 2], [6, 1]]);
  assert.deepEqual(r.watches[1]!.drops, [{ kind: "dropout", start: 1, end: 2 }]);
  assert.deepEqual([r.found!.outages.length, r.found!.hours.length], [1, 1]);
  for (const junk of [null, 5, "x", {}, [[]]]) {
    const b = restore(JSON.stringify({ ...evil, watches: junk, finder: junk }), [])!;
    assert.deepEqual([b.watches, b.found], [[], null]);
  }
});
