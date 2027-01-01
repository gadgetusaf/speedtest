// Backups in awkward orders: twice, interrupted, resumed, taken back late, and with clocks that were wrong.
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, restoredText, type Saved, takeBack, toBackup } from "../../web/backup.ts";
import type { Watch } from "../../web/drops.ts";
import type { Found, Hour } from "../../web/finder.ts";
import { dateTime } from "../../web/format.ts";
import { decode, encode, type Entry, MAX_ENTRIES } from "../../web/record.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, name?: string): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null }, ...(name && { name }) });
const watch = (start: number, end = start + 100): Watch => ({ start, end, pings: 5, usual: 9, paused: 0, drops: [{ kind: "dropout", start, end: start + 1 }] });
const hour = (at: number, rounds = 10): Hour => ({ at, watched: 1000, rounds, lost: 1, router: 10, provider: 9, vpn: 0, routerPing: 2, internetPing: 12 });
const finder = (id: string, made: number, hours: Hour[], outages: number[] = []): Found => ({ id, made, outages: outages.map((start) => ({ start, end: start + 5, fault: "line" as const })), hours });
const state = (some: Partial<Saved> = {}): Saved => ({ entries: [], plan: { download: 0, upload: 0 }, crowded: new Set(), watches: [], found: null, ...some });

const times = (es: Entry[]) => es.map((e) => e.at);
const starts = (ws: Watch[]) => ws.map((w) => w.start);
/** What the page does with a file. */
function add(have: Saved, file: string) {
  const r = restore(file, have.entries);
  assert.ok(r, "the file should be readable");
  const { next, news } = combine(have, r);
  return { r, next, news, text: restoredText(r, news) };
}
const file = (some: Partial<Saved>) => toBackup(state(some));
/** Newest first, as history is kept. */
const many = (n: number, newest: number) => Array.from({ length: n }, (_, i) => entry(newest - i));
function freeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    Object.values(x).forEach(freeze);
  }
  return x;
}

// Interrupted, repeated and resumed files

test("a backup cut off at any point is refused as a whole", () => {
  const whole = file({ entries: [entry(2, "Kitchen"), entry(1)], plan: { download: 100, upload: 10 }, watches: [watch(5)], found: finder("a", 7, [hour(7)]) });
  for (let n = 0; n < whole.length; n++) assert.equal(restore(whole.slice(0, n), [entry(1)]), null, `cut after ${n} of ${whole.length} characters`);
  assert.deepEqual(times(restore(whole, [])!.entries), [2, 1]);
});

test("one test damaged halfway doesn't stop those after it", () => {
  const f = JSON.parse(file({ entries: [entry(3), entry(2), entry(1)] }));
  f.tests[1] = f.tests[1].slice(0, 12);
  const { next, text } = add(state(), JSON.stringify(f));
  assert.deepEqual(next.entries, [entry(3), entry(1)]);
  assert.equal(text, "Added 2 tests. 1 test couldn't be read.");
});

test("a repaired file adds only what the damaged one couldn't", () => {
  const good = file({ entries: [entry(3), entry(2), entry(1)] });
  const f = JSON.parse(good);
  f.tests[1] = "damaged";
  const first = add(state(), JSON.stringify(f));
  const second = add(first.next, good);
  assert.deepEqual(second.next.entries, [entry(3), entry(2), entry(1)]);
  assert.equal(second.text, "Added 1 test. 2 tests are already here.");
});

test("a test listed twice in a file is added once, as it was first listed", () => {
  const { next, text } = add(state(), file({ entries: [entry(4, "First"), entry(4, "Second")] }));
  assert.deepEqual(next.entries, [entry(4, "First")]);
  assert.match(text, /^Added 1 test\./);
});

