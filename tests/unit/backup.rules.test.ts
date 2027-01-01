// The promises of web/backup.ts: what a backup holds, what restoring adds, what it says, and what undo takes back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, MAX_FILE, restore, type Restored, restoredText, type Saved, takeBack, toBackup } from "../../web/backup.ts";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Found, Hour, Outage } from "../../web/finder.ts";
import type { Plan } from "../../web/plan.ts";
import { type Entry, MAX_ENTRIES } from "../../web/record.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, name?: string): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null }, ...(name && { name }) });
const watch = (start: number, more: Partial<Watch> = {}): Watch => ({ start, end: start + 100, pings: 5, usual: 9, paused: 0, drops: [], ...more });
const hour = (at: number, more: Partial<Hour> = {}): Hour => ({ at, watched: 1000, rounds: 10, lost: 1, router: 10, provider: 9, vpn: 0, routerPing: 2, internetPing: 12, ...more });
const outage = (start: number, end: number): Outage => ({ start, end, fault: "line" });
const finder = (id: string, made: number, more: Partial<Found> = {}): Found => ({ id, made, outages: [], hours: [hour(1)], ...more });
const saved = (more: Partial<Saved> = {}): Saved => ({ entries: [], plan: { download: 0, upload: 0 }, crowded: new Set(), watches: [], found: null, ...more });
const read = (s: Saved, mine: Entry[] = []): Restored => {
  const r = restore(toBackup(s), mine);
  assert.ok(r, "the page's own backup was refused");
  return r;
};
const blank: Restored = { entries: [], plan: { download: 0, upload: 0 }, crowded: [], hidden: [], shared: [], watches: [], found: null, added: 0, known: 0, unreadable: 0, dropped: 0 };
/** `n` tests, newest first, ending at time 1. */
const many = (n: number) => Array.from({ length: n }, (_, i) => entry(n - i));
const times = (es: Entry[]) => es.map((e) => e.at);

// What a backup holds.

test("a backup names the site and its version, and leaves out finder results if there are none", () => {
  const file = JSON.parse(toBackup(saved({ entries: [entry(2), entry(1)], plan: { download: 100, upload: 10 } })));
  assert.deepEqual([file.app, file.version, file.plan, file.tests.length], ["speedtest", 1, { download: 100, upload: 10 }, 2]);
  assert.equal("finder" in file, false);
});

test("a backup marks only busy tests that are in it", () => {
  const file = JSON.parse(toBackup(saved({ entries: [entry(3), entry(2), entry(1)], crowded: new Set([1, 3, 77]) })));
  assert.deepEqual(file.crowded.toSorted(), [1, 3]);
});

test("a backup of an open drop monitor session carries the unfinished dropout as far as it was seen", () => {
  const r = read(saved({ watches: [watch(5, { since: 50 })] }));
  assert.deepEqual(r.watches, [watch(5, { drops: [{ kind: "dropout", start: 50, end: 105 }] })]);
});

test("the fullest history, with the longest names, is within the size limit for files", () => {
  const long = { median: 1234.56, min: 1111.11, max: 9999.99, jitter: 1234.56, spikes: 100, count: 100 };
  const now = 1_800_000_000_000;
  const entries = Array.from({ length: MAX_ENTRIES }, (_, i): Entry => ({
    at: now - i * 1000, name: "🏠".repeat(30), result: { ping: long, download: 12345.67, upload: 12345.67, downloadPing: long, uploadPing: long },
  }));
  const drops = Array.from({ length: 300 }, (_, i): Drop => ({ kind: "spike", start: now + i * 1000, end: now + i * 1000 + 999, worst: 999 }));
  const steps = [[1800, 100, 100], [1800, 100, 100], [1800, 100, 100]];
  const names = { skipped: 100, services: Array.from({ length: 4 }, () => [1800, 100, 12.34, 123.45]) };
  const text = toBackup(saved({
    entries, crowded: new Set(times(entries)),
    watches: Array.from({ length: 20 }, (_, i) => watch(now - i * 1e6, { drops })),
    found: finder("a".repeat(64), now, {
      outages: Array.from({ length: 2000 }, (_, i) => ({ ...outage(now + i * 1000, now + i * 1000 + 500), offline: true, vpn: true })),
      hours: Array.from({ length: 24 * 91 }, (_, i) => hour(now + i * 3_600_000, { watched: 3_600_000, rounds: 1800, router: 1800, provider: 1800, providerPing: 12.34, steps, names, use: [3600, 1234.5, 1234.5, 3600, 3600, 100, 100, 100] })),
      // Newer finders have name lookups, the home's use and speed tests too.
      tests: Array.from({ length: 2 * 24 * 91 }, (_, i) => ({
        at: now + i * 1_800_000, down: 12345.67, up: 12345.67, ping: 12.34, jitter: 12.34, downPing: 123.45, upPing: 123.45,
        data: 12_345_678_901, home: "unknown" as const, low: true, again: true, crowded: true, port: 10_000,
      })),
    }),
  }));
  const size = Buffer.byteLength(text);
  assert.ok(size <= MAX_FILE, `${size} bytes is over ${MAX_FILE}`);
});

