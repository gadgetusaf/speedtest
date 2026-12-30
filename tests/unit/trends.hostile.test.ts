import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type Entry, encode, load } from "../../web/record.ts";
import { monthName, trend } from "../../web/trends.ts";

// Everything here is by the visitor's clock, so it is fixed for this file.
const zone = process.env.TZ;
const setZone = (tz: string | undefined) => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
};
setZone("UTC");
after(() => setZone(zone));
function inZone(tz: string, run: () => void) {
  setZone(tz);
  try { run(); } finally { setZone("UTC"); }
}

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download: number, upload = 20, name?: string): Entry =>
  ({ at, result: { ping, download, upload, downloadPing: null, uploadPing: null }, ...(name !== undefined && { name }) });
interface Options { hour?: number; up?: number | number[]; name?: string; days?: number; tests?: number }
/** One test for each speed, or `tests` of one speed, over the first `days` days. */
function month(y: number, m: number, down: number | number[], { hour = 20, up = 20, name, days = 28, tests = 10 }: Options = {}): Entry[] {
  const n = Array.isArray(down) ? down.length : Array.isArray(up) ? up.length : tests;
  const pick = (v: number | number[], i: number) => (Array.isArray(v) ? v[i]! : v);
  return Array.from({ length: n }, (_, i) =>
    entry(new Date(y, m - 1, 1 + (i % days), hour, Math.floor(i / days), i % 60).getTime(), pick(down, i), pick(up, i), name));
}
const none = new Set<number>();
const say = (...es: Entry[][]) => trend(es.flat(), none).text;
const NOT_ENOUGH = "Not enough tests to compare months yet. It takes 10 tests on at least 5 days in each of two months, at the same time of day, such as evenings.";
const HALVED = "Compared with November: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.";
const SAME = "No clear change from November to December. Compared: evenings.";
const halved = (name?: string) => [...month(2026, 11, 100, { name }), ...month(2026, 12, 50, { name })];
const store = (value: string | null) => ({ getItem: () => value, setItem: () => {} });
const lines = (es: Entry[]) => es.map((e) => encode(e, true));

/** Seeded, so a failure can be repeated. */
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  const shuffle = <T>(xs: T[]): T[] => {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  return { next, int, shuffle };
}
/** Some months of tests around a level that moves; every time is different. */
function history(r: ReturnType<typeof random>, name?: string): Entry[] {
  const es: Entry[] = [];
  const months = 2 + r.int(4);
  for (let m = 0; m < months; m++) {
    const [down, up, hour] = [20 + r.int(400), 5 + r.int(100), r.int(3) ? 20 : 9];
    for (let i = 0, n = 5 + r.int(20); i < n; i++)
      es.push(entry(Date.UTC(2026, 5 + m, 1 + r.int(28), hour, i, r.int(60), es.length), down + r.int(20), up + r.int(5), name));
  }
  return es;
}
const SEEDS = Array.from({ length: 150 }, (_, i) => i + 1);

// Names

test("names that are also properties of objects are only names", () => {
  for (const name of ["__proto__", "constructor", "hasOwnProperty"]) {
    const t = trend([...halved(name), ...month(2026, 12, 900, { name: "toString", hour: 9 })], none);
    assert.deepEqual([t.name, t.text, t.months.map((m) => m.count)], [name, HALVED, [10, 10]], name);
  }
});

test("a name with HTML in it is handed over as it is, and kept out of the sentence", () => {
  const name = "<img src=x onerror=alert(1)>";
  const t = trend(halved(name), none);
  assert.equal(t.name, name);
  assert.equal(t.text, HALVED);
});

test("an empty name and no name are the same tests", () => {
  const t = trend([...month(2026, 11, 100, { name: "" }), ...month(2026, 12, 50)], none);
  assert.deepEqual([t.name, t.text], ["", HALVED]);
});

test("names that only look alike are not mixed", () => {
  for (const [a, b] of [["Büro", "Buro"], ["Attic", "attic"], ["👨‍👩‍👧", "👨👩👧"], ["Den", "\u202eDen"]] as const) {
    const t = trend([...month(2026, 11, 100, { name: a, tests: 11 }), ...month(2026, 12, 50, { name: b })], none);
    assert.deepEqual([t.name, t.text, t.months.length], [a, NOT_ENOUGH, 1], `${a} and ${b}`);
  }
});

