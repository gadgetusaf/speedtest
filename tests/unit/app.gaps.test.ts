// What the other tests of record, backup, crowded and tools let through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, type Saved, toBackup } from "../../web/backup.ts";
import { compare, type Entry, rebase } from "../../web/record.ts";

interface Item { at: number; text: string }
const item = (at: number, text = "") => ({ at, text });
const both = (saved: Item[], before: Item[], after: Item[]) => rebase(saved, before, after, (x) => x.at);

test("without changes here, what another tab saved, changed and deleted is taken over", () => {
  const before = [item(3), item(2), item(1)];
  const saved = [item(4), item(3, "renamed there"), item(1)];
  assert.deepEqual(both(saved, before, before), saved);
});

test("what was added, changed and deleted here is kept, next to another tab's changes", () => {
  const before = [item(3), item(2), item(1)];
  const after = [item(5), item(3, "renamed here"), before[2]!]; // 2 was deleted
  assert.deepEqual(both([item(4), item(3), item(2), item(1)], before, after), [item(5), item(3, "renamed here"), item(4), item(1)]);
});

test("a change here wins over one of the same item elsewhere, and is listed once", () => {
  assert.deepEqual(both([item(1, "there")], [item(1)], [item(1, "here")]), [item(1, "here")]);
});

test("what couldn't be saved stays through every later reading", () => {
  const [old, mine] = [item(1), item(2, "unsaved")];
  const once = both([item(1)], [old], [mine, old]);
  assert.deepEqual(once, [mine, item(1)]);
  assert.deepEqual(both([item(3), item(1)], [once[1]!], once), [mine, item(3), item(1)]);
});

test("connections slower than 1 Mbps are compared too", () => {
  const ping = { median: 12, min: 11, max: 17, jitter: 1, spikes: 0, count: 20 };
  const slow = (at: number, download: number): Entry => ({ at, result: { ping, download, upload: 0.5, downloadPing: null, uploadPing: null } });
  assert.match(compare(slow(3, 0.4), [slow(2, 0.8), slow(1, 0.8)])!, /^Download is 50% below your usual 0\.80? Mbps, and upload is about the same/);
});

test("a plan of 1 Mbps in one direction is restored", () => {
  const none: Saved = { entries: [], plan: { download: 0, upload: 0 }, crowded: new Set(), watches: [], found: null };
  for (const plan of [{ download: 1, upload: 0 }, { download: 0, upload: 1 }]) {
    const { next, news } = combine(none, restore(toBackup({ ...none, plan }), [])!);
    assert.deepEqual([next.plan, news], [plan, ["plan speeds"]]);
  }
});
