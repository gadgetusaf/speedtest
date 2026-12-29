import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { byHour, days, hourName, partOf, quarter, slowTimes } from "../../web/hours.ts";
import type { Entry } from "../../web/record.ts";
import { PERIODS, slowest, summarize, within } from "../../web/report.ts";

// Clock texts follow the device; pin its zone and language for this file.
const oldZone = process.env.TZ;
const oldClock = Date.prototype.toLocaleTimeString;
const setZone = (tz: string | undefined) => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
};
before(() => {
  setZone("UTC");
  Date.prototype.toLocaleTimeString = function (this: Date, locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    return oldClock.call(this, locale ?? "en-US", options).replace(/\s/g, " ");
  };
});
after(() => {
  setZone(oldZone);
  Date.prototype.toLocaleTimeString = oldClock;
});
function inZone<T>(tz: string, run: () => T): T {
  const was = process.env.TZ;
  setZone(tz);
  try {
    return run();
  } finally {
    setZone(was);
  }
}

const NONE = new Set<number>();
const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download = 100, upload = 20): Entry => ({ at, result: { ping, download, upload, downloadPing: null, uploadPing: null } });
/** A test in June 2026, by the device's clock. */
const june = (day: number, hour: number, download = 100, upload = 20, minute = 0) => entry(new Date(2026, 5, day, hour, minute).getTime(), download, upload);
/** One test a day at this hour, with these downloads. */
const daily = (hour: number, downloads: number[], uploads: number[] = []) => downloads.map((d, i) => june(i + 1, hour, d, uploads[i] ?? 20));
const say = (es: Entry[]) => slowTimes(es, NONE);
const THIN = {
  enough: false, brief: "",
  text: "Not enough tests to compare times of day yet. It takes 3 tests on at least 2 days in two parts of the day, such as mornings and evenings.",
};

// The parts of the day.
for (const [part, first, last] of [["Nights", 0, 5], ["Mornings", 6, 11], ["Afternoons", 12, 17], ["Evenings", 18, 23]] as const) {
  test(`${part} run from ${first}:00 to ${last}:59`, () => {
    assert.equal(partOf(june(1, first).at), part, `${first}:00`);
    assert.equal(partOf(new Date(2026, 5, 1, last, 59, 59, 999).getTime()), part, `${last}:59:59.999`);
  });
}
for (const [slow, hours, hour] of [["Nights", "12 AM to 6 AM", 2], ["Mornings", "6 AM to 12 PM", 8], ["Afternoons", "12 PM to 6 PM", 14], ["Evenings", "6 PM to 12 AM", 20]] as const) {
  test(`slow ${slow.toLowerCase()} are explained as ${hours}`, () => {
    const [fast, other] = slow === "Mornings" ? [20, "evenings"] : [8, "mornings"];
    const s = say([...daily(hour, [50, 50, 50]), ...daily(fast, [100, 100, 100])]);
    assert.equal(s.text, `${slow} (${hours}) have 50% slower download than ${other}: usually 50.0 Mbps, not 100. Upload is about the same.`);
  });
}
test("hours are named by the clock's whole hours", () => {
  assert.deepEqual([0, 1, 12, 23].map(hourName), ["12 AM", "1 AM", "12 PM", "11 PM"]);
});

// The chart's 24 hours.
test("a history without tests still gives 24 empty hours", () => {
  assert.deepEqual(byHour([]), Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0, download: 0, upload: 0 })));
});
test("an hour shows its own medians, with an even number of tests halved between the middle two", () => {
  const h = byHour(daily(13, [10, 400, 100, 200], [9, 1, 4, 2]))[13];
  assert.deepEqual(h, { hour: 13, count: 4, download: 150, upload: 3 });
});
test("each test falls in the hour it was made, from midnight to 11 PM", () => {
  const h = byHour([june(1, 0, 70), june(1, 9, 100, 20, 59), june(1, 10, 300), june(1, 23, 80, 20, 59)]);
  assert.deepEqual(h.filter((x) => x.count).map((x) => [x.hour, x.download]), [[0, 70], [9, 100], [10, 300], [23, 80]]);
});
test("hours follow this device's clock, also in a zone half an hour off", () => {
  const e = entry(Date.UTC(2026, 5, 1, 20, 45));
  const busy = (tz: string) => inZone(tz, () => byHour([e]).filter((h) => h.count).map((h) => h.hour));
  assert.deepEqual([busy("UTC"), busy("Asia/Kolkata"), busy("America/New_York")], [[20], [2], [16]]);
});
test("the hour that repeats when summer time ends is one hour in the chart", () => {
  inZone("America/New_York", () => {
    const h = byHour([entry(Date.UTC(2026, 10, 1, 5, 30), 100), entry(Date.UTC(2026, 10, 1, 6, 30), 300)]);
    assert.deepEqual([h[1]!.count, h[1]!.download, h[2]!.count], [2, 200, 0]);
  });
});

