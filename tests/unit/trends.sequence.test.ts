// Month comparisons over time: histories that grow, shrink and arrive in any
// order, clocks that are wrong or change, and tests that failed halfway.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { restore, toBackup } from "../../web/backup.ts";
import { NO_PLAN } from "../../web/plan.ts";
import type { Entry } from "../../web/record.ts";
import { monthName, trend } from "../../web/trends.ts";

const zoneBefore = process.env.TZ;
const setZone = (zone: string | undefined) => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
};
before(() => setZone("UTC"));
after(() => setZone(zoneBefore));
/** Runs `f` as if the device were in `zone`. */
function inZone<T>(zone: string, f: () => T): T {
  const was = process.env.TZ;
  setZone(zone);
  try {
    return f();
  } finally {
    setZone(was);
  }
}

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download: number, upload = 20, name?: string): Entry =>
  ({ at, result: { ping, download, upload, downloadPing: null, uploadPing: null }, ...(name !== undefined && { name }) });
interface Options { n?: number; days?: number; hour?: number; up?: number; name?: string }
/** `n` tests of the same speed, spread over the first `days` days of a month, by the device's clock. */
const tests = (y: number, m: number, down: number, { n = 10, days = n, hour = 20, up = 20, name }: Options = {}): Entry[] =>
  Array.from({ length: n }, (_, i) => entry(new Date(y, m - 1, 1 + (i % days), hour, i).getTime(), down, up, name));
/** The same shuffle every time. */
function shuffled<T>(list: T[], seed: number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 48271) % 2147483647;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const NONE = new Set<number>();
const see = (...lists: Entry[][]) => trend(lists.flat(), NONE);
const say = (...lists: Entry[][]) => see(...lists).text;
const marks = (es: Entry[]) => new Set(es.map((e) => e.at));
const id = (y: number, m: number) => y * 12 + m - 1;
const NOT_ENOUGH = "Not enough tests to compare months yet. It takes 10 tests on at least 5 days in each of two months, at the same time of day, such as evenings.";
const HALVED = "Compared with November: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.";

// --- Order ---

for (const [how, arrange] of [
  ["newest first, as the history is kept", (es: Entry[]) => es.toSorted((a, b) => b.at - a.at)],
  ["shuffled, as after merging two devices", (es: Entry[]) => shuffled(es, 7)],
] as const) {
  test(`order: ${how}, months are still told and drawn oldest first`, () => {
    const es = arrange([...tests(2026, 10, 30, { n: 3 }), ...tests(2026, 11, 100), ...tests(2026, 12, 50)]);
    assert.deepEqual(trend(es, NONE), {
      text: HALVED,
      name: "",
      months: [
        { month: id(2026, 10), count: 3, download: 30, upload: 20 },
        { month: id(2026, 11), count: 10, download: 100, upload: 20 },
        { month: id(2026, 12), count: 10, download: 50, upload: 20 },
      ],
    });
  });
}

test("order: times of day are listed from night to evening, whichever was tested first", () => {
  const all = [2, 8, 14, 20].flatMap((hour) => [...tests(2026, 11, 100, { hour }), ...tests(2026, 12, 100, { hour })]);
  assert.equal(say(all.toReversed()), "No clear change from November to December. Compared: nights, mornings, afternoons, evenings.");
});