test("a file in any order comes back newest first", () => {
  for (const order of [[1, 2, 3, 10], [10, 1, 3, 2], [2, 10, 1, 3]])
    assert.deepEqual(times(restore(file({ entries: order.map((at) => entry(at)) }), [entry(5)])!.entries), [10, 5, 3, 2, 1], `file order ${order}`);
});

test("two devices' backups give the same history in either order", () => {
  const [a, b] = [file({ entries: [entry(5), entry(3), entry(1)] }), file({ entries: [entry(4), entry(3), entry(2)] })];
  const ab = add(add(state(), a).next, b).next.entries;
  const ba = add(add(state(), b).next, a).next.entries;
  assert.deepEqual(times(ab), [5, 4, 3, 2, 1]);
  assert.deepEqual(ba, ab);
});

test("when two backups name a test differently, the one restored first wins", () => {
  const [a, b] = [file({ entries: [entry(3, "Attic")] }), file({ entries: [entry(3, "Cellar")] })];
  assert.equal(add(add(state(), a).next, b).next.entries[0]!.name, "Attic");
  assert.equal(add(add(state(), b).next, a).next.entries[0]!.name, "Cellar");
});

test("a backup of a restored backup is the same file", () => {
  const f = file({ entries: [entry(3, "Kitchen_1 🏠"), entry(1)], plan: { download: 100, upload: 10 }, crowded: new Set([1]), watches: [watch(9), watch(5)], found: finder("a", 7, [hour(6), hour(7)], [6]) });
  assert.equal(toBackup(add(state(), f).next), f);
});

test("restoring leaves the caller's history as it was, even out of order", () => {
  const mine = freeze([entry(1), entry(9), entry(4)]);
  assert.deepEqual(times(restore(file({ entries: [entry(5)] }), mine)!.entries), [9, 5, 4, 1]);
  assert.deepEqual(times(mine), [1, 9, 4]);
});

// Clocks

test("tests a millisecond apart are different tests", () => {
  const at = Date.UTC(2026, 5, 1, 12);
  const { next, r } = add(state({ entries: [entry(at)] }), file({ entries: [entry(at + 1), entry(at - 1)] }));
  assert.deepEqual([times(next.entries), r.known], [[at + 1, at, at - 1], 0]);
});

test("both tests of the hour that repeats in autumn are kept, in true order", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    const [summer, winter] = [Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 9, 25, 1, 30)];
    assert.equal(dateTime(summer), dateTime(winter), "both read 02:30, or this test shows nothing");
    const { next, text } = add(state({ entries: [entry(summer)] }), file({ entries: [entry(winter)] }));
    assert.deepEqual(times(next.entries), [winter, summer]);
    assert.equal(text, "Added 1 test.");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("things saved by a clock stuck at 1970 survive the move and the undo", () => {
  const all = state({ entries: [entry(0)], crowded: new Set([0]), watches: [watch(0)], found: finder("a", 0, [hour(0)], [0]) });
  const { next, news } = add(state(), toBackup(all));
  assert.deepEqual(next, all);
  assert.deepEqual(news, ["1 test", "1 drop monitor session", "problem finder results"]);
  assert.deepEqual(takeBack(next, state(), next), state());
});

test("a test from a clock years ahead is kept, and doesn't hide later ones", () => {
  const [ahead, now] = [Date.UTC(2099, 0, 1), Date.UTC(2026, 0, 1)];
  const first = add(state({ entries: [entry(now)] }), file({ entries: [entry(ahead)] })).next;
  const { next, text } = add(first, file({ entries: [entry(now + 1000)] }));
  assert.deepEqual(times(next.entries), [ahead, now + 1000, now]);
  assert.equal(text, "Added 1 test.");
});

// A full page

test("a full history takes nothing, not even newer tests", () => {
  const mine = state({ entries: many(MAX_ENTRIES, 10_000) });
  const { next, text } = add(mine, file({ entries: [entry(20_001), entry(20_000)] }));
  assert.deepEqual(next.entries, mine.entries);
  assert.equal(text, "Nothing new to add. 2 tests didn't fit: this page keeps up to 5,000.");
});