// Which files are taken.

for (const [what, text] of [
  ["a version written as text", '{"app":"speedtest","version":"1","tests":[]}'],
  ["no version", '{"app":"speedtest","tests":[]}'],
  ["no tests", '{"app":"speedtest","version":1}'],
  ["the finder's own file", '{"app":"speedtest-finder","version":1,"tests":[]}'],
  ["a backup that was cut short", toBackup(saved({ entries: [entry(1)] })).slice(0, -1)],
] as const)
  test(`a file with ${what} isn't a backup`, () => assert.equal(restore(text, [entry(1)]), null));

test("a backup from before drop logs, busy marks and the finder still opens", () => {
  const { app, version, plan, tests } = JSON.parse(toBackup(saved({ entries: [entry(2, "Desk")], plan: { download: 50, upload: 5 } })));
  assert.deepEqual(restore(JSON.stringify({ app, version, plan, tests }), []), { ...blank, entries: [entry(2, "Desk")], plan: { download: 50, upload: 5 }, added: 1 });
});

test("a backup without a plan has zeros for it", () => {
  assert.deepEqual(restore('{"app":"speedtest","version":1,"tests":[]}', []), blank);
});

test("a backup without tests still brings its plan", () => {
  const r = read(saved({ plan: { download: 100, upload: 0 } }), [entry(4)]);
  const { next, news } = combine(saved({ entries: [entry(4)] }), r);
  assert.deepEqual([next.entries, next.plan], [[entry(4)], { download: 100, upload: 0 }]);
  assert.equal(restoredText(r, news), "Added plan speeds.");
});

// Which tests are added.

test("tests out of order in a file end up newest first among those here", () => {
  const r = read(saved({ entries: [entry(1), entry(100), entry(20)] }), [entry(50), entry(3)]);
  assert.deepEqual(times(r.entries), [100, 50, 20, 3, 1]);
});

test("a test that is in the file twice is added once", () => {
  const r = read(saved({ entries: [entry(7, "First"), entry(7, "Second"), entry(6)] }));
  assert.deepEqual([r.entries, r.added], [[entry(7, "First"), entry(6)], 2]);
});

test("added, known and unreadable tests are each counted", () => {
  const file = JSON.parse(toBackup(saved({ entries: [entry(9), entry(8), entry(7), entry(3), entry(2)] })));
  file.tests.splice(1, 0, "1_zz_broken");
  const r = restore(JSON.stringify(file), [entry(3), entry(2)])!;
  assert.deepEqual([r.added, r.known, r.unreadable, r.dropped], [3, 2, 1, 0]);
});

for (const { room, added, dropped } of [
  { room: 4, added: 3, dropped: 0 }, { room: 3, added: 3, dropped: 0 }, { room: 2, added: 2, dropped: 1 }, { room: 0, added: 0, dropped: 3 },
])
  test(`with room for ${room}, 3 tests from a file give ${added} added and ${dropped} that didn't fit`, () => {
    const mine = many(MAX_ENTRIES - room);
    const r = read(saved({ entries: [entry(90_001), entry(90_003), entry(90_002)] }), mine);
    assert.deepEqual([r.added, r.dropped, r.entries.length], [added, dropped, mine.length + added]);
    assert.deepEqual(times(r.entries.slice(0, added)), [90_003, 90_002, 90_001].slice(0, added), "the newest should be the ones that fit");
  });