test("order: changes at two times of day are told in the order of the day", () => {
  assert.equal(
    say(tests(2026, 12, 50, { hour: 20 }), tests(2026, 12, 130, { hour: 8 }), tests(2026, 11, 100, { hour: 20 }), tests(2026, 11, 100, { hour: 8 })),
    "Compared with November: Mornings in December had 30% faster download, usually 130 instead of 100 Mbps. Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("order: tests of two places taken in turns are not mixed", () => {
  const cabin = [...tests(2026, 11, 10, { name: "Cabin" }), ...tests(2026, 12, 10, { name: "Cabin" })];
  const home = [...tests(2026, 11, 100, { n: 11, name: "Home" }), ...tests(2026, 12, 50, { n: 11, name: "Home" })];
  const t = see(shuffled([...cabin, ...home], 3));
  assert.equal(t.name, "Home");
  assert.equal(t.text, HALVED);
  assert.deepEqual(t.months.map((m) => [m.count, m.download]), [[11, 100], [11, 50]]);
});

test("order: comparing leaves the history itself as it was", () => {
  const es = shuffled([...tests(2026, 11, 100), ...tests(2026, 12, 50)], 11);
  const copy = structuredClone(es);
  assert.equal(trend(Object.freeze(es) as Entry[], NONE).text, HALVED);
  assert.deepEqual(es, copy);
});

test("order: looking at another history in between does not carry over", () => {
  const slower = [...tests(2026, 11, 100), ...tests(2026, 12, 50)];
  const faster = [...tests(2026, 11, 50), ...tests(2026, 12, 75)]; // the same times and number of tests
  const texts = [slower, faster, slower].map((es) => say(es));
  assert.deepEqual(texts, [HALVED, "Compared with November: Evenings in December had 50% faster download, usually 75.0 instead of 50.0 Mbps.", HALVED]);
});

// --- A history that grows and shrinks ---

test("growing: the tenth test of the new month brings the verdict, and deleting it takes it away", () => {
  const old = tests(2026, 11, 100);
  const now = tests(2026, 12, 50);
  assert.deepEqual([9, 10, 9].map((n) => say(old, now.slice(0, n))), [NOT_ENOUGH, HALVED, NOT_ENOUGH]);
});

test("growing: ten tests in the new month do not make up for nine in the old one", () => {
  assert.equal(say(tests(2026, 11, 100, { n: 9 }), tests(2026, 12, 50, { n: 30 })), NOT_ENOUGH);
});

for (const [which, a, b] of [["old", 4, 10], ["new", 10, 4]] as const) {
  test(`growing: many tests on four days of the ${which} month wait for a fifth day`, () => {
    const at = (x: number, y: number) => say(tests(2026, 11, 100, { n: 20, days: x }), tests(2026, 12, 50, { n: 20, days: y }));
    assert.equal(at(a, b), NOT_ENOUGH);
    assert.equal(at(Math.max(a, 5), Math.max(b, 5)), HALVED);
  });
}

test("growing: ten tests over two times of day are not ten at one", () => {
  const split = (m: number, down: number) => [...tests(2026, m, down, { n: 9, hour: 8 }), ...tests(2026, m, down, { n: 9, hour: 20 })];
  const t = see(split(11, 100), split(12, 50));
  assert.equal(t.text, NOT_ENOUGH);
  assert.deepEqual(t.months.map((m) => m.count), [18, 18]);
});

test("growing: the first test of a new month keeps the last verdict and adds its bar", () => {
  const t = see(tests(2026, 10, 100), tests(2026, 11, 50), tests(2026, 12, 900, { n: 1 }));
  assert.equal(t.text, "Compared with October: Evenings in November had 50% slower download, usually 50.0 instead of 100 Mbps.");
  assert.deepEqual(t.months.at(-1), { month: id(2026, 12), count: 1, download: 900, upload: 20 });
});

test("growing: once the third month is full, the oldest one is no longer compared", () => {
  assert.equal(say(tests(2026, 10, 200), tests(2026, 11, 100), tests(2026, 12, 50)), HALVED);
});

test("growing: an upgrade halfway through a month shows only after a whole month of it", () => {
  const upgrade = [...tests(2026, 11, 100, { n: 5 }), ...tests(2026, 11, 300, { n: 11 }).slice(5)];
  // The typical speed is already 300, but 5 of 11 tests were at the old speed.
  assert.equal(say(tests(2026, 10, 100), upgrade), "No clear change from October to November. Compared: evenings.");
  const t = see(tests(2026, 10, 100), upgrade, tests(2026, 12, 300));
  assert.equal(t.text, "No clear change from November to December. Compared: evenings.");
  assert.deepEqual(t.months.map((m) => m.download), [100, 300, 300]);
});

test("growing: a few bad days at the end of a month do not make the month slow", () => {
  const bad = [...tests(2026, 12, 100, { n: 14 }).slice(0, 10), ...tests(2026, 12, 5, { n: 14 }).slice(10)];
  const t = see(tests(2026, 11, 100), bad);
  assert.equal(t.text, "No clear change from November to December. Compared: evenings.");
  assert.equal(t.months[1]!.download, 100);
});

test("growing: the place shown changes when another gets more tests", () => {
  const old = tests(2026, 11, 100, { n: 12, name: "Old flat" });
  const now = tests(2026, 12, 50, { n: 13, name: "New flat" });
  const names = [11, 13].map((n) => { const t = see(old, now.slice(0, n)); return [t.name, t.months.length, t.months[0]!.count]; });
  assert.deepEqual(names, [["Old flat", 1, 12], ["New flat", 1, 13]]);
});

test("growing: tests from before and after a name was cleared are one group", () => {
  const t = see(tests(2026, 11, 100), tests(2026, 12, 50, { name: "" }), tests(2026, 12, 900, { n: 15, name: "Office" }));
  assert.equal(t.name, "");
  assert.equal(t.text, HALVED);
});

test("growing: restoring the same backup twice does not turn nine tests into enough", () => {
  const es = [...tests(2026, 11, 100, { n: 9 }), ...tests(2026, 12, 50, { n: 9 })].reverse();
  const file = toBackup({ entries: es, plan: NO_PLAN, crowded: NONE, watches: [], found: null });
  const once = restore(file, [])!.entries;
  const t = see(restore(file, once)!.entries);
  assert.equal(t.text, NOT_ENOUGH);
  assert.deepEqual(t.months.map((m) => m.count), [9, 9]);
});

// --- Marks of crowded tests that come and go ---

test("crowded: marking one of ten tests takes the verdict away, and unmarking brings it back", () => {
  const now = tests(2026, 12, 50);
  const es = [...tests(2026, 11, 100), ...now];
  const texts = [NONE, marks([now[4]!]), NONE].map((c) => trend(es, c).text);
  assert.deepEqual(texts, [HALVED, NOT_ENOUGH, HALVED]);
});

test("crowded: marks left over from deleted tests change nothing", () => {
  const es = [...tests(2026, 11, 100), ...tests(2026, 12, 50)];
  assert.deepEqual(trend(es, new Set([5, es[0]!.at + 1, es.at(-1)!.at - 1])), see(es));
});

test("crowded: the place is chosen by the tests that count, not by all of them", () => {
  const office = tests(2026, 12, 900, { n: 25, hour: 9, name: "Office" });
  const home = [...tests(2026, 11, 100, { name: "Home" }), ...tests(2026, 12, 50, { name: "Home" })];
  const t = trend([...office, ...home], marks(office.slice(0, 10)));
  assert.equal(t.name, "Home");
  assert.equal(t.text, HALVED);
});

test("crowded: with every test marked there is nothing to name or draw", () => {
  const es = [...tests(2026, 11, 100, { name: "Home" }), ...tests(2026, 12, 50, { name: "Home" })];
  assert.deepEqual(trend(es, marks(es)), { text: NOT_ENOUGH, months: [], name: "" });
});

// --- Pauses between months ---

test("pauses: the same month a year earlier is compared, and both years are told", () => {
  assert.equal(say(tests(2025, 12, 100), tests(2026, 12, 50)),
    "Compared with December 2025: Evenings in December 2026 had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("pauses: thirteen months are too far apart", () => {
  const t = see(tests(2025, 11, 100), tests(2026, 12, 50));
  assert.equal(t.text, NOT_ENOUGH);
  assert.deepEqual(t.months.map((m) => m.month), [id(2025, 11), id(2026, 12)]);
});

test("pauses: from December to January without a change, both years are told", () => {
  assert.equal(say(tests(2025, 12, 100), tests(2026, 1, 100)), "No clear change from December 2025 to January 2026. Compared: evenings.");
});

test("pauses: a month tested only in the mornings is passed over for evenings", () => {
  assert.equal(say(tests(2026, 10, 100), tests(2026, 11, 10, { hour: 8 }), tests(2026, 12, 50)),
    "Compared with October: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("pauses: the latest month is compared even if two earlier ones are closer together", () => {
  assert.equal(say(tests(2026, 2, 100), tests(2026, 3, 100), tests(2026, 12, 50)),
    "Compared with March: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("pauses: after more than a year away, the last two months before it are compared", () => {
  assert.equal(say(tests(2024, 11, 100), tests(2024, 12, 50), tests(2026, 12, 900)), HALVED.replace("November", "November 2024").replace("December", "December 2024"));
});

test("pauses: the chart has the latest twelve months with tests, and none for a pause", () => {
  const list = [2, 3, 4, 5, 6, 9, 10, 11, 12].map((m) => [2025, m]).concat([1, 2, 3, 4, 5].map((m) => [2026, m])) as [number, number][];
  const t = see(...list.map(([y, m]) => tests(y, m, 100, { n: 1 })));
  assert.deepEqual(t.months.map((m) => m.month), list.slice(2).map(([y, m]) => id(y, m)));
});

test("pauses: months too old for the chart can still be the latest that compare", () => {
  const few = Array.from({ length: 12 }, (_, i) => tests(2026, 1 + i, 100, { n: 1 }));
  const t = see(tests(2025, 11, 100), tests(2025, 12, 50), ...few);
  assert.equal(t.text, HALVED.replace("November", "November 2025").replace("December", "December 2025"));
  assert.equal(t.months[0]!.month, id(2026, 1));
});

// --- Clocks ---

test("clocks: a test made while the clock said 1970 does not disturb the verdict", () => {
  const t = see([entry(0, 5)], tests(2026, 11, 100), tests(2026, 12, 50));
  assert.equal(t.text, HALVED);
  assert.deepEqual(t.months[0], { month: id(1970, 1), count: 1, download: 5, upload: 20 });
});

test("clocks: a full month dated years ahead does not hide the real comparison", () => {
  assert.equal(say(tests(2031, 5, 900), tests(2026, 11, 100), tests(2026, 12, 50)), HALVED.replace("November", "November 2026").replace("December", "December 2026"));
});

for (const zone of ["Pacific/Auckland", "America/Los_Angeles", "Asia/Kolkata"]) {
  test(`clocks: a month ends at midnight on the device's clock, in ${zone}`, () => {
    inZone(zone, () => {
      const midnight = new Date(2026, 11, 1).getTime();
      const t = see([entry(midnight, 50), entry(midnight - 1, 100)]);
      assert.deepEqual(t.months.map((m) => [m.month, m.download]), [[id(2026, 11), 100], [id(2026, 12), 50]]);
    });
  });
}

test("clocks: after a move to another time zone, the same tests are told in the new local time", () => {
  const es = inZone("America/New_York", () => [...tests(2026, 11, 100), ...tests(2026, 12, 50)]);
  assert.equal(inZone("America/New_York", () => say(es)), HALVED);
  // 8 pm in New York is 10 am the next day in Tokyo.
  assert.equal(inZone("Asia/Tokyo", () => say(es)), HALVED.replace("Evenings", "Mornings"));
});

test("clocks: evenings stay evenings when daylight saving ends between two months", () => {
  inZone("Europe/Berlin", () => {
    // 18:05 is 16:05 UTC in September and 17:05 UTC in November.
    assert.equal(say(tests(2026, 9, 100, { hour: 18 }), tests(2026, 11, 50, { hour: 18 })),
      "Compared with September: Evenings in November had 50% slower download, usually 50.0 instead of 100 Mbps.");
  });
});

test("clocks: tests at a fixed UTC time move from evening to afternoon when daylight saving ends", () => {
  const fixed = (m: number, down: number) => Array.from({ length: 10 }, (_, d) => entry(Date.UTC(2026, m - 1, 5 + d, 22, 30), down));
  const es = [...fixed(10, 100), ...fixed(12, 50)]; // 18:30, then 17:30 in New York
  assert.equal(inZone("America/New_York", () => say(es)), NOT_ENOUGH);
  assert.equal(inZone("UTC", () => say(es)), "Compared with October: Evenings in December had 50% slower download, usually 50.0 instead of 100 Mbps.");
});

test("clocks: the hour that comes twice in autumn is still one day", () => {
  inZone("America/New_York", () => {
    // 1:30 twice on November 1, then three more nights: ten tests on four days.
    const twice = [entry(Date.UTC(2026, 10, 1, 5, 30), 50), entry(Date.UTC(2026, 10, 1, 6, 30), 50)];
    const nights = tests(2026, 11, 50, { n: 12, days: 4, hour: 1 }).filter((e) => new Date(e.at).getDate() > 1);
    const old = tests(2026, 10, 100, { hour: 1 });
    assert.equal(say(old, twice, nights), NOT_ENOUGH);
    const fifth = entry(new Date(2026, 10, 5, 1).getTime(), 50);
    assert.equal(say(old, twice, nights, [fifth]), "Compared with October: Nights in November had 50% slower download, usually 50.0 instead of 100 Mbps.");
  });
});

for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
  test(`clocks: months keep their own name and year in ${zone}`, () => {
    inZone(zone, () => {
      const names = [id(2025, 12), id(2026, 1)].map((m) => [monthName(m), monthName(m, true).replace(/[^\w ]/g, "")]); // the apostrophe is up to the browser
      assert.deepEqual(names, [["December", "Dec 25"], ["January", "Jan 26"]]);
    });
  });
}

// --- Tests that failed halfway ---

test("failures: a month of uploads that never got going leaves only the download to tell", () => {
  assert.equal(say(tests(2026, 11, 100), tests(2026, 12, 50, { up: 0 })), HALVED);
});

test("failures: speed after a month without any is not told as a change", () => {
  assert.equal(say(tests(2026, 11, 0, { up: 0 }), tests(2026, 12, 50)), "No clear change from November to December. Compared: evenings.");
});

test("failures: only the time of day that got worse is told", () => {
  assert.equal(say(tests(2026, 11, 100, { hour: 8 }), tests(2026, 11, 100), tests(2026, 12, 100, { hour: 8 }), tests(2026, 12, 50)), HALVED);
});