test("a history already over the limit loses nothing to a restore", () => {
  const mine = many(MAX_ENTRIES + 2, 10_000);
  const r = restore(file({ entries: [entry(20_000)] }), mine)!;
  assert.deepEqual([r.entries.length, r.added, r.dropped], [MAX_ENTRIES + 2, 0, 1]);
});

test("after making room, the same file adds the newest that was left out, with its mark", () => {
  const full = state({ entries: many(MAX_ENTRIES, 10_000) });
  const f = file({ entries: [entry(20_001), entry(20_000)], crowded: new Set([20_001, 20_000]) });
  const before = add(full, f).next;
  assert.deepEqual([...before.crowded], [], "marks of tests that didn't fit");
  const { next, text } = add({ ...before, entries: before.entries.slice(0, -1) }, f);
  assert.deepEqual([next.entries[0]!.at, [...next.crowded]], [20_001, [20_001]]);
  assert.equal(text, "Added 1 test. 1 test didn't fit: this page keeps up to 5,000.");
});

test("tests already here don't use up room in a nearly full history", () => {
  const mine = many(MAX_ENTRIES - 1, 10_000);
  const r = restore(file({ entries: [...mine.slice(0, 3), entry(1)] }), mine)!;
  assert.deepEqual([r.added, r.known, r.dropped, r.entries.at(-1)!.at], [1, 3, 0, 1]);
});

test("monitor sessions fill the room left, newest first, and none here goes", () => {
  const mine = Array.from({ length: 19 }, (_, i) => watch(1000 - i * 10));
  const { next, news } = add(state({ watches: mine }), file({ watches: [watch(5), watch(2000), watch(7)] }));
  assert.deepEqual(starts(next.watches), [2000, ...starts(mine)]);
  assert.deepEqual(news, ["1 drop monitor session"]);
});

// What the visitor is told

test("the question before adding and the answer after name the same things", () => {
  const { r, news } = add(state({ entries: [entry(1)] }), file({ entries: [entry(2), entry(1)], watches: [watch(5)], plan: { download: 0, upload: 10 } }));
  assert.equal(restoredText(r, news, false), "Ready to add: 1 test, 1 drop monitor session and plan speeds. 1 test is already here.");
  assert.equal(restoredText(r, news), "Added 1 test, 1 drop monitor session and plan speeds. 1 test is already here.");
});

test("a file that failed says nothing was changed, before and after", () => {
  for (const added of [false, true])
    assert.equal(restoredText(null, ["1 test"], added), "That file isn't a backup from this site, or it's damaged. Nothing was changed.", `added: ${added}`);
});

test("big counts of every kind come in a fixed order", () => {
  const r = { ...restore(file({}), [])!, added: 1200, known: 1001, unreadable: 2000, dropped: 3456 };
  assert.equal(
    restoredText(r, combine(state(), r).news),
    "Added 1,200 tests. 1,001 tests are already here. 2,000 tests couldn't be read. 3,456 tests didn't fit: this page keeps up to 5,000.",
  );
});

// Adding while other things go on

test("adding leaves the state before it untouched, so it can be undone", () => {
  const crowded = new Set([1]);
  const before = freeze(state({ entries: [entry(1)], crowded, watches: [watch(5)], found: finder("a", 7, [hour(7)], [7]) }));
  const copy = structuredClone(before);
  const { next } = add(before, file({ entries: [entry(2), entry(1)], crowded: new Set([2]), watches: [watch(9)], found: finder("a", 8, [hour(8)], [8]) }));
  assert.deepEqual([starts(next.watches), [...next.crowded], next.found!.hours.length], [[9, 5], [1, 2], 2]);
  assert.deepEqual(before, copy);
});