test("tests already here take no room and never count as not fitting", () => {
  const mine = many(MAX_ENTRIES);
  const r = read(saved({ entries: [entry(5), entry(4)] }), mine);
  assert.deepEqual([r.added, r.known, r.dropped], [0, 2, 0]);
});

test("a history over the limit is not cut by restoring", () => {
  const mine = many(MAX_ENTRIES + 2);
  const r = read(saved({ entries: [1, 2, 3, 4, 5].map((n) => entry(90_000 + n)) }), mine);
  assert.deepEqual([r.entries.length, r.added, r.dropped], [MAX_ENTRIES + 2, 0, 5]);
});

test("looking at a backup leaves the lists here as they were", () => {
  const have = saved({ entries: [entry(5), entry(2)], crowded: new Set([5]), watches: [watch(5)], found: finder("a", 5) });
  const copy = structuredClone(have);
  combine(have, read(saved({ entries: [entry(9), entry(3)], crowded: new Set([3]), watches: [watch(9)], found: finder("a", 9, { hours: [hour(8)] }) }), have.entries));
  assert.deepEqual(have, copy);
});

// What the visitor reads.

for (const { r, news, added = true, says } of [
  { r: null, news: [], says: "That file isn't a backup from this site, or it's damaged. Nothing was changed." },
  { r: {}, news: [], says: "Nothing new to add." },
  { r: {}, news: ["2 tests", "plan speeds"], added: false, says: "Ready to add: 2 tests and plan speeds." },
  { r: {}, news: ["1 test", "1 drop monitor session", "plan speeds"], says: "Added 1 test, 1 drop monitor session and plan speeds." },
  { r: { known: 2 }, news: [], says: "Nothing new to add. 2 tests are already here." },
  { r: { unreadable: 1 }, news: [], says: "Nothing new to add. 1 test couldn't be read." },
  { r: { dropped: 2 }, news: [], says: "Nothing new to add. 2 tests didn't fit: this page keeps up to 5,000." },
  { r: { known: 1, unreadable: 1000, dropped: 1 }, news: ["999 tests"], says: "Added 999 tests. 1 test is already here. 1,000 tests couldn't be read. 1 test didn't fit: this page keeps up to 5,000." },
] as { r: Partial<Restored> | null; news: string[]; added?: boolean; says: string }[])
  test(`says "${says}"${added ? "" : " before adding"}`, () => assert.equal(restoredText(r && { ...blank, ...r }, news, added), says));

for (const [n, says] of [[1, "1 test"], [1000, "1,000 tests"]] as const)
  test(`news of ${n} added reads "${says}"`, () => {
    assert.deepEqual(combine(saved(), read(saved({ entries: many(n) }))).news, [says]);
  });

// Putting it together with what is here.

for (const { here, file, kept, isNew } of [
  { here: [0, 0], file: [0, 20], kept: [0, 20], isNew: true },
  { here: [0, 7], file: [100, 20], kept: [0, 7], isNew: false },
  { here: [0, 0], file: [0, 0], kept: [0, 0], isNew: false },
])
  test(`plan ${here.join("/")} here and ${file.join("/")} in the file gives ${kept.join("/")}`, () => {
    const plan = ([download, upload]: number[]): Plan => ({ download: download!, upload: upload! });
    const { next, news } = combine(saved({ plan: plan(here) }), read(saved({ plan: plan(file) })));
    assert.deepEqual([next.plan, news], [plan(kept), isNew ? ["plan speeds"] : []]);
  });

test("busy marks come along for tests that were added, not for those that didn't fit", () => {
  const have = saved({ entries: many(MAX_ENTRIES - 1), crowded: new Set([4]) });
  const { next } = combine(have, read(saved({ entries: [entry(90_002), entry(90_001)], crowded: new Set([90_002, 90_001]) }), have.entries));
  assert.deepEqual([...next.crowded].toSorted((a, b) => a - b), [4, 90_002]);
});

test("a drop monitor session that is already here keeps its own data and isn't news", () => {
  const mine = watch(10, { pings: 500 });
  const { next, news } = combine(saved({ watches: [mine] }), read(saved({ watches: [watch(10), watch(8)] })));
  assert.deepEqual([next.watches, news], [[mine, watch(8)], ["1 drop monitor session"]]);
});

