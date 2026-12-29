import assert from "node:assert/strict";
import { after, test } from "node:test";
import { byHour, days, hourName, MIN_DAYS, MIN_TESTS, partOf, PARTS, quarter, slowTimes } from "../../web/hours.ts";
import { cleanPlan, NO_PLAN } from "../../web/plan.ts";
import { type Entry, load } from "../../web/record.ts";
import { PERIODS, slowest, summarize, within } from "../../web/report.ts";

const oldZone = process.env.TZ;
const setZone = (zone: string | undefined) => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
};
setZone("UTC");
after(() => setZone(oldZone));
/** Runs in another time zone, and goes back to UTC even if it fails. */
function inZone(zone: string, run: () => void) {
  setZone(zone);
  try {
    run();
  } finally {
    setZone("UTC");
  }
}

const DAY = 86_400_000;
const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download: number, upload = 20, name?: string): Entry =>
  ({ at, result: { ping, download, upload, downloadPing: null, uploadPing: null }, ...(name !== undefined && { name }) });
const time = (day: number, hour: number) => Date.UTC(2026, 5, day, hour, 5);
/** One test a day at this hour, with these downloads. */
const daily = (hour: number, downloads: number[], uploads: number[] = []) =>
  downloads.map((d, i) => entry(time(i + 1, hour), d, uploads[i] ?? 20));
const none: ReadonlySet<number> = new Set();
const downs = (es: Entry[]) => es.map((e) => e.result.download);

const SAME = "No slow time of day stands out. Download is about the same. Upload is about the same.";
const TOO_FEW = {
  enough: false, brief: "",
  text: "Not enough tests to compare times of day yet. It takes 3 tests on at least 2 days in two parts of the day, such as mornings and evenings.",
};

/** Repeatable random numbers, 0 to 1 (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** Speeds from dead to the most that can be saved, with many ties. */
function randomSpeed(r: () => number): number {
  const kind = r();
  if (kind < 0.15) return 0;
  if (kind < 0.2) return 1_000_000;
  if (kind < 0.5) return Math.ceil(r() * 5) * 100;
  return +(10 ** (r() * 8 - 2)).toFixed(2);
}
const randomEntries = (r: () => number, n: number) =>
  Array.from({ length: n }, () => entry(Date.UTC(2026, 0, 1) + Math.floor(r() * 20 * DAY), randomSpeed(r), randomSpeed(r)));
function shuffled<T>(r: () => number, xs: T[]): T[] {
  return xs.map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
}
/** Runs with seeds 1 to n; a failure names its seed. */
function seeds(n: number, run: (r: () => number, where: string) => void) {
  for (let seed = 1; seed <= n; seed++) run(random(seed), `seed ${seed}`);
}
function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object") Object.values(Object.freeze(x)).forEach(deepFreeze);
  return x;
}

// By hour

test("byHour: no tests give 24 empty hours, with zeros and no NaN", () => {
  assert.deepEqual(byHour([]), Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0, download: 0, upload: 0 })));
});

test("byHour: impossible times fall in no hour and don't disturb the others", () => {
  const bad = [NaN, Infinity, -Infinity, 8.64e15 + 1].map((at) => entry(at, 1));
  const good = entry(time(1, 7), 300, 30);
  assert.deepEqual(byHour([...bad, good]).filter((h) => h.count), [{ hour: 7, count: 1, download: 300, upload: 30 }]);
});

test("byHour: the first and last times that can be saved, and one before 1970, get their own hours", () => {
  const last = parseInt("zzzzzzzzz", 36); // the largest that record.ts reads
  const hour = Math.floor((last % DAY) / 3_600_000);
  const found = byHour([entry(0, 10), entry(last, 20), entry(-1, 30)]).filter((h) => h.count).map((h) => [h.hour, h.download]);
  assert.deepEqual(found, [[0, 10], [hour, 20], [23, 30]].sort((a, b) => a[0]! - b[0]!));
});

test("byHour: an hour in which the line was dead still counts its tests", () => {
  assert.deepEqual(byHour([entry(time(1, 4), 0, 0), entry(time(2, 4), 0, 0)])[4], { hour: 4, count: 2, download: 0, upload: 0 });
});

test("byHour: one absurd speed doesn't move an hour's typical speed", () => {
  const h = byHour(daily(12, [100, 1_000_000, 102, 0, 101], [9, 10, 1_000_000, 11, 0]))[12];
  assert.deepEqual(h, { hour: 12, count: 5, download: 101, upload: 10 });
});