test("a backup made during a dropout has it up to then, and keeps the rest", () => {
  const live: Watch = { ...watch(50, 900), since: 800 };
  const { next } = add(state(), file({ watches: [live] }));
  assert.deepEqual(next.watches, [{ ...watch(50, 900), drops: [...watch(50, 900).drops, { kind: "dropout", start: 800, end: 900 }] }]);
  assert.equal(live.since, 800, "the running session still knows of its dropout");
});

test("an older copy of the running monitor session doesn't set it back", () => {
  const early = file({ watches: [watch(50, 100)] });
  const live: Watch = { ...watch(50, 900), since: 800 };
  const { next, text } = add(state({ watches: [live] }), early);
  assert.deepEqual(next.watches, [live]);
  assert.equal(text, "Nothing new to add.");
});

test("marks of deleted tests stay out of the backup", () => {
  const f = file({ entries: [entry(3), entry(1)], crowded: new Set([1, 2, 3]) });
  assert.deepEqual(restore(f, [])!.crowded.toSorted((a, b) => a - b), [1, 3]);
});

test("a file's mark reaches the test it brings, but not one already here or nowhere", () => {
  const f = JSON.parse(file({ entries: [entry(2)], crowded: new Set([2]) }));
  f.crowded.push(77);
  assert.deepEqual([...add(state(), JSON.stringify(f)).next.crowded], [2]);
  assert.deepEqual([...add(state({ entries: [entry(2)] }), JSON.stringify(f)).next.crowded], []);
});

test("a plan with only an upload speed isn't replaced by a file's", () => {
  const { next, news } = add(state({ plan: { download: 0, upload: 7 } }), file({ plan: { download: 100, upload: 10 } }));
  assert.deepEqual([next.plan, news], [{ download: 0, upload: 7 }, []]);
});

// Problem finder results out of order

const older = finder("a", 100, [hour(1, 11), hour(2, 12)], [1]);
const newer = finder("a", 200, [hour(2, 22), hour(3, 23)], [3]);
for (const [name, first, second] of [["older then newer", older, newer], ["newer then older", newer, older]] as const)
  test(`finder results restored ${name} join, and the newer count of a shared hour stays`, () => {
    const { next, news } = add(state({ found: first }), file({ found: second }));
    assert.deepEqual(next.found, finder("a", 200, [hour(1, 11), hour(2, 22), hour(3, 23)], [1, 3]));
    assert.deepEqual(news, ["problem finder results"]);
  });

test("an old finder backup with nothing new keeps the very same results", () => {
  const have = finder("a", 200, [hour(1), hour(2)], [1]);
  const { next, news } = add(state({ found: have }), file({ found: finder("a", 100, [hour(1)], [1]) }));
  assert.equal(next.found, have); // the page saves again only if this changes
  assert.deepEqual(news, []);
});

test("another finder's results don't replace these, however new", () => {
  const have = finder("a", 1, [hour(1)]);
  const { next, text } = add(state({ found: have }), file({ found: finder("b", 999, [hour(999)]) }));
  assert.equal(next.found, have);
  assert.equal(text, "Nothing new to add.");
});

// Taking it back, late or twice

const full = file({ entries: [entry(4), entry(3)], plan: { download: 100, upload: 10 }, crowded: new Set([4]), watches: [watch(40)], found: finder("a", 200, [hour(2)], [2]) });

test("undoing twice takes back no more than once", () => {
  const before = state({ entries: [entry(1)], crowded: new Set([1]), watches: [watch(10)] });
  const { next } = add(before, full);
  const once = takeBack(next, before, next);
  assert.deepEqual(once, before);
  assert.deepEqual(takeBack(once, before, next), before);
});

test("undoing a restore that added nothing changes nothing", () => {
  const before = add(state({ entries: [entry(1)] }), full).next;
  const { next, news } = add(before, full);
  assert.deepEqual(news, []);
  assert.deepEqual(takeBack(next, before, next), before);
});