test("only sessions that fit are counted, and the newest of them are taken", () => {
  const mine = Array.from({ length: 19 }, (_, i) => watch(100 - i));
  const { next, news } = combine(saved({ watches: mine }), read(saved({ watches: [watch(7), watch(6)] })));
  assert.deepEqual([next.watches, news], [[...mine, watch(7)], ["1 drop monitor session"]]);
});

test("a newer backup of the same finder adds its hours and corrects the shared outage", () => {
  const have = saved({ found: finder("a", 5, { outages: [outage(1, 2)], hours: [hour(1)] }) });
  const { next, news } = combine(have, read(saved({ found: finder("a", 9, { outages: [outage(1, 4)], hours: [hour(2)] }) })));
  assert.deepEqual([next.found, news], [finder("a", 9, { outages: [outage(1, 4)], hours: [hour(1), hour(2)] }), ["problem finder results"]]);
});

test("an older backup of the same finder with nothing more in it isn't news", () => {
  const have = saved({ found: finder("a", 9, { outages: [outage(1, 4)], hours: [hour(1), hour(2)] }) });
  const { next, news } = combine(have, read(saved({ found: finder("a", 5, { outages: [outage(1, 2)] }) })));
  assert.equal(next.found, have.found);
  assert.deepEqual(news, []);
});

test("restoring one's own backup isn't news when the provider never answered the finder's pings", () => {
  // The finder leaves providerPing out of its file when there is none (omitempty in watch.go).
  const have = saved({ found: finder("a", 9, { hours: [hour(1, { provider: 0, steps: [[10, 0, 0], [10, 10, 0], [10, 1, 0]] })] }) });
  assert.deepEqual(combine(have, read(have)).news, []);
});

test("what is left out of a backup is said, and nothing is if all of it is here", () => {
  const mine = Array.from({ length: 19 }, (_, i) => watch(100 - i));
  const have = saved({ watches: mine, found: finder("a", 5) });
  const r = read(saved({ watches: [mine[0]!, watch(7), watch(6), watch(5)], found: finder("b", 9) }));
  const { next, news, left } = combine(have, r);
  assert.equal(next.found, have.found);
  assert.equal(restoredText(r, news, true, left),
    "Added 1 drop monitor session. 2 drop monitor sessions didn't fit. Its problem finder results weren't added, because the ones here are from another finder.");
  assert.deepEqual(combine(have, read(have)).left, []);
  assert.deepEqual(combine(saved(), r).left, []);
});

// Taking it back.

test("undo leaves a plan that was changed after restoring", () => {
  const before = saved();
  const { next } = combine(before, read(saved({ plan: { download: 100, upload: 10 } })));
  for (const plan of [{ download: 100, upload: 20 }, { download: 200, upload: 10 }])
    assert.deepEqual(takeBack({ ...next, plan }, before, next).plan, plan, JSON.stringify(plan));
});

test("a file puts no busy mark on a test already here, and undo leaves the marks that were", () => {
  const before = saved({ entries: [entry(3), entry(2)], crowded: new Set([2]) });
  const { next } = combine(before, read(saved({ entries: [entry(3), entry(2)], crowded: new Set([3, 2]) }), before.entries));
  assert.deepEqual([...next.crowded], [2]);
  assert.deepEqual(takeBack(next, before, next), before);
});

test("undo keeps finder results opened after restoring", () => {
  const before = saved({ found: finder("a", 1) });
  const { next } = combine(before, read(saved({ found: finder("a", 5, { hours: [hour(2)] }) })));
  const later = finder("b", 9);
  assert.deepEqual(takeBack({ ...next, found: later }, before, next).found, later);
  assert.equal(takeBack(next, before, next).found, before.found);
});

test("undo doesn't bring back what was deleted after restoring", () => {
  const before = saved({ entries: [entry(4), entry(2)], watches: [watch(4), watch(2)] });
  const { next } = combine(before, read(saved({ entries: [entry(3)], watches: [watch(3)] }), before.entries));
  const now = { ...next, entries: next.entries.filter((e) => e.at !== 4), watches: next.watches.filter((w) => w.start !== 2) };
  const back = takeBack(now, before, next);
  assert.deepEqual([back.entries, back.watches], [[entry(2)], [watch(4)]]);
});