// Different days.
test("two tests around midnight are on two days, two in one day on one", () => {
  assert.equal(days([june(1, 23, 1, 1, 59), june(2, 0)]), 2, "around midnight");
  assert.equal(days([june(1, 0), june(1, 23, 1, 1, 59)]), 1, "same day");
});
test("the same date in another month or year is another day", () => {
  assert.equal(days([new Date(2026, 5, 1, 9), new Date(2026, 6, 1, 9), new Date(2025, 5, 1, 9)].map((d) => entry(d.getTime()))), 3);
});
test("days are counted by this device's clock, not UTC", () => {
  const es = [entry(Date.UTC(2026, 5, 1, 23)), entry(Date.UTC(2026, 5, 2, 1))];
  assert.deepEqual([inZone("UTC", () => days(es)), inZone("America/New_York", () => days(es))], [2, 1]);
});

// Quarters.
test("quarters sort speeds as numbers and leave the tests in their order", () => {
  const es = daily(9, [100, 9, 80, 1000, 20]);
  assert.deepEqual([0, 0.25, 0.75, 1].map((q) => quarter(es, "download", q)), [9, 20, 100, 1000]);
  assert.deepEqual(es.map((e) => e.result.download), [100, 9, 80, 1000, 20]);
});

// How much evidence is needed.
test("three tests on two days in two parts are just enough", () => {
  const part = (hour: number) => [june(1, hour), june(1, hour + 1), june(2, hour)];
  assert.deepEqual(say([...part(8), ...part(20)]), {
    enough: true, brief: "No slow time of day stands out",
    text: "No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, evenings.",
  });
});
test("two tests in one part are too few, whatever the other has", () => {
  assert.deepEqual(say([...daily(8, [100, 100]), ...daily(20, [10, 10, 10, 10, 10])]), THIN);
});
test("three tests on a single day are too few, though the other part has two days", () => {
  assert.deepEqual(say([june(1, 6), june(1, 7), june(1, 8), ...daily(20, [10, 10, 10])]), THIN);
});
test("one well tested part has nothing to be compared with", () => {
  assert.deepEqual(say(daily(8, [100, 100, 100, 100, 100, 100])), THIN);
});
test("a test left out for a busy server doesn't count towards the three", () => {
  const es = [...daily(8, [100, 100, 100]), ...daily(20, [50, 50, 50])];
  assert.equal(say(es).enough, true);
  assert.deepEqual(slowTimes(es, new Set([es[5]!.at])), THIN);
});
test("a part with too few tests is neither blamed nor listed", () => {
  const s = say([...daily(2, [1, 1]), ...daily(8, [100, 100, 100]), ...daily(20, [100, 100, 100])]);
  assert.equal(s.text, "No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, evenings.");
});

// The 20% limit.
test("a gap just under 20% is about the same", () => {
  assert.equal(say([...daily(8, [100, 100, 100]), ...daily(20, [80.1, 80.1, 80.1])]).brief, "No slow time of day stands out");
});
test("a gap just over 20% is a slow time", () => {
  assert.equal(say([...daily(8, [100, 100, 100]), ...daily(20, [79.9, 79.9, 79.9])]).brief, "Evenings have 20% slower download than mornings");
});
test("a gap of exactly 20% is a slow time", () => {
  assert.equal(say([...daily(8, [100, 100, 100]), ...daily(20, [80, 80, 80])]).brief, "Evenings have 20% slower download than mornings");
});
test("the percentage is rounded to the nearest whole one", () => {
  const brief = (mbps: number) => say([...daily(8, [100, 100, 100]), ...daily(20, [mbps, mbps, mbps])]).brief;
  assert.equal(brief(66.6), "Evenings have 33% slower download than mornings", "33.4%");
  assert.equal(brief(66.4), "Evenings have 34% slower download than mornings", "33.6%");
});

// Most tests must agree.
test("a slow part whose better tests reach the fast part's usual speed varies too much", () => {
  const s = say([...daily(8, [500, 500, 500]), ...daily(20, [100, 100, 500])]);
  assert.equal(s.text, "No slow time of day stands out. Download varies too much to say. Upload is about the same. Compared: mornings, evenings.");
  assert.equal(say([...daily(8, [500, 500, 500]), ...daily(20, [100, 100, 499])]).brief, "Evenings have 80% slower download than mornings");
});
test("a fast part whose worse tests drop to the slow part's usual speed varies too much", () => {
  const brief = (low: number) => say([...daily(8, [low, low, 500, 500, 500]), ...daily(20, [300, 300, 300])]).brief;
  assert.equal(brief(300), "No slow time of day stands out", "as slow as the evenings");
  assert.equal(brief(301), "Evenings have 40% slower download than mornings", "just above the evenings");
});
test("one odd test among five doesn't hide a slow time", () => {
  const s = say([...daily(8, [500, 500, 500, 500, 5]), ...daily(20, [100, 100, 100, 100, 900])]);
  assert.equal(s.brief, "Evenings have 80% slower download than mornings");
});