test("byHour: an hour skipped by the clock change stays empty, and a repeated one holds both", () => {
  inZone("America/New_York", () => {
    // 2026-03-08 goes from 1:59 to 3:00; 2026-11-01 has 1:30 twice.
    const spring = [Date.UTC(2026, 2, 8, 6, 59), Date.UTC(2026, 2, 8, 7, 0)];
    const autumn = [Date.UTC(2026, 10, 1, 5, 30), Date.UTC(2026, 10, 1, 6, 30)];
    const used = (ats: number[]) => byHour(ats.map((at) => entry(at, 50))).filter((h) => h.count).map((h) => [h.hour, h.count]);
    assert.deepEqual(used(spring), [[1, 1], [3, 1]], "spring");
    assert.deepEqual(used(autumn), [[1, 2]], "autumn");
  });
});

test("byHour: a zone that is off by 45 minutes splits hours by its own clock", () => {
  inZone("Asia/Kathmandu", () => {
    // Midnight there is 18:15 UTC.
    const hours = byHour([entry(Date.UTC(2026, 5, 1, 18, 14, 59, 999), 10), entry(Date.UTC(2026, 5, 1, 18, 15), 20)]);
    assert.deepEqual(hours.filter((h) => h.count).map((h) => [h.hour, h.download]), [[0, 20], [23, 10]]);
  });
});

test("byHour: a damaged history shows only its readable tests", () => {
  const good = (at: number, down: string) => `1_${at.toString(36)}_${down}_20_12,10,15,1,0,20_n_n`;
  const at = time(1, 9);
  const saved = JSON.stringify([
    good(at, "500"), good(at + 1, "NaN"), good(at + 2, "-5"), good(at + 3, "1e9"), good(at + 4, "9999999"), good(at + 5, "300").slice(0, -4),
    `1_-1_5_5_12,10,15,1,0,20_n_n`, "", null, 7, { at, result: {} }, [good(at + 6, "1")], good(at + 7, "400") + "_%E0%A4%A",
  ]);
  const used = byHour(load({ getItem: () => saved, setItem() {} })).filter((h) => h.count);
  assert.deepEqual(used, [{ hour: 9, count: 2, download: 450, upload: 20 }]);
});

test("byHour: every test is counted once, in any order, and typical speeds stay in range (random)", () => {
  seeds(150, (r, where) => {
    const es = randomEntries(r, Math.floor(r() * 120));
    const hours = byHour(es);
    assert.equal(hours.reduce((n, h) => n + h.count, 0), es.length, where);
    assert.deepEqual(byHour(shuffled(r, es)), hours, `${where}, shuffled`);
    for (const h of hours.filter((x) => x.count)) {
      const mine = es.filter((e) => Math.floor((e.at % DAY) / 3_600_000) === h.hour);
      assert.equal(h.count, mine.length, `${where}, hour ${h.hour}`);
      for (const key of ["download", "upload"] as const) {
        const v = mine.map((e) => e.result[key]);
        // Half of the tests are on each side of what is typical.
        const [under, over] = [v.filter((x) => x <= h[key]).length, v.filter((x) => x >= h[key]).length];
        assert.ok(under * 2 >= v.length && over * 2 >= v.length, `${where}, hour ${h.hour}: ${key} ${h[key]} of ${v}`);
      }
    }
  });
});

// Parts of the day, days and quarters

test("partOf: changes on the very millisecond, also before 1970", () => {
  for (const day of [Date.UTC(2026, 5, 1), Date.UTC(1969, 11, 31)]) {
    const edges = [0, 6, 12, 18].flatMap((h) => [partOf(day + h * 3_600_000 - 1), partOf(day + h * 3_600_000)]);
    assert.deepEqual(edges, ["Evenings", "Nights", "Nights", "Mornings", "Mornings", "Afternoons", "Afternoons", "Evenings"], `day ${day}`);
  }
});

test("days: a day of 25 hours is one day, and midnight splits two tests 1 ms apart", () => {
  inZone("America/New_York", () => {
    const long = [Date.UTC(2026, 10, 1, 4), Date.UTC(2026, 10, 2, 4, 59, 59, 999)];
    assert.equal(days(long.map((at) => entry(at, 1))), 1, "clock change");
    assert.equal(days([long[1]!, long[1]! + 1].map((at) => entry(at, 1))), 2, "midnight");
  });
});