test("two restores undone in reverse lead back to the start", () => {
  const before = state({ entries: [entry(1)], found: finder("a", 100, [hour(1)]) });
  const one = add(before, full).next;
  const two = add(one, file({ entries: [entry(9), entry(4)], watches: [watch(90)], found: finder("a", 300, [hour(3)]) })).next;
  assert.deepEqual([times(two.entries), two.found!.hours.length], [[9, 4, 3, 1], 3]);
  const back = takeBack(two, one, two);
  assert.deepEqual(back, one);
  assert.deepEqual(takeBack(back, before, one), before);
});

test("undoing the first of two restores keeps what the second added", () => {
  const before = state({ entries: [entry(1)] });
  const one = add(before, full).next;
  const two = add(one, file({ entries: [entry(9)], crowded: new Set([9]), watches: [watch(90)] })).next;
  assert.deepEqual(takeBack(two, before, one), state({ entries: [entry(9), entry(1)], crowded: new Set([9]), watches: [watch(90)] }));
});

test("after an undo, the same file can be added again in full", () => {
  const before = state({ entries: [entry(1)] });
  const first = add(before, full);
  const again = add(takeBack(first.next, before, first.next), full);
  assert.deepEqual(again.next, first.next);
  assert.equal(again.text, "Added 2 tests, 1 drop monitor session, problem finder results and plan speeds.");
});

test("undo works on tests read from storage again and renamed since", () => {
  const before = state({ entries: [entry(1)] });
  const { next } = add(before, full);
  const names: Record<number, string> = { 4: "Restored", 1: "Mine" };
  const reread = next.entries.map((e) => decode(encode({ ...e, ...(names[e.at] && { name: names[e.at] }) }, true))!);
  assert.deepEqual(takeBack({ ...next, entries: reread, plan: { ...next.plan } }, before, next), state({ entries: [entry(1, "Mine")] }));
});

test("undo doesn't bring back what was deleted since", () => {
  const before = state({ entries: [entry(2), entry(1)], watches: [watch(20), watch(10)] });
  const { next } = add(before, full);
  const now = { ...next, entries: next.entries.filter((e) => e.at !== 2 && e.at !== 4), watches: next.watches.filter((w) => w.start !== 20) };
  const back = takeBack(now, before, next);
  assert.deepEqual([times(back.entries), starts(back.watches)], [[1], [10]]);
});

for (const [what, plan] of [["changed", { download: 100, upload: 20 }], ["cleared", { download: 0, upload: 0 }]] as const)
  test(`undo leaves a plan that was ${what} since`, () => {
    const before = state({ plan: { download: 0, upload: 0 } });
    const { next } = add(before, full);
    assert.deepEqual(next.plan, { download: 100, upload: 10 });
    assert.deepEqual(takeBack({ ...next, plan }, before, next).plan, plan);
  });

test("undo gives back this finder's earlier results", () => {
  const before = state({ found: finder("a", 100, [hour(1)]) });
  const { next } = add(before, full);
  assert.deepEqual(next.found!.hours.map((h) => h.at), [1, 2]);
  assert.equal(takeBack(next, before, next).found, before.found);
});

for (const [what, found] of [["opened", finder("b", 300, [hour(300)])], ["removed", null]] as const)
  test(`undo respects finder results ${what} since`, () => {
    const before = state({ found: finder("a", 100, [hour(1)]) });
    const { next } = add(before, full);
    assert.equal(takeBack({ ...next, found }, before, next).found, found);
  });

test("undo keeps what the running monitor saw meanwhile", () => {
  const before = state({ watches: [watch(50, 100)] });
  const { next } = add(before, full);
  const live: Watch = { ...watch(50, 900), since: 800 };
  const now = { ...next, watches: next.watches.map((w) => (w.start === 50 ? live : w)) };
  assert.deepEqual(takeBack(now, before, next).watches, [live]);
});

