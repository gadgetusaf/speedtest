import assert from "node:assert/strict";
import { test } from "node:test";
import type { Entry } from "../../web/record.ts";
import { monthName, trend } from "../../web/trends.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const none = new Set<number>();
const NOT_ENOUGH = "Not enough tests to compare months yet. It takes 10 tests on at least 5 days in each of two months, at the same time of day, such as evenings.";

/** One test at a local time; `n` keeps times apart. */
const one = (y: number, m: number, day: number, hour: number, minute: number, n: number, download: number, upload = 20, name = ""): Entry =>
  ({ at: new Date(y, m - 1, day, hour, minute, n).getTime(), result: { ping, download, upload, downloadPing: null, uploadPing: null }, ...(name && { name }) });

interface Options { hour?: number; minute?: number; days?: number; up?: number | number[]; name?: string }
/** One test for each download speed, going round the first `days` days of the month. */
const tests = (y: number, m: number, downs: number[], { hour = 20, minute = 0, days = 28, up = 20, name = "" }: Options = {}) =>
  downs.map((down, i) => one(y, m, 1 + (i % days), hour, minute, i, down, Array.isArray(up) ? up[i]! : up, name));
const same = (mbps: number, count = 10) => Array<number>(count).fill(mbps);
const say = (...es: Entry[][]) => trend(es.flat(), none).text;
const novDec = (was: number[], is: number[]) => say(tests(2026, 11, was), tests(2026, 12, is));

const FLAT = "No clear change from November to December. Compared: evenings.";
const evenings = (what: string) => `Compared with November: Evenings in December had ${what} Mbps.`;

// How many tests it takes

test("10 tests on 5 days in each month are just enough", () => {
  assert.equal(say(tests(2026, 11, same(100), { days: 5 }), tests(2026, 12, same(50), { days: 5 })),
    evenings("50% slower download, usually 50.0 instead of 100"));
});
test("9 tests in the older month are too few, and the message says what is missing", () => {
  assert.equal(novDec(same(100, 9), same(50, 28)), NOT_ENOUGH);
});
test("many tests on 4 days of the older month are too few", () => {
  assert.equal(say(tests(2026, 11, same(100, 28), { days: 4 }), tests(2026, 12, same(50, 28))), NOT_ENOUGH);
});
test("mornings and evenings don't add up to 10 tests", () => {
  const split = (m: number, mbps: number) => [...tests(2026, m, same(mbps, 9), { hour: 8 }), ...tests(2026, m, same(mbps, 9))];
  assert.equal(say(split(11, 100), split(12, 50)), NOT_ENOUGH);
});
test("no tests at all give no months and no name", () => {
  assert.deepEqual(trend([], none), { text: NOT_ENOUGH, months: [], name: "" });
});

// How large a change counts, and how it reads

const sizes: [string, number, number, string][] = [
  ["9% slower is no clear change", 100, 91, FLAT],
  ["9% faster is no clear change", 100, 109, FLAT],
  ["exactly 10% faster is a change", 100, 110, evenings("10% faster download, usually 110 instead of 100")],
  ["a share is rounded to the nearest percent", 100, 87.4, evenings("13% slower download, usually 87.4 instead of 100")],
  ["just under twice as fast is still a percentage", 100, 199, evenings("99% faster download, usually 199 instead of 100")],
  ["exactly twice as fast is a multiple", 100, 200, evenings("download 2.0 times as fast, usually 200 instead of 100")],
  ["a multiple has one decimal, and large speeds a comma", 1000, 2540, evenings("download 2.5 times as fast, usually 2,540 instead of 1,000")],
  ["a large drop stays a percentage, and small speeds keep two decimals", 2, 0.5, evenings("75% slower download, usually 0.50 instead of 2.0")],
  ["no speed before gives no endless gain", 0, 100, FLAT],
];
for (const [name, was, is, text] of sizes) test(name, () => assert.equal(novDec(same(was), same(is)), text));

test("exactly 10% slower is a change, just like 10% faster", () => {
  assert.equal(novDec(same(100), same(90)), evenings("10% slower download, usually 90.0 instead of 100"));
});

// Three quarters of each month must be on its own side