test("days: the same date in other months and years is another day", () => {
  const ats = [Date.UTC(2025, 0, 5), Date.UTC(2026, 0, 5), Date.UTC(2026, 1, 5), Date.UTC(2026, 1, 5, 23)];
  assert.equal(days(ats.map((at) => entry(at, 1))), 3);
  assert.equal(days([]), 0);
});

test("quarter: sorts by size, not as text", () => {
  const es = daily(9, [1000, 9, 200, 1_000_000, 30], [5, 40, 300, 2000, 10_000]);
  assert.deepEqual([0, 0.25, 0.5, 0.75, 1].map((q) => quarter(es, "download", q)), [9, 30, 200, 1000, 1_000_000]);
  assert.deepEqual([0, 0.25, 0.5, 0.75, 1].map((q) => quarter(es, "upload", q)), [5, 40, 300, 2000, 10_000]);
});

test("quarter: is always a measured speed, and never falls as the share grows (random)", () => {
  seeds(200, (r, where) => {
    const es = randomEntries(r, 1 + Math.floor(r() * 40));
    const v = downs(es);
    const qs = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1].map((q) => quarter(es, "download", q));
    assert.ok(qs.every((x) => v.includes(x)), `${where}: ${qs} not all in ${v}`);
    assert.deepEqual(qs, qs.toSorted((a, b) => a - b), where);
    assert.deepEqual([qs[0], qs.at(-1)], [Math.min(...v), Math.max(...v)], where);
  });
});

// Slow times

test("slowTimes: a line that is always dead is the same all day, without NaN", () => {
  const es = [...daily(9, [0, 0, 0], [0, 0, 0]), ...daily(20, [0, 0, 0], [0, 0, 0])];
  assert.deepEqual(slowTimes(es, none), { enough: true, brief: "No slow time of day stands out", text: `${SAME} Compared: mornings, evenings.` });
});

test("slowTimes: evenings without any download are 100% slower", () => {
  const s = slowTimes([...daily(9, [500, 500, 500]), ...daily(20, [0, 0, 0])], none);
  assert.deepEqual(s, {
    enough: true, brief: "Evenings have 100% slower download than mornings",
    text: `Evenings (${hourName(18)} to ${hourName(0)}) have 100% slower download than mornings: usually 0.00 Mbps, not 500. Upload is about the same.`,
  });
});

test("slowTimes: with download always dead, a slow upload still makes the news", () => {
  const s = slowTimes([...daily(13, [0, 0, 0], [40, 40, 40]), ...daily(2, [0, 0, 0], [10, 10, 10])], none);
  assert.deepEqual(s, {
    enough: true, brief: "Nights have 75% slower upload than afternoons",
    text: `Download is about the same. Nights (${hourName(0)} to ${hourName(6)}) have 75% slower upload than afternoons: usually 10.0 Mbps, not 40.0.`,
  });
});

test("slowTimes: the smallest and largest speeds that can be saved read well", () => {
  const s = slowTimes([...daily(9, [0.01, 0.01, 0.01]), ...daily(14, [1e6, 1e6, 1e6])], none);
  assert.equal(s.text, `Mornings (${hourName(6)} to ${hourName(12)}) have 100% slower download than afternoons: usually 0.01 Mbps, not 1,000,000. Upload is about the same.`);
});

test("slowTimes: slow in opposite ways names each part, and the short text takes download", () => {
  const s = slowTimes([...daily(3, [100, 100, 100], [50, 50, 50]), ...daily(15, [400, 400, 400], [20, 20, 20])], none);
  assert.equal(s.brief, "Nights have 75% slower download than afternoons");
  assert.equal(s.text, `Nights (${hourName(0)} to ${hourName(6)}) have 75% slower download than afternoons: usually 100 Mbps, not 400. ` +
    `Afternoons (${hourName(12)} to ${hourName(18)}) have 60% slower upload than nights: usually 20.0 Mbps, not 50.0.`);
});

test("slowTimes: a thousand tests in one day are still one day", () => {
  const flood = Array.from({ length: 1000 }, (_, i) => entry(time(1, 18) + i * 1000, 5));
  assert.deepEqual(slowTimes([...daily(9, [500, 500, 500]), ...flood], none), TOO_FEW);
});