// What it says.
test("the slowest part is set against the fastest, not a middle one", () => {
  const s = say([...daily(2, [900, 900, 900]), ...daily(8, [600, 600, 600]), ...daily(14, [450, 450, 450]), ...daily(20, [700, 700, 700])]);
  assert.equal(s.text, "Afternoons (12 PM to 6 PM) have 50% slower download than nights: usually 450 Mbps, not 900. Upload is about the same.");
});
test("a slow upload alone is the headline", () => {
  const s = say([...daily(8, [100, 100, 100], [8, 8, 8]), ...daily(20, [100, 100, 100], [2, 2, 2])]);
  assert.deepEqual(s, {
    enough: true, brief: "Evenings have 75% slower upload than mornings",
    text: "Download is about the same. Evenings (6 PM to 12 AM) have 75% slower upload than mornings: usually 2.0 Mbps, not 8.0.",
  });
});
test("download and upload can be slow at different times, and download is the headline", () => {
  const s = say([...daily(8, [2000, 2000, 2000], [10, 10, 10]), ...daily(20, [1200, 1200, 1200], [40, 40, 40])]);
  assert.deepEqual(s, {
    enough: true, brief: "Evenings have 40% slower download than mornings",
    text: "Evenings (6 PM to 12 AM) have 40% slower download than mornings: usually 1,200 Mbps, not 2,000. Mornings (6 AM to 12 PM) have 75% slower upload than evenings: usually 10.0 Mbps, not 40.0.",
  });
});
test("compared parts are listed in the order of the day, not of the tests or speeds", () => {
  const s = say([...daily(20, [95, 95, 95]), ...daily(14, [100, 100, 100]), ...daily(2, [98, 98, 98]), ...daily(8, [97, 97, 97])]);
  assert.match(s.text, / Compared: nights, mornings, afternoons, evenings\.$/);
});
test("a direction that never got through is the same all day, not a slow time", () => {
  const s = say([...daily(8, [0, 0, 0]), ...daily(20, [0, 0, 0])]);
  assert.equal(s.text, "No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, evenings.");
});

// The report's periods.
const NOW = Date.UTC(2026, 5, 30, 12);
const DAY = 86_400_000;
test("the report offers a week, a month and everything", () => {
  assert.deepEqual(PERIODS, [{ days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "All tests" }]);
});
for (const n of [7, 30]) {
  test(`the last ${n} days end at ${n} times 24 hours ago`, () => {
    const [inside, outside] = [entry(NOW - n * DAY + 1), entry(NOW - n * DAY - 1)];
    assert.deepEqual(within([inside, outside], n, NOW), [inside]);
  });
}
test("a period includes a test finished this very moment, but none from the future", () => {
  const [now, later] = [entry(NOW), entry(NOW + 1)];
  assert.deepEqual(within([later, now], 7, NOW), [now]);
});
test("all tests means all, even one the clock puts in the future", () => {
  const es = [entry(NOW + DAY), entry(NOW), entry(0)];
  assert.deepEqual(within(es, 0, NOW), es);
});

// The report's table.
test("a test at exactly 70% of the plan isn't under it, one just below is", () => {
  const low = (mbps: number) => summarize([entry(NOW, mbps)], { download: 500, upload: 0 })[0]!.low;
  assert.deepEqual([low(350), low(349.99)], [0, 1]);
});
test("upload is judged by its own plan and speeds, also without a download plan", () => {
  const es = [entry(1, 500, 10), entry(2, 400, 30), entry(3, 10, 40), entry(4, 300, 20)];
  assert.deepEqual(summarize(es, { download: 0, upload: 40 }), [
    { name: "Download", plan: 0, usual: 350, slowest: 10, low: null },
    { name: "Upload", plan: 40, usual: 25, slowest: 10, low: 2 },
  ]);
});
test("the slowest list has ten tests unless asked for fewer, slowest download first", () => {
  const es = [7, 12, 3, 9, 1, 11, 5, 2, 10, 4, 8, 6].map((d) => entry(d, d, 100 - d));
  const speeds = (list: Entry[]) => list.map((e) => e.result.download);
  assert.deepEqual(speeds(slowest(es)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(speeds(slowest(es, 5)), [1, 2, 3, 4, 5]);
});
test("listing the slowest leaves the history in its order", () => {
  const es = [entry(3, 300), entry(2, 100), entry(1, 200)];
  slowest(es);
  assert.deepEqual(es.map((e) => e.at), [3, 2, 1]);
});