test("undo clears the mark of a test the file brought, not older or later marks", () => {
  const before = state({ entries: [entry(3), entry(1)], crowded: new Set([1]) });
  const { next } = add(before, file({ entries: [entry(2)], crowded: new Set([2]) }));
  assert.deepEqual([...next.crowded], [1, 2]);
  assert.deepEqual([...takeBack({ ...next, crowded: new Set([...next.crowded, 3]) }, before, next).crowded], [1, 3]);
});

// Names given after the tests were first moved

test("names given later reach tests that have none here, and one here still wins", () => {
  const have = state({ entries: [entry(4), entry(3, "Mine"), entry(2), entry(1)] });
  const named = file({ entries: [entry(4, "Kitchen"), entry(3, "Theirs"), entry(2, "Office"), entry(1)] });
  const { next, text } = add(have, named);
  assert.deepEqual(next.entries, [entry(4, "Kitchen"), entry(3, "Mine"), entry(2, "Office"), entry(1)]);
  assert.equal(text, "Added names for 2 tests. 4 tests are already here.");
  assert.equal(add(next, named).text, "Nothing new to add. 4 tests are already here.", "a second time");
  assert.equal(add(have, file({ entries: [entry(5), entry(4, "Kitchen")] })).text, "Added 1 test and a name for 1 test. 1 test is already here.");
  assert.deepEqual(takeBack(next, have, next), have);
});

test("a file without names takes none away", () => {
  const have = state({ entries: [entry(1, "Mine")] });
  const { next, news } = add(have, file({ entries: [entry(1)] }));
  assert.deepEqual([next.entries, news], [have.entries, []]);
});

test("names reach tests here even if the list is full", () => {
  const { next, news } = add(state({ entries: many(MAX_ENTRIES, 10_000) }), file({ entries: [entry(20_000, "New"), entry(10_000, "Desk")] }));
  assert.deepEqual([next.entries.length, next.entries[0], news], [MAX_ENTRIES, entry(10_000, "Desk"), ["a name for 1 test"]]);
});

test("undo takes back only the names it gave that are still the same", () => {
  const before = state({ entries: [entry(5, "Old"), entry(4), entry(3), entry(2), entry(1)] });
  const { next } = add(before, file({ entries: [entry(4, "Kitchen"), entry(3, "Office"), entry(2, "Attic")] }));
  // Since then, 5, 3 and 1 were named by hand, 2 was deleted, and all was read from storage again.
  const names: Record<number, string> = { 5: "Newer", 4: "Kitchen", 3: "Study", 1: "Cellar" };
  const now = { ...next, entries: [5, 4, 3, 1].map((at) => decode(encode(entry(at, names[at]), true))!) };
  assert.deepEqual(takeBack(now, before, next).entries, [entry(5, "Newer"), entry(4), entry(3, "Study"), entry(1, "Cellar")]);
});

test("the mark for mobile data survives a backup, can be taken back, and is left out if there is none", () => {
  const f = file({ entries: [entry(3), entry(2), entry(1)], mobile: new Set([1, 3, 77]) });
  assert.deepEqual(JSON.parse(f).mobile, [3, 1]);
  assert.equal("mobile" in JSON.parse(file({ entries: [entry(1)], mobile: new Set() })), false);
  const before = state({ entries: [entry(1)], mobile: new Set() });
  const { next } = add(before, f);
  assert.deepEqual([...next.mobile!], [3], "what is here already keeps its own");
  assert.deepEqual([...takeBack({ ...next, mobile: new Set([3, 1]) }, before, next).mobile!], [1]);
  assert.deepEqual([...add(state(), f).next.mobile!].sort(), [1, 3], "also where there were none");
  assert.equal(add(state(), file({ entries: [entry(1)] })).next.mobile, undefined, "a file from before there were any");
  assert.equal(restore(f.replace("[3,1]", '"x"'), [])!.mobile, undefined);
});