test("slowTimes: two tests, however odd, don't make a part of the day", () => {
  const same = [...daily(9, [500, 500, 500]), ...daily(14, [500, 500, 500])];
  const s = slowTimes([...same, ...daily(2, [0, 0], [0, 0]), ...daily(20, [1e6, 1e6], [1e6, 1e6])], none);
  assert.equal(s.text, `${SAME} Compared: mornings, afternoons.`);
});

test("slowTimes: tests at impossible times are never a part of the day", () => {
  const good = daily(9, [500, 500, 500]);
  const bad = [NaN, NaN, Infinity, -Infinity, 9e15, 1e300].map((at) => entry(at, 1));
  assert.deepEqual(slowTimes([...good, ...bad], none), TOO_FEW, "one real part");
  const two = [...good, ...daily(20, [500, 500, 500])];
  assert.deepEqual(slowTimes([...bad, ...two], none), slowTimes(two, none), "two real parts");
});

test("slowTimes: one dead test among good ones doesn't make a slow time", () => {
  const s = slowTimes([...daily(9, [500, 500, 500, 500, 500]), ...daily(20, [500, 0, 500, 500, 500], [20, 20, 0, 20, 20])], none);
  assert.equal(s.text, `${SAME} Compared: mornings, evenings.`);
});

test("slowTimes: doesn't blame a time that was dead only half of the time", () => {
  const s = slowTimes([...daily(9, [500, 500, 500, 500]), ...daily(20, [0, 500, 0, 500])], none);
  assert.equal(s.text, "No slow time of day stands out. Download varies too much to say. Upload is about the same. Compared: mornings, evenings.");
});

test("slowTimes: doesn't take a time for fast that was so only half of the time", () => {
  const s = slowTimes([...daily(9, [900, 100, 900, 100]), ...daily(20, [200, 200, 200, 200])], none);
  assert.equal(s.text, "No slow time of day stands out. Download varies too much to say. Upload is about the same. Compared: mornings, evenings.");
});

test("slowTimes: leaving out crowded tests can leave too few", () => {
  const evenings = daily(20, [100, 100, 100]);
  const es = [...daily(9, [500, 500, 500]), ...evenings];
  assert.deepEqual(slowTimes(es, new Set([evenings[1]!.at])), TOO_FEW);
});

test("slowTimes: crowded times that match no test change nothing", () => {
  const es = [...daily(9, [500, 500, 500]), ...daily(20, [100, 100, 100])];
  const odd = new Set([NaN, -1, 0, Infinity, es[0]!.at + 1, es[5]!.at - 1]);
  assert.equal(slowTimes(es, odd).brief, "Evenings have 80% slower download than mornings");
});

test("slowTimes: names with markup or odd Unicode neither show up nor split the tests", () => {
  const names = ["<img src=x onerror=alert(1)>", "__proto__", "constructor", "\u202Egnp.exe", "\uD83D", "Evenings"];
  const es = [...daily(9, [500, 500, 500]), ...daily(20, [100, 100, 100])];
  const s = slowTimes(es.map((e, i) => ({ ...e, name: names[i]! })), none);
  assert.equal(s.text, `Evenings (${hourName(18)} to ${hourName(0)}) have 80% slower download than mornings: usually 100 Mbps, not 500. Upload is about the same.`);
});

test("slowTimes: lists all four parts in the order of the day, whatever comes first", () => {
  const es = [20, 2, 14, 9].flatMap((h, i) => daily(h, [500 + i, 500 + i, 500 + i]));
  assert.equal(slowTimes(es, none).text, `${SAME} Compared: nights, mornings, afternoons, evenings.`);
});

test("slowTimes: compares exactly the parts with enough tests and days, in any order (random)", () => {
  let [yes, no] = [0, 0];
  seeds(300, (r, where) => {
    const es = randomEntries(r, Math.floor(r() * 25));
    const crowded = new Set(es.filter(() => r() < 0.2).map((e) => e.at));
    const good = PARTS.filter((_, p) => {
      const mine = es.filter((e) => !crowded.has(e.at) && Math.floor((e.at % DAY) / (6 * 3_600_000)) === p);
      return mine.length >= MIN_TESTS && new Set(mine.map((e) => Math.floor(e.at / DAY))).size >= MIN_DAYS;
    });
    const s = slowTimes(es, crowded);
    assert.equal(s.enough, good.length >= 2, `${where}: ${good}`);
    assert.doesNotMatch(s.text, /NaN|Infinity|undefined|null|-\d/, where);
    if (s.enough && s.text.startsWith("No slow")) assert.ok(s.text.endsWith(` Compared: ${good.join(", ").toLowerCase()}.`), `${where}: ${s.text}`);
    if (good.length === 2) assert.deepEqual(slowTimes(shuffled(r, es), crowded), s, `${where}, shuffled`);
    if (s.enough) yes++;
    else no++;
  });
  assert.ok(yes > 30 && no > 30, `both kinds must be tried: ${yes} and ${no}`);
});

