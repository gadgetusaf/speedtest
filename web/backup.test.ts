import assert from "node:assert/strict";
import { test } from "node:test";
import { restore, restoredText, toBackup } from "./backup.ts";
import { type Entry, MAX_ENTRIES } from "./record.ts";
import { NO_PLAN } from "./plan.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, name?: string): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null }, ...(name && { name }) });
const plan = { download: 100, upload: 10 };

test("a backup comes back whole on another device", () => {
  const all = [entry(3, "Kitchen_1 🏠"), entry(2), entry(1)];
  const r = restore(toBackup(all, plan), [])!;
  assert.deepEqual(r.entries, all);
  assert.deepEqual(r.plan, plan);
  assert.equal(restoredText(r), "Added 3 tests.");
});

test("restoring never changes or pushes out what is here", () => {
  const mine = [entry(5), entry(2, "My name")];
  const r = restore(toBackup([entry(4), entry(2, "Other"), entry(1)], NO_PLAN), mine)!;
  assert.deepEqual(r.entries, [entry(5), entry(4), entry(2, "My name"), entry(1)]);
  assert.equal(restoredText(r), "Added 2 tests. 1 test was already here.");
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