test("one test more decides which name is used, wherever it is in the list", () => {
  const [attic, den] = [halved("Attic"), [...month(2026, 11, 80, { name: "Den", tests: 11 }), ...month(2026, 12, 80, { name: "Den" })]];
  for (const es of [[...attic, ...den], [...den, ...attic]]) assert.equal(trend(es, none).name, "Den", `first is ${es[0]!.name}`);
});

test("unnamed tests win over a name when there are more of them", () => {
  const t = trend([...month(2026, 12, 900, { name: "Den", hour: 9, tests: 19 }), ...halved()], none);
  assert.deepEqual([t.name, t.text], ["", HALVED]);
});

// Crowded marks

test("crowded tests don't help a name to be the most used", () => {
  const den = month(2026, 12, 80, { name: "Den", hour: 9, tests: 28 });
  const t = trend([...den, ...halved("Attic")], new Set(den.slice(0, 10).map((e) => e.at)));
  assert.deepEqual([t.name, t.text], ["Attic", HALVED]);
});

test("with every test crowded there is nothing to show", () => {
  const es = halved("Attic");
  assert.deepEqual(trend(es, new Set(es.map((e) => e.at))), { text: NOT_ENOUGH, months: [], name: "" });
});

test("crowded marks that match no test leave everything in", () => {
  const es = halved();
  const t = trend(es, new Set([NaN, -1, 0, Infinity, es[0]!.at + 1, es[0]!.at - 1]));
  assert.deepEqual([t.text, t.months.map((m) => m.count)], [HALVED, [10, 10]]);
});

test("one crowded test can leave a month with too few, though the chart still has it", () => {
  const es = halved();
  const t = trend(es, new Set([es.at(-1)!.at]));
  assert.deepEqual([t.text, t.months.map((m) => m.count)], [NOT_ENOUGH, [10, 9]]);
});

// From storage

test("a blocked, cut off or foreign history reads as no tests", () => {
  const good = JSON.stringify(lines(halved()));
  const blocked = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => {} };
  for (const [what, s] of [["blocked", blocked], ["cut off", store(good.slice(0, -5))], ["an object", store('{"0":1}')], ["null", store("null")]] as const)
    assert.deepEqual(trend(load(s), none), { text: NOT_ENOUGH, months: [], name: "" }, what);
});

test("damaged rows between good ones change nothing", () => {
  const bad = [null, 7, {}, [], "", "1_", "0_mjq2k1c0_9_9_n_n_n", "1_mjq2k1c0_NaN_18_22,21,30,1,0,20_n_n", "1_mjq2k1c0_-94_18_22,21,30,1,0,20_n_n", "1_mjq2k1c0_1e9_18_22,21,30,1,0,20_n_n"];
  const t = trend(load(store(JSON.stringify(lines(halved()).flatMap((l, i) => [bad[i % bad.length], l])))), none);
  assert.deepEqual([t.text, t.months.map((m) => m.count)], [HALVED, [10, 10]]);
});

test("a row saved many times is one test", () => {
  const es = [...month(2026, 11, 100), ...month(2026, 12, 50, { tests: 6 })];
  const t = trend(load(store(JSON.stringify([...lines(es), ...lines(es), ...lines(es)]))), none);
  assert.deepEqual([t.text, t.months.map((m) => m.count)], [NOT_ENOUGH, [10, 6]]);
});

test("a name that can't be read counts as no name", () => {
  const rows = lines(halved()).map((l, i) => (i % 2 ? `${l}_%E0%A4%A` : l));
  const t = trend(load(store(JSON.stringify(rows))), none);
  assert.deepEqual([t.name, t.text], ["", HALVED]);
});

// How much is enough

test("ten tests on five days are enough", () => {
  assert.equal(say(month(2026, 11, 100, { days: 5 }), month(2026, 12, 50, { days: 5 })), HALVED);
});