test("slowTimes: a slow time always has a gap of 20% to 100% and the right two speeds (random)", () => {
  let slow = 0;
  seeds(300, (r, where) => {
    const [a, b] = [0, 1].map(() => 1 + Math.floor(r() * 2000)) as [number, number];
    const s = slowTimes([...daily(9, [a, a, a]), ...daily(20, [b, b, b])], none);
    const [low, high] = [Math.min(a, b), Math.max(a, b)];
    const gap = (high - low) / high;
    if (Math.abs(gap - 0.2) < 1e-9) return; // right on the edge, either is fine
    const name = a < b ? "Mornings have" : "Evenings have";
    const than = a < b ? "evenings" : "mornings";
    assert.equal(s.brief, gap > 0.2 ? `${name} ${Math.round(gap * 100)}% slower download than ${than}` : "No slow time of day stands out", `${where}: ${a} and ${b}`);
    if (gap > 0.2) slow++;
  });
  assert.ok(slow > 50, `only ${slow} slow ones tried`);
});

test("a history of 60,000 tests is summed up without running out of stack", () => {
  const es = Array.from({ length: 60_000 }, (_, i) => entry(Date.UTC(2020, 0, 1) + i * 3_600_000, i % 24 >= 18 ? 100 : 500, 1 + (i % 3)));
  assert.equal(slowTimes(es, none).brief.replace(/than \w+$/, "than"), "Evenings have 80% slower download than");
  assert.deepEqual(byHour(es)[18], { hour: 18, count: 2500, download: 100, upload: 1 });
  assert.deepEqual(summarize(es, { download: 500, upload: 0 }), [
    { name: "Download", plan: 500, usual: 500, slowest: 100, low: 15_000 },
    { name: "Upload", plan: 0, usual: 2, slowest: 1, low: null },
  ]);
});

test("nothing here changes or reorders the history it is given", () => {
  const es = deepFreeze([...daily(20, [300, 100, 200]), ...daily(9, [900, 700, 800])]);
  assert.equal(slowTimes(es, none).enough, true);
  assert.equal(quarter(es, "download", 1), 900);
  assert.equal(byHour(es)[20]!.download, 200);
  assert.deepEqual(downs(slowest(es, 2)), [100, 200]);
  assert.equal(summarize(es, NO_PLAN)[0]!.slowest, 100);
  assert.deepEqual(downs(within(es, 0, 0)), [300, 100, 200, 900, 700, 800]);
});

// The report

test("within: a period starts just after its first moment and ends now", () => {
  const now = time(20, 12);
  const start = now - 7 * DAY;
  const es = [now + 1, now, start + 1, start, start - 1].map((at) => entry(at, 1));
  assert.deepEqual(within(es, 7, now).map((e) => e.at), [now, start + 1]);
});

test("within: with the clock set back to 1970, only “All tests” still has them", () => {
  const es = daily(9, [1, 2, 3]);
  assert.deepEqual(PERIODS.map((p) => [p.name, within(es, p.days, 1000).length]), [["Last 7 days", 0], ["Last 30 days", 0], ["All tests", 3]]);
});

test("within: tests at impossible times are in no recent period", () => {
  const now = time(20, 12);
  const es = [entry(NaN, 1), entry(Infinity, 2), entry(now, 3), entry(-Infinity, 4)];
  assert.deepEqual(downs(within(es, 30, now)), [3]);
});

test("within: each longer period holds the shorter ones, in the same order (random)", () => {
  seeds(100, (r, where) => {
    const now = Date.UTC(2026, 0, 45);
    const es = Array.from({ length: 60 }, (_, i) => entry(now + Math.floor((r() * 50 - 48) * DAY), i));
    const [week, month, all] = PERIODS.map((p) => within(es, p.days, now));
    assert.deepEqual(all, es, where);
    assert.deepEqual(week, month!.filter((e) => week!.includes(e)), `${where}: the week in the month`);
    assert.deepEqual(month, es.filter((e) => month!.includes(e)), `${where}: the month in all`);
    const age = (e: Entry) => (now - e.at) / DAY;
    assert.equal(month!.length, es.filter((e) => age(e) >= 0 && age(e) < 30).length, where);
  });
});