const SLOWER = evenings("50% slower download, usually 50.0 instead of 100");
const agreement: [string, number[], number[], string][] = [
  ["3 fast tests of 12 in the slower month don't hide a drop", same(100, 12), [...same(50, 9), ...same(200, 3)], SLOWER],
  ["4 fast tests of 12 in the slower month leave it open", same(100, 12), [...same(50, 8), ...same(200, 4)], FLAT],
  ["3 slow tests of 12 in the faster month don't hide a drop", [...same(100, 9), ...same(20, 3)], same(50, 12), SLOWER],
  ["4 slow tests of 12 in the faster month leave it open", [...same(100, 8), ...same(20, 4)], same(50, 12), FLAT],
  ["months that touch at the quarter aren't apart", same(100, 12), [...same(50, 8), ...same(100, 4)], FLAT],
  ["a gain with 3 strays of 12 on both sides is still a gain", [...same(50, 9), ...same(300, 3)], [...same(75, 9), ...same(10, 3)],
    evenings("50% faster download, usually 75.0 instead of 50.0")],
  ["a gain needs most tests of the older month to agree as well", [...same(50, 8), ...same(300, 4)], same(75, 12), FLAT],
];
for (const [name, was, is, text] of agreement) test(name, () => assert.equal(novDec(was, is), text));

// Download and upload

test("a change in upload alone is told alone", () => {
  assert.equal(say(tests(2026, 11, same(100), { up: 20 }), tests(2026, 12, same(100), { up: 10 })),
    evenings("50% slower upload, usually 10.0 instead of 20.0"));
});
test("opposite changes are both told, download first", () => {
  assert.equal(say(tests(2026, 11, same(100), { up: 20 }), tests(2026, 12, same(60), { up: 25 })),
    evenings("40% slower download, usually 60.0 instead of 100 Mbps, and 25% faster upload, usually 25.0 instead of 20.0"));
});
test("an upload of 0 doesn't hide a change in download", () => {
  assert.equal(say(tests(2026, 11, same(100), { up: 0 }), tests(2026, 12, same(50), { up: 20 })), SLOWER);
});

// Times of day