test("many tests on four days are not enough, in either month", () => {
  assert.equal(say(month(2026, 11, 100, { days: 4, tests: 40 }), month(2026, 12, 50)), NOT_ENOUGH, "older month");
  assert.equal(say(month(2026, 11, 100), month(2026, 12, 50, { days: 4, tests: 40 })), NOT_ENOUGH, "newer month");
});

test("nine tests in the older month are not enough", () => {
  assert.equal(say(month(2026, 11, 100, { tests: 9 }), month(2026, 12, 50)), NOT_ENOUGH);
});

test("tests and days at other times of day don't fill up a time of day", () => {
  const thin = (m: number, down: number) => [...month(2026, m, down, { tests: 9 }), ...month(2026, m, down, { hour: 9, tests: 9 })];
  assert.equal(say(thin(11, 100), thin(12, 50)), NOT_ENOUGH, "tests");
  const few = (m: number, down: number) => [...month(2026, m, down, { days: 4, tests: 12 }), ...month(2026, m, down, { hour: 9, tests: 9 })];
  assert.equal(say(few(11, 100), few(12, 50)), NOT_ENOUGH, "days");
});

// Which months

test("a year apart is compared, and both years are named", () => {
  assert.equal(say(month(2025, 12, 100), month(2026, 12, 50)),
    "Compared with December 2025: Evenings in December 2026 had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("thirteen months apart is not compared", () => {
  assert.equal(say(month(2025, 11, 100), month(2026, 12, 50)), NOT_ENOUGH);
});

test("no change over new year names both years", () => {
  assert.equal(say(month(2026, 12, 100), month(2027, 1, 100)), "No clear change from December 2026 to January 2027. Compared: evenings.");
});

test("the nearest month that can be compared is used, not an older one", () => {
  assert.equal(say(month(2026, 9, 500), month(2026, 10, 400), month(2026, 11, 100), month(2026, 12, 50)), HALVED);
});

test("a month with other times of day in between is passed over", () => {
  assert.equal(say(month(2026, 10, 100), month(2026, 11, 900, { hour: 9 }), month(2026, 12, 50)),
    "Compared with October: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("tests from a clock set far ahead or back to 1970 don't hide the real months", () => {
  const t = trend([entry(36 ** 9 - 1, 7), entry(0, 9), ...halved()], none);
  assert.equal(t.text, HALVED.replace("November", "November 2026").replace("December", "December 2026"));
  assert.deepEqual(t.months.map((m) => [m.month, m.count, m.download]),
    [[1970 * 12, 1, 9], [2026 * 12 + 10, 10, 100], [2026 * 12 + 11, 10, 50], [new Date(36 ** 9 - 1).getUTCFullYear() * 12 + new Date(36 ** 9 - 1).getUTCMonth(), 1, 7]]);
});

test("a test in the last millisecond of a month belongs to that month", () => {
  const t = trend([entry(new Date(2027, 0, 1).getTime() - 1, 5), entry(new Date(2027, 0, 1).getTime(), 6)], none);
  assert.deepEqual(t.months.map((m) => [m.month, m.download]), [[2026 * 12 + 11, 5], [2027 * 12, 6]]);
});

test("months are those of the visitor's clock, not of UTC", () => {
  const at = Date.UTC(2026, 11, 1, 2); // still November in Los Angeles
  for (const [tz, m] of [["America/Los_Angeles", 10], ["UTC", 11], ["Pacific/Kiritimati", 11]] as const)
    inZone(tz, () => assert.deepEqual(trend([entry(at, 5)], none).months.map((x) => x.month), [2026 * 12 + m], tz));
  // New year's eve there, and already the next year in UTC.
  inZone("America/Los_Angeles", () => assert.equal(trend([entry(Date.UTC(2027, 0, 1, 2), 5)], none).months[0]!.month, 2026 * 12 + 11));
  inZone("Pacific/Kiritimati", () => assert.equal(trend([entry(Date.UTC(2026, 10, 30, 12), 5)], none).months[0]!.month, 2026 * 12 + 11));
});

// What counts as a change

test("exactly 10% faster is a change", () => {
  assert.equal(say(month(2026, 11, 100), month(2026, 12, 110)),
    "Compared with November: Evenings in December had 10% faster download, usually 110 instead of 100 Mbps.");
});

test("exactly 10% slower is a change", () => {
  assert.equal(say(month(2026, 11, 100), month(2026, 12, 90)),
    "Compared with November: Evenings in December had 10% slower download, usually 90.0 instead of 100 Mbps.");
});

test("9% either way is no clear change", () => {
  for (const now of [91, 109]) assert.equal(say(month(2026, 11, 100), month(2026, 12, now)), SAME, `${now}`);
});

test("a month of zeros in one direction doesn't hide the other", () => {
  assert.equal(say(month(2026, 11, 0, { up: 40 }), month(2026, 12, 300, { up: 10 })),
    "Compared with November: Evenings in December had 75% slower upload, usually 10.0 instead of 40.0 Mbps.");
});

test("negative speeds never become a percentage", () => {
  for (const [was, is] of [[-100, 50], [100, -50], [-100, -50]] as const)
    assert.equal(say(month(2026, 11, was), month(2026, 12, is)), SAME, `${was} to ${is}`);
});

test("months whose middle halves touch are no clear change", () => {
  // Most of November is at or over 100, and most of December at or under 100.
  assert.equal(say(month(2026, 11, [80, 90, 100, 200, 200, 200, 200, 200, 200, 200]), month(2026, 12, [50, 50, 50, 50, 50, 50, 100, 100, 100, 100])), SAME);
});

test("one absurd test in each month doesn't sway the comparison", () => {
  const t = trend([...month(2026, 11, [0, ...Array(10).fill(100)]), ...month(2026, 12, [1_000_000, ...Array(10).fill(50)])], none);
  assert.deepEqual([t.text, t.months.map((m) => m.download)], [HALVED, [100, 50]]);
});

test("the largest speeds a file may hold are written out in full", () => {
  assert.equal(say(month(2026, 11, 10_000), month(2026, 12, 1_000_000)),
    "Compared with November: Evenings in December had download 100.0 times as fast, usually 1,000,000 instead of 10,000 Mbps.");
});

test("the smallest speeds keep their decimals, and doubling is told as times", () => {
  assert.equal(say(month(2026, 11, 0.01), month(2026, 12, 0.02)),
    "Compared with November: Evenings in December had download 2.0 times as fast, usually 0.02 instead of 0.01 Mbps.");
});

test("just under double is still told in percent", () => {
  assert.equal(say(month(2026, 11, 100), month(2026, 12, 199)),
    "Compared with November: Evenings in December had 99% faster download, usually 199 instead of 100 Mbps.");
});

test("each time of day gets its own sentence, in the order of the day", () => {
  const at = (m: number, evening: number, night: number, upNight: number) =>
    [...month(2026, m, evening), ...month(2026, m, 70, { hour: 13 }), ...month(2026, m, night, { hour: 2, up: upNight })];
  assert.equal(say(at(12, 50, 130, 10), at(11, 100, 100, 20)),
    "Compared with November: Nights in December had 30% faster download, usually 130 instead of 100 Mbps, and 50% slower upload, usually 10.0 instead of 20.0 Mbps. "
    + "Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

// The chart

test("the chart has the latest twelve months that have tests, oldest first", () => {
  const months = Array.from({ length: 15 }, (_, i) => 2025 * 12 + 3 + i * 2);
  const es = random(7).shuffle(months.map((m) => entry(new Date(Math.floor(m / 12), m % 12, 9, 12).getTime(), m)));
  const t = trend(es, none);
  assert.deepEqual(t.months, months.slice(3).map((m) => ({ month: m, count: 1, download: m, upload: 20 })));
});

test("the chart's typical speed for an even number of tests is halfway between the middle two", () => {
  const t = trend(month(2026, 12, [900, 9, 100, 20], { up: [1, 1000, 30, 2] }), none);
  assert.deepEqual(t.months, [{ month: 2026 * 12 + 11, count: 4, download: 60, upload: 16 }]);
});

// Month names

/** Versions of the language data differ in whether the year has an apostrophe. */
const short = (m: number) => monthName(m, true).replace(/['’]/, "");

test("month names are in English whatever the browser's language", () => {
  const [date, number] = [Date.prototype.toLocaleString, Number.prototype.toLocaleString];
  Date.prototype.toLocaleString = function (l?: Intl.LocalesArgument, o?: Intl.DateTimeFormatOptions) { return date.call(this, l ?? "de-DE", o); };
  Number.prototype.toLocaleString = function (l?: Intl.LocalesArgument, o?: Intl.NumberFormatOptions) { return number.call(this, l ?? "de-DE", o); };
  try {
    assert.equal(say(month(2026, 10, 4000), month(2026, 12, 2000)),
      "Compared with October: Evenings in December had 50% slower download, usually 2,000 instead of 4,000 Mbps.");
    assert.equal(short(2026 * 12 + 11), "Dec 26");
  } finally {
    Date.prototype.toLocaleString = date;
    Number.prototype.toLocaleString = number;
  }
});

test("month names are right in every time zone and at the ends of the calendar", () => {
  for (const tz of ["Pacific/Kiritimati", "America/Los_Angeles", "America/Sao_Paulo", "UTC"])
    inZone(tz, () => {
      const names = [[1970 * 12, "Jan 70"], [2026 * 12, "Jan 26"], [2099 * 12 + 11, "Dec 99"], [2100 * 12, "Jan 00"], [5188 * 12 + 1, "Feb 88"]] as const;
      for (const [m, name] of names) assert.equal(short(m), name, `${m} in ${tz}`);
    });
});

// Whatever the data

test("always: the order of the tests doesn't matter, and the list is left alone", () => {
  for (const seed of SEEDS) {
    const r = random(seed);
    const es = history(r);
    const mixed = Object.freeze(r.shuffle(es)) as Entry[];
    assert.deepEqual(trend(mixed, none), trend(es, none), `seed ${seed}`);
  }
});

test("always: each month counts all its tests, and is typical of them", () => {
  for (const seed of SEEDS) {
    const es = history(random(seed));
    const { months } = trend(es, none);
    assert.equal(months.reduce((n, m) => n + m.count, 0), es.length, `seed ${seed}`);
    for (const m of months) for (const key of ["download", "upload"] as const) {
      const v = es.filter((e) => new Date(e.at).getUTCFullYear() * 12 + new Date(e.at).getUTCMonth() === m.month).map((e) => e.result[key]);
      const [under, over] = [v.filter((x) => x < m[key]).length, v.filter((x) => x > m[key]).length];
      assert.ok(v.length === m.count && under <= v.length / 2 && over <= v.length / 2, `seed ${seed}, ${key} ${m[key]} of ${v}`);
    }
  }
});

test("always: crowded tests and tests of a rarer name change nothing", () => {
  for (const seed of SEEDS) {
    const r = random(seed);
    const es = history(r, "Den");
    const crowd = history(r, "Den").map((e) => ({ ...e, at: e.at + 500_000_000_000 }));
    const rare = history(r, "Attic").slice(0, es.length - 1);
    assert.deepEqual(trend(r.shuffle([...es, ...crowd, ...rare]), new Set(crowd.map((e) => e.at))), trend(es, none), `seed ${seed}`);
  }
});

test("always: download and upload are judged by the same rules", () => {
  const halves = (text: string) => {
    const words = (key: string) => [...text.matchAll(new RegExp(`(\\d+% (?:faster|slower) ${key}|${key} [\\d.]+ times as fast), usually [\\d.,]+ instead of [\\d.,]+ Mbps`, "g"))].map((m) => m[0]);
    return { download: words("download"), upload: words("upload") };
  };
  let told = 0;
  for (const seed of SEEDS) {
    const es = history(random(seed));
    const swapped = es.map((e) => entry(e.at, e.result.upload, e.result.download));
    const [a, b] = [halves(trend(es, none).text), halves(trend(swapped, none).text)];
    told += a.download.length;
    assert.deepEqual(b.upload, a.download.map((s) => s.replace("download", "upload")), `seed ${seed}`);
    assert.deepEqual(b.download, a.upload.map((s) => s.replace("upload", "download")), `seed ${seed}`);
  }
  assert.ok(told > 20, `only ${told} changes were found`);
});