test("summarize: a broken plan counts as no plan", () => {
  const es = daily(9, [0, 100], [0, 10]);
  for (const bad of [null, 5, "500", [], {}, { download: "500", upload: true }, { download: -500, upload: NaN }, { download: Infinity, upload: 1e6 + 1 }, { download: 0, upload: -0 }]) {
    const lines = summarize(es, cleanPlan(bad)).map((l) => [l.plan, l.low]);
    assert.deepEqual(lines, [[0, null], [0, null]], `plan ${JSON.stringify(bad)}`);
  }
});

test("summarize: a plan for upload only leaves download without a count", () => {
  const lines = summarize(daily(9, [1, 2, 3], [0, 13, 40]), { download: 0, upload: 20 });
  assert.deepEqual(lines, [
    { name: "Download", plan: 0, usual: 2, slowest: 1, low: null },
    { name: "Upload", plan: 20, usual: 13, slowest: 0, low: 2 },
  ]);
});

test("summarize: exactly 70% of the plan isn't under 70%, for any whole plan (random)", () => {
  seeds(2000, (r, where) => {
    const plan = 1 + Math.floor(10 ** (r() * 6));
    if (plan > 1_000_000) return;
    const edge = (plan * 7) / 10; // has one decimal at most, as saved speeds may
    const [down] = summarize([entry(1, edge), entry(2, +(edge - 0.01).toFixed(2))], { download: plan, upload: 0 });
    assert.equal(down!.low, 1, `${where}: plan ${plan}, tests ${edge} and 0.01 less`);
  });
});

test("summarize: a plan that all tests reach has a count of 0, not none", () => {
  assert.deepEqual(summarize(daily(9, [1e6, 1e6], [0.01, 0.01]), { download: 1e6, upload: 0.01 }).map((l) => [l.usual, l.slowest, l.low]), [[1e6, 1e6, 0], [0.01, 0.01, 0]]);
});

test("summarize: the slowest is a real test, and the order of tests doesn't matter (random)", () => {
  seeds(200, (r, where) => {
    const es = randomEntries(r, 1 + Math.floor(r() * 50));
    const plan = { download: randomSpeed(r), upload: randomSpeed(r) };
    const lines = summarize(es, plan);
    assert.deepEqual(summarize(shuffled(r, es), plan), lines, `${where}, shuffled`);
    (["download", "upload"] as const).forEach((key, i) => {
      const v = es.map((e) => e.result[key]);
      const line = lines[i]!;
      assert.ok(v.includes(line.slowest) && v.every((x) => x >= line.slowest), `${where}: ${key} slowest ${line.slowest}`);
      assert.ok(line.usual >= line.slowest && line.usual <= Math.max(...v), `${where}: ${key} usual ${line.usual}`);
      // If the slowest is under the line, it is counted; if it isn't, none is.
      if (plan[key]) assert.equal(line.low! > 0, line.slowest / plan[key] < 0.7, `${where}: ${key} low ${line.low}, plan ${plan[key]}`);
    });
  });
});

test("slowest: asks for 10 unless told, copes with more than there are, and with none", () => {
  const es = daily(9, [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual(downs(slowest(es)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([slowest(es, 1e9).length, slowest(es, 0).length, slowest([], 5).length], [12, 0, 0]);
});

test("slowest: dead tests come first, newest first, and sizes aren't compared as text", () => {
  const es = [entry(9, 1000), entry(8, 0), entry(7, 9), entry(6, 0), entry(5, 80), entry(4, 0)];
  assert.deepEqual(slowest(es, 5).map((e) => [e.at, e.result.download]), [[8, 0], [6, 0], [4, 0], [7, 9], [5, 80]]);
});

test("slowest: no test left out is slower than one shown (random)", () => {
  seeds(150, (r, where) => {
    const es = randomEntries(r, Math.floor(r() * 40));
    const n = Math.floor(r() * 15);
    const top = slowest(es, n);
    assert.equal(new Set(top).size, Math.min(n, es.length), where);
    const rest = es.filter((e) => !top.includes(e));
    assert.equal(rest.length + top.length, es.length, `${where}: made up a test`);
    const worst = Math.max(-1, ...downs(top));
    if (top.length) assert.ok(rest.every((e) => e.result.download >= worst), `${where}: left out one under ${worst}`);
  });
});
