// Order, time and failure: clocks that jump, tests that arrive in any order, and
// verdicts and reports that change as the history does.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { byHour, days, hourName, partOf, quarter, slowTimes } from "../../web/hours.ts";
import { load, save, type Entry } from "../../web/record.ts";
import { PERIODS, slowest, summarize, within } from "../../web/report.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download: number, upload = 20): Entry => ({ at, result: { ping, download, upload, downloadPing: null, uploadPing: null } });
const utc = (iso: string) => {
  const t = Date.parse(`${iso}Z`);
  assert.ok(Number.isFinite(t), `bad time in the test itself: ${iso}`);
  return t;
};
const utcEntry = (iso: string, download = 100, upload = 20) => entry(utc(iso), download, upload);
/** In June 2026, by the UTC clock that tests have unless they set another. */
const local = (day: number, hour: number, download: number, upload = 20) => entry(Date.UTC(2026, 5, day, hour, 5), download, upload);
const none: ReadonlySet<number> = new Set();
const downs = (es: Entry[]) => es.map((e) => e.result.download);
const shuffled = <T>(xs: T[]) => xs.map((x, i) => [(i * 7 + 3) % 11, i, x] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
/** Hours that have tests, as "hour:count". */
const filled = (es: Entry[]) => byHour(es).filter((h) => h.count).map((h) => `${h.hour}:${h.count}`);
const NOT_ENOUGH = "Not enough tests to compare times of day yet. It takes 3 tests on at least 2 days in two parts of the day, such as mornings and evenings.";

const zoneBefore = process.env.TZ;
const zone = (name: string) => void (process.env.TZ = name);
const realTime = Date.prototype.toLocaleTimeString;
beforeEach(() => {
  zone("UTC");
  // The words for an hour depend on the reader's language, so it is fixed here.
  Date.prototype.toLocaleTimeString = function (this: Date, _: unknown, options?: Intl.DateTimeFormatOptions) {
    return realTime.call(this, "en-US", options).replace(/\s/g, " ");
  } as typeof realTime;
});
afterEach(() => {
  mock.timers.reset();
  Date.prototype.toLocaleTimeString = realTime;
  if (zoneBefore === undefined) delete process.env.TZ;
  else process.env.TZ = zoneBefore;
});

// Clocks that change

test("spring forward: the hour that never happened stays in the chart, empty", () => {
  zone("America/New_York");
  const es = ["05:10", "06:10", "06:50", "07:10"].map((t) => utcEntry(`2026-03-08T${t}`));
  assert.deepEqual(filled(es), ["0:1", "1:2", "3:1"]);
  assert.deepEqual(byHour(es)[2], { hour: 2, count: 0, download: 0, upload: 0 });
});

test("fall back: both runs of the repeated hour share one bar", () => {
  zone("America/New_York");
  const es = [utcEntry("2026-11-01T05:30", 100, 10), utcEntry("2026-11-01T06:30", 300, 30), utcEntry("2026-11-01T07:30", 900, 90)];
  assert.deepEqual(byHour(es).slice(1, 3), [{ hour: 1, count: 2, download: 200, upload: 20 }, { hour: 2, count: 1, download: 900, upload: 90 }]);
});

test("a half-hour clock change repeats part of an hour, not a whole one", () => {
  zone("Australia/Lord_Howe");
  // 1:45, then 1:45 again half an hour later, then 2:15.
  const es = ["14:45", "15:15", "15:45"].map((t) => utcEntry(`2026-04-04T${t}`));
  assert.deepEqual(filled(es), ["1:2", "2:1"]);
});

for (const [what, iso, part] of [
  ["the last minute of the short night", "2026-03-08T09:59", "Nights"],
  ["6 AM after the short night", "2026-03-08T10:00", "Mornings"],
  ["the last minute of the long night", "2026-11-01T10:59", "Nights"],
  ["6 AM after the long night", "2026-11-01T11:00", "Mornings"],
] as const) test(`mornings start at 6 on the wall clock: ${what}`, () => {
  zone("America/New_York");
  assert.equal(partOf(utc(iso)), part, iso);
});

test("a part of the day starts on time in a zone 5 hours 45 minutes ahead", () => {
  zone("Asia/Kathmandu");
  assert.deepEqual(["00:14", "00:15", "06:14", "06:15", "18:14", "18:15"].map((t) => partOf(utc(`2026-06-01T${t}`))),
    ["Nights", "Mornings", "Mornings", "Afternoons", "Evenings", "Nights"]);
});

test("a day of 25 hours is one day", () => {
  zone("America/New_York");
  assert.equal(days([utcEntry("2026-11-01T04:00"), utcEntry("2026-11-02T04:59")]), 1);
});

test("a day of 23 hours still ends at midnight", () => {
  zone("America/New_York");
  assert.equal(days([utcEntry("2026-03-08T05:00"), utcEntry("2026-03-09T04:00")]), 2);
});

test("a day that starts at 1 AM because midnight was skipped", () => {
  zone("America/Santiago");
  const es = [utcEntry("2026-09-06T03:59"), utcEntry("2026-09-06T04:00")];
  assert.deepEqual([filled(es), days(es), es.map((e) => partOf(e.at))], [["1:1", "23:1"], 2, ["Evenings", "Nights"]]);
});

test("the same day of the month in other months and years is another day", () => {
  assert.equal(days(["2025-06-01T09:00", "2026-06-01T09:00", "2026-07-01T09:00", "2026-07-01T21:00"].map((t) => utcEntry(t))), 3);
});

test("a night with a test on each side of midnight on New Year's Eve", () => {
  const es = [utcEntry("2026-12-31T23:59"), utcEntry("2027-01-01T00:00")];
  assert.deepEqual([days(es), es.map((e) => partOf(e.at)), filled(es)], [2, ["Evenings", "Nights"], ["0:1", "23:1"]]);
});

test("after travelling, saved tests move to the hours of the new clock", () => {
  zone("America/New_York");
  const es = [utcEntry("2026-06-01T13:05"), utcEntry("2026-06-01T23:05")];
  assert.deepEqual([filled(es), days(es)], [["9:1", "19:1"], 1]);
  zone("Asia/Tokyo");
  assert.deepEqual([filled(es), days(es)], [["8:1", "22:1"], 2]);
});

test("a slow time keeps its wall-clock name across a clock change", () => {
  zone("America/New_York");
  // 6:30 AM and 5:30 AM by the wall clock, two days before the change and two after.
  const es = ["2026-03-06T11:30", "2026-03-07T11:30", "2026-03-08T10:30", "2026-03-09T10:30"].map((t) => utcEntry(t, 500))
    .concat(["2026-03-06T10:30", "2026-03-07T10:30", "2026-03-08T09:30", "2026-03-09T09:30"].map((t) => utcEntry(t, 200)));
  assert.equal(slowTimes(es, none).text, "Nights (12 AM to 6 AM) have 60% slower download than mornings: usually 200 Mbps, not 500. Upload is about the same.");
});

test("hours have the same 24 names on the day the clock changes", () => {
  zone("America/New_York");
  const names = Array.from({ length: 24 }, (_, h) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`);
  for (const now of ["2026-03-08T12:00", "2026-11-01T12:00"]) {
    mock.timers.enable({ apis: ["Date"], now: utc(now) });
    assert.deepEqual(Array.from({ length: 24 }, (_, h) => hourName(h)), names, now);
    mock.timers.reset();
  }
});

// Tests arriving, leaving and repeating

const slowEvenings = [1, 2, 3].flatMap((d) => [local(d, 9, 500 + d), local(d, 20, 300 + d)]);

test("the verdict doesn't depend on the order tests were saved in", () => {
  const want = "Evenings (6 PM to 12 AM) have 40% slower download than mornings: usually 302 Mbps, not 502. Upload is about the same.";
  for (const [how, es] of Object.entries({ "oldest first": slowEvenings, "newest first": slowEvenings.toReversed(), shuffled: shuffled(slowEvenings) }))
    assert.equal(slowTimes(es, none).text, want, how);
});

test("an hour's typical speeds don't depend on the order of its tests", () => {
  const es = [local(1, 9, 9, 100), local(2, 9, 100, 9), local(3, 9, 1000, 10), local(4, 9, 20, 1000)];
  for (const [how, list] of Object.entries({ forwards: es, backwards: es.toReversed(), shuffled: shuffled(es) }))
    assert.deepEqual(byHour(list)[9], { hour: 9, count: 4, download: 60, upload: 55 }, how);
});

test("the verdict appears with the test that completes the evidence, not before", () => {
  const seen = slowEvenings.map((_, i) => slowTimes(slowEvenings.slice(0, i + 1), none));
  assert.deepEqual(seen.map((s) => s.enough), [false, false, false, false, false, true]);
  for (const [i, s] of seen.slice(0, 5).entries()) assert.deepEqual(s, { enough: false, brief: "", text: NOT_ENOUGH }, `after ${i + 1} tests`);
  assert.equal(seen[5]!.brief, "Evenings have 40% slower download than mornings");
});

test("many tests in one evening count only once there's another evening", () => {
  const es = [1, 2, 3].map((d) => local(d, 9, 500)).concat([18, 19, 20, 21, 22, 23].map((h) => local(1, h, 100)));
  assert.equal(slowTimes(es, none).text, NOT_ENOUGH);
  assert.equal(slowTimes([local(2, 18, 100), ...es], none).brief, "Evenings have 80% slower download than mornings");
});

test("deleting a test takes the verdict back, and undoing it brings it back", () => {
  const before = slowTimes(slowEvenings, none);
  assert.equal(slowTimes(slowEvenings.slice(1), none).text, NOT_ENOUGH);
  assert.equal(before.enough, true);
  assert.deepEqual(slowTimes([...slowEvenings.slice(1), slowEvenings[0]!], none), before);
});

test("a test marked as crowded later on counts no more, even for the days", () => {
  // Three evening tests are left, but all on one day.
  const es = [1, 2, 3].map((d) => local(d, 9, 500)).concat(local(1, 18, 100), local(1, 19, 100), local(1, 20, 100), local(2, 20, 100));
  const crowded = new Set<number>();
  assert.equal(slowTimes(es, crowded).brief, "Evenings have 80% slower download than mornings");
  crowded.add(es.at(-1)!.at);
  assert.equal(slowTimes(es, crowded).text, NOT_ENOUGH);
  crowded.clear();
  assert.equal(slowTimes(es, crowded).enough, true);
});

test("evenings that got fixed halfway are too mixed to call slow", () => {
  const mornings = [1, 2, 3, 4, 5].map((d) => local(d, 9, 500));
  const evenings = [100, 100, 100, 500, 500].map((mbps, i) => local(i + 1, 20, mbps));
  assert.equal(slowTimes([...mornings, ...evenings], none).text,
    "No slow time of day stands out. Download varies too much to say. Upload is about the same. Compared: mornings, evenings.");
});

test("mornings with too few good tests can't show that evenings are slow", () => {
  // The typical morning is fast, but a quarter of them are as slow as the evenings.
  const es = [100, 100, 500, 500, 500].map((mbps, i) => local(i + 1, 9, mbps)).concat([1, 2, 3].map((d) => local(d, 20, 100)));
  assert.equal(slowTimes(es, none).brief, "No slow time of day stands out");
  assert.match(slowTimes(es, none).text, /Download varies too much to say\./);
});

test("one evening test that broke off doesn't make evenings slow", () => {
  const es = [1, 2, 3, 4].flatMap((d) => [local(d, 9, 500), local(d, 20, d === 2 ? 0 : 500, d === 2 ? 0 : 20)]);
  assert.equal(slowTimes(es, none).text, "No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, evenings.");
});

test("evenings with no connection at all are 100% slower", () => {
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 500), local(d, 20, 0)]);
  assert.equal(slowTimes(es, none).brief, "Evenings have 100% slower download than mornings");
});

test("a connection that is always down has no slow time, and no NaN", () => {
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 0, 0), local(d, 20, 0, 0)]);
  assert.equal(slowTimes(es, none).text, "No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, evenings.");
});

test("the parts compared are listed by the clock, whichever came first", () => {
  const es = [20, 14, 2, 9].flatMap((h) => [1, 2, 3].map((d) => local(d, h, 480 + h)));
  assert.match(slowTimes(es, none).text, / Compared: nights, mornings, afternoons, evenings\.$/);
});

test("a part of the day still short of tests is left out, however slow", () => {
  const es = [...slowEvenings, local(4, 2, 50), local(5, 2, 50)];
  assert.equal(slowTimes(es, none).brief, "Evenings have 40% slower download than mornings");
  assert.equal(slowTimes([...es, local(6, 2, 50)], none).brief, "Nights have 90% slower download than mornings");
});

test("each slow part of the day says when it starts and ends", () => {
  const ranges = [[2, "Nights (12 AM to 6 AM)"], [9, "Mornings (6 AM to 12 PM)"], [14, "Afternoons (12 PM to 6 PM)"], [20, "Evenings (6 PM to 12 AM)"]] as const;
  for (const [slow, words] of ranges) {
    const es = ranges.flatMap(([h]) => [1, 2, 3].map((d) => local(d, h, h === slow ? 100 : 500)));
    assert.equal(slowTimes(es, none).text.split(" have ")[0], words);
  }
});

test("when only upload slows down, the summary is about upload", () => {
  const s = slowTimes([1, 2, 3].flatMap((d) => [local(d, 9, 500, 40), local(d, 20, 500, 10)]), none);
  assert.equal(s.brief, "Evenings have 75% slower upload than mornings");
  assert.equal(s.text, "Download is about the same. Evenings (6 PM to 12 AM) have 75% slower upload than mornings: usually 10.0 Mbps, not 40.0.");
});

test("download and upload can each be slow at another time", () => {
  const s = slowTimes([1, 2, 3].flatMap((d) => [local(d, 9, 500, 10), local(d, 20, 250, 40)]), none);
  assert.equal(s.brief, "Evenings have 50% slower download than mornings");
  assert.equal(s.text, "Evenings (6 PM to 12 AM) have 50% slower download than mornings: usually 250 Mbps, not 500. "
    + "Mornings (6 AM to 12 PM) have 75% slower upload than evenings: usually 10.0 Mbps, not 40.0.");
});

test("a gap of exactly 20% is a slow time", () => {
  // docs/wave-6.md promises "a gap of 20% or more".
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 500), local(d, 20, 400)]);
  assert.equal(slowTimes(es, none).brief, "Evenings have 20% slower download than mornings");
});

test("the verdict and the chart are the same after a reload", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  const es = slowEvenings.map((e) => entry(e.at, e.result.download + 0.25, 18.75));
  assert.equal(save(store, es), true);
  const back = load(store);
  assert.equal(slowTimes(back, none).text, "Evenings (6 PM to 12 AM) have 40% slower download than mornings: usually 302 Mbps, not 502. Upload is about the same.");
  assert.deepEqual(byHour(back)[20], { hour: 20, count: 3, download: 302.25, upload: 18.75 });
});

test("reading the history never reorders it", () => {
  const es = Object.freeze(shuffled(slowEvenings)) as Entry[];
  const order = downs(es);
  const uses: Record<string, () => unknown> = {
    byHour: () => byHour(es), slowTimes: () => slowTimes(es, none), quarter: () => quarter(es, "download", 0.75),
    slowest: () => slowest(es), summarize: () => summarize(es, { download: 500, upload: 20 }),
  };
  for (const [name, use] of Object.entries(uses)) {
    const first = use();
    assert.deepEqual(use(), first, `${name}, the second time`);
    assert.deepEqual(downs(es), order, name);
  }
});

// The report

const DAY = 86_400_000;
const NOW = utc("2026-06-30T12:00");

test("a report leaves out tests that finish after it was opened", () => {
  const es = [entry(NOW + 1, 1), entry(NOW, 2), entry(NOW - 1, 3)];
  for (const days of [7, 30]) assert.deepEqual(downs(within(es, days, NOW)), [2, 3], `last ${days} days`);
});

test("a test drops out of the last 7 days as time passes, and a new one comes in", () => {
  const es = [entry(NOW + 5000, 1), entry(NOW - 3 * DAY, 2), entry(NOW - 7 * DAY + 1000, 3)];
  assert.deepEqual([0, 2000, 5000].map((later) => downs(within(es, 7, NOW + later))), [[2, 3], [2], [1, 2]]);
});

test("tests from before the clock was set back are only under All tests", () => {
  const es = [entry(NOW + 40 * DAY, 1), entry(NOW - DAY, 2)];
  assert.deepEqual(PERIODS.map((p) => [p.name, downs(within(es, p.days, NOW))]), [["Last 7 days", [2]], ["Last 30 days", [2]], ["All tests", [1, 2]]]);
});

test("switching the period there and back shows the same tests, newest first", () => {
  const es = [1, 6, 8, 29, 31, 400].map((ago) => entry(NOW - ago * DAY, ago));
  assert.deepEqual([7, 30, 0, 30, 7].map((d) => downs(within(es, d, NOW))), [[1, 6], [1, 6, 8, 29], [1, 6, 8, 29, 31, 400], [1, 6, 8, 29], [1, 6]]);
});

test("a period too short for a verdict says so, though all tests have one", () => {
  const now = Date.UTC(2026, 5, 9, 12); // the evenings of June 1 and 2 are over 7 days ago
  assert.equal(slowTimes(within(slowEvenings, 7, now), none).text, NOT_ENOUGH);
  assert.equal(slowTimes(within(slowEvenings, 30, now), none).brief, "Evenings have 40% slower download than mornings");
});

test("equally slow downloads stay newest first, and the list stops at 10", () => {
  const es = Array.from({ length: 12 }, (_, i) => entry(NOW - i * DAY, i === 0 ? 900 : i === 6 ? 5 : 50));
  assert.deepEqual(slowest(es).map((e) => (NOW - e.at) / DAY), [6, 1, 2, 3, 4, 5, 7, 8, 9, 10]);
});

test("a plan entered, changed and removed while the report is open", () => {
  const es = [300, 349, 350, 500].map((mbps, i) => entry(NOW - i, mbps, mbps / 10));
  const low = [{ download: 0, upload: 0 }, { download: 500, upload: 0 }, { download: 1000, upload: 50 }, { download: 0, upload: 0 }]
    .map((plan) => summarize(es, plan).map((l) => l.low));
  assert.deepEqual(low, [[null, null], [2, null], [4, 2], [null, null]]);
});

test("a test that broke off is the slowest and counts as under the plan", () => {
  const es = [entry(NOW, 480, 19), entry(NOW - 1, 0, 18), entry(NOW - 2, 500, 0)];
  assert.deepEqual(summarize(es, { download: 500, upload: 20 }), [
    { name: "Download", plan: 500, usual: 480, slowest: 0, low: 1 },
    { name: "Upload", plan: 20, usual: 18, slowest: 0, low: 1 },
  ]);
});