test("each changed time of day gets a sentence, from night to evening", () => {
  assert.equal(say(
    tests(2026, 11, same(100), { hour: 20 }), tests(2026, 11, same(200), { hour: 2 }),
    tests(2026, 12, same(70), { hour: 20 }), tests(2026, 12, same(100), { hour: 2 }),
  ), "Compared with November: Nights in December had 50% slower download, usually 100 instead of 200 Mbps. "
    + "Evenings in December had 30% slower download, usually 70.0 instead of 100 Mbps.");
});
test("a time of day without a change isn't mentioned next to one with a change", () => {
  assert.equal(say(
    tests(2026, 11, same(100), { hour: 14 }), tests(2026, 11, same(100)),
    tests(2026, 12, same(40), { hour: 14 }), tests(2026, 12, same(100)),
  ), "Compared with November: Afternoons in December had 60% slower download, usually 40.0 instead of 100 Mbps.");
});
test("without a change, all compared times of day are listed in order", () => {
  const all = [20, 14, 8, 2].flatMap((hour) => [...tests(2026, 11, same(100), { hour }), ...tests(2026, 12, same(100), { hour })]);
  assert.equal(say(all), "No clear change from November to December. Compared: nights, mornings, afternoons, evenings.");
});
test("a time of day with enough tests in only one month isn't listed as compared", () => {
  assert.equal(say(
    tests(2026, 11, same(100)), tests(2026, 11, same(100, 9), { hour: 8 }),
    tests(2026, 12, same(100)), tests(2026, 12, same(30, 20), { hour: 8 }),
  ), FLAT);
});
test("midnight and 5:59 are the same time of day", () => {
  assert.equal(say(tests(2026, 11, same(100), { hour: 0 }), tests(2026, 12, same(50), { hour: 5, minute: 59 })),
    "Compared with November: Nights in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});
test("11:59 and noon are not the same time of day", () => {
  assert.equal(say(tests(2026, 11, same(100), { hour: 11, minute: 59 }), tests(2026, 12, same(50), { hour: 12 })), NOT_ENOUGH);
});

// Which months

test("months 12 apart can be compared, and both years are named", () => {
  assert.equal(say(tests(2025, 12, same(100)), tests(2026, 12, same(50))),
    "Compared with December 2025: Evenings in December 2026 had 50% slower download, usually 50.0 instead of 100 Mbps.");
});
test("months 13 apart can't be compared", () => {
  assert.equal(say(tests(2025, 11, same(100)), tests(2026, 12, same(50))), NOT_ENOUGH);
});
test("no change over new year names both years", () => {
  assert.equal(say(tests(2025, 12, same(100)), tests(2026, 1, same(100))),
    "No clear change from December 2025 to January 2026. Compared: evenings.");
});
test("the month right before is used, not an older one", () => {
  assert.equal(say(tests(2026, 10, same(400)), tests(2026, 11, same(100)), tests(2026, 12, same(50))), SLOWER);
});
test("a month between with too few tests is passed over", () => {
  assert.equal(say(tests(2026, 10, same(100)), tests(2026, 11, same(10, 9)), tests(2026, 12, same(50))),
    "Compared with October: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});
test("a newest month tested at other times of day is passed over", () => {
  assert.equal(say(tests(2026, 10, same(100)), tests(2026, 11, same(50)), tests(2026, 12, same(10), { hour: 8 })),
    "Compared with October: Evenings in November had 50% slower download, usually 50.0 instead of 100 Mbps.");
});
test("the order of the tests makes no difference", () => {
  const es = [...tests(2026, 11, same(100)), ...tests(2026, 12, same(50))];
  const mixed = [...es.filter((_, i) => i % 2), ...es.filter((_, i) => i % 2 === 0)].reverse();
  assert.deepEqual(trend(mixed, none), trend(es, none));
  assert.equal(trend(mixed, none).text, SLOWER);
});

// Names and crowded tests

test("unnamed tests count as one name, and named ones stay out of them", () => {
  const t = trend([...tests(2026, 11, same(100)), ...tests(2026, 12, same(50)), ...tests(2026, 12, same(900, 19), { hour: 21, name: "Attic" })], none);
  assert.equal(t.text, SLOWER);
  assert.equal(t.name, "");
  assert.deepEqual(t.months.map((m) => [m.count, m.download]), [[10, 100], [10, 50]]);
});
test("crowded tests don't help a name to be the one with most tests", () => {
  const attic = [...tests(2026, 11, same(100, 12), { name: "Attic" }), ...tests(2026, 12, same(50, 12), { name: "Attic" })];
  const office = tests(2026, 12, same(300, 28), { hour: 9, name: "Office" });
  assert.equal(trend([...office, ...attic], none).name, "Office");
  const t = trend([...office, ...attic], new Set(office.slice(0, 5).map((e) => e.at)));
  assert.equal(t.name, "Attic");
  assert.equal(t.text, SLOWER);
});
test("crowded tests don't count towards the 10", () => {
  const es = [...tests(2026, 11, same(100)), ...tests(2026, 12, same(50))];
  const t = trend(es, new Set([es[0]!.at]));
  assert.equal(t.text, NOT_ENOUGH);
  assert.deepEqual(t.months.map((m) => m.count), [9, 10]);
});

// The chart's months

test("a month's typical speeds are medians over all hours, each way on its own", () => {
  const day = tests(2026, 11, [10, 400], { hour: 9, up: [8, 2] });
  const night = tests(2026, 11, [30, 60], { hour: 23, up: [40, 6] });
  assert.deepEqual(trend([...day, ...night], none).months, [{ month: 2026 * 12 + 10, count: 4, download: 45, upload: 7 }]);
});
test("the chart has the latest 12 months with tests, oldest first, without filling gaps", () => {
  // 13 months, every other one from January 2024 to January 2026.
  const es = Array.from({ length: 13 }, (_, i) => one(2024, 1 + 2 * i, 3, 20, 0, 0, 100 + i));
  assert.deepEqual(trend(es.reverse(), none).months.map((m) => [m.month, m.download]),
    Array.from({ length: 12 }, (_, i) => [2024 * 12 + 2 + 2 * i, 101 + i]));
});
test("month and time of day follow the device's clock, not UTC", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    // 22:00 on 30 November in New York, already December in UTC.
    const at = Date.UTC(2026, 11, 1, 3);
    const late = Array.from({ length: 6 }, (_, i) => ({ ...one(2026, 11, 1, 1, 0, 0, 100), at: at + i }));
    const t = trend([...tests(2026, 11, same(100, 4)), ...late, ...tests(2026, 12, same(50))], none);
    assert.deepEqual(t.months.map((m) => [m.month, m.count]), [[2026 * 12 + 10, 10], [2026 * 12 + 11, 10]]);
    assert.equal(t.text, SLOWER);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("month names are long in sentences, and short with the year in the chart", () => {
  const got = [2026 * 12, 2026 * 12 + 11, 2005 * 12 + 4].map((m) => [monthName(m), monthName(m, true).replace(/[’']/, "")]); // some versions write ’26
  assert.deepEqual(got, [["January", "Jan 26"], ["December", "Dec 26"], ["May", "May 05"]]);
});
