// The home's use of its line and the finder's speed tests: read, kept and put in words.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fairTests, type Found, type Hour, loadFound, lowTests, merge, packFound, plannedTests, providerTests, providerTroubles, providerUse, readFinderFile, saveFound, since, type SpeedTest, testNote, testsText, troubleText, unpackFound, useText } from "../../web/finder.ts";
import { summarizeFinder } from "../../web/report.ts";

const H = 3_600_000;
const T = 500_000 * H;
const calm = [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]];
const slowLine = [[1800, 0, 0], [1800, 0, 300], [1800, 0, 300]]; // the first step was fine
const slowHome = [[1800, 0, 300], [1800, 0, 300], [1800, 0, 300]];
const hour = (n: number, more: Partial<Hour> = {}): Hour => ({ at: T + n * H, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, steps: calm, ...more });
const file = (f: object) => JSON.stringify({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 99 * H, outages: [], hours: [hour(0)], ...f });
const speedTest = (n: number, more: Partial<SpeedTest> = {}): SpeedTest => ({ at: T + n * H, down: 90, up: 20, ping: 12, jitter: 1, data: 5e8, home: "quiet", ...more });
const BUSY = [3600, 1000, 100, 3600, 1800, 300, 280, 5], QUIET = [3600, 10, 1, 3600, 0, 300, 0, 290], MIXED = [3600, 10, 1, 3600, 900, 300, 100, 100];
const slow = (use: number[][], steps = slowLine) => readFinderFile(file({ hours: use.map((u, i) => hour(i, { steps, ...(u.length && { use: u }) })) }))!;

test("explains slow hours by the home's use, and never guesses", () => {
  assert.deepEqual(useText(slow([BUSY, BUSY, BUSY, QUIET])).slice(1), ["In 3 of 4 slow hours your home was using most of the line.", "In 1 of 4 slow hours the line was slow while your home was quiet."]);
  assert.deepEqual(useText(slow([BUSY]))[0], "Your router counted 1.0 GB received and 100 MB sent, in 100% of the time watched and without the finder's own speed tests.");
  assert.deepEqual(useText(slow([BUSY]))[1], "In 1 of 1 slow hour your home was using most of the line.");
  // No counter, half an hour of it, or only half of the slow pings: not known.
  for (const u of [[], [3600, 10, 1, 1700, 0, 300, 0, 290], [3600, 10, 1, 3600, 0, 200, 0, 190], [3600, 10, 1, 0, 0, 0, 0, 0]]) {
    const said = useText(slow([BUSY, u]));
    assert.deepEqual(said.slice(1), ["In 1 of 1 slow hour your home was using most of the line.", "For 1 more, it isn't known what your home was using."], JSON.stringify(u));
    assert.equal(providerUse(slow([u])), "");
  }
  assert.deepEqual(useText(slow([[], []])), []);
  assert.equal(useText(slow([MIXED])).length, 1); // neither busy nor quiet
  assert.equal(useText(slow([QUIET], slowHome)).length, 1); // the trouble was before the router
  assert.equal(providerUse(slow([BUSY])), "");
  assert.match(providerUse(slow([BUSY, QUIET, []])), /^In 1 of 2 slow hours, the line was slow while the home used at most 5%.* In 1, the home was using more than half of it\. For 1 more, the use isn't known\./);
});

test("speed tests in words", () => {
  const f = readFinderFile(file({ tests: [speedTest(3, { down: 40, low: true, again: true, home: "unknown" }), speedTest(1), speedTest(2, { down: 41, low: true })] }))!;
  assert.deepEqual(f.tests!.map((t) => t.down), [90, 41, 40]);
  assert.equal(testsText(f), "The finder ran 3 speed tests. Typically 41.0 Mbps down, 20.0 Mbps up and a ping of 12 ms. Once the speed was under 80% of usual, and still was 10 minutes later.");
  assert.equal(lowTests(f).length, 1);
  assert.equal(testNote(f.tests![2]!), "Low, for the second time. Home use unknown");
  assert.equal(testNote(speedTest(1, { again: true, home: "busy", crowded: true })), "Not low any more. Home was using the line. Others were testing");
  assert.equal(testsText(readFinderFile(file({}))!), "");
});

test("damaged and hostile parts are left out", () => {
  for (const use of [null, 5, "x", [], [1, 2], Array(9).fill(1), Array(8).fill("1"), [0, 0, 0, 0, 0, 0, 0, 0], [-1, 0, 0, 0, 0, 0, 0, 0], [9999, 0, 0, 0, 0, 0, 0, 0], [100, 0, 0, 200, 0, 0, 0, 0], [100, 0, 0, 90, 95, 0, 0, 0], [100, 0, 0, 90, 5, 5, 3, 3], [100, 1e300, 0, 0, 0, 0, 0, 0]])
    assert.deepEqual(readFinderFile(file({ hours: [hour(0, { use: use as number[] })] }))!.hours, [hour(0)], JSON.stringify(use));
  const bad = [null, 5, {}, speedTest(1, { down: 0 }), speedTest(1, { up: -1 }), speedTest(1, { ping: "<b>" as unknown as number }), speedTest(1, { at: 0 }), speedTest(1, { down: 1e9 })];
  assert.equal(readFinderFile(file({ tests: bad }))!.tests, undefined);
  assert.deepEqual(readFinderFile(file({ tests: [{ ...speedTest(1), home: "<img>", low: "yes", port: -5, downPing: null, counter: "ok", extra: "<script>" }] }))!.tests, [speedTest(1, { home: "unknown" })]);
  assert.equal(readFinderFile(file({ tests: Array.from({ length: 9000 }, (_, i) => speedTest(i)) }))!.tests!.length, 2 * 24 * 91);
  assert.equal(readFinderFile(file({ tests: [speedTest(1), speedTest(1)] }))!.tests!.length, 1);
});

test("saved, merged and cut like the rest", () => {
  const f = readFinderFile(file({ hours: [hour(0), hour(1, { use: BUSY })], tests: [speedTest(0), speedTest(30, { downPing: 40, port: 1000 })] }))!;
  let kept = "";
  const store = { getItem: () => kept, setItem: (_: string, v: string) => void (kept = v), removeItem() {} };
  saveFound(store, f);
  assert.deepEqual(loadFound(store), f);
  assert.deepEqual(unpackFound({ ...packFound(f), use: [5, "x"] })!.hours, [hour(0), hour(1)]);
  assert.deepEqual(packFound(f).hours, packFound({ ...f, hours: [hour(0), hour(1)] }).hours); // older pages read these
  const more = merge(f, readFinderFile(file({ made: T + 100 * H, hours: [hour(2, { use: QUIET })], tests: [speedTest(30), speedTest(31)] }))!);
  assert.deepEqual([more.hours.map((h) => h.use?.[1]), more.tests!.map((t) => t.at)], [[undefined, 1000, 10], [T, T + 30 * H, T + 31 * H]]);
  assert.deepEqual(since(f, 1, T + 31 * H).tests!.map((t) => t.at), [T + 30 * H]);
  const plain: Found = readFinderFile(file({}))!;
  assert.ok(!("tests" in merge(plain, plain)) && !("tests" in packFound(plain)));
});

test("says the same about the home's use as the finder's report", () => {
  const cases = JSON.parse(readFileSync(new URL("../../server/cmd/finder/testdata/usage.json", import.meta.url), "utf8")) as { name: string; hours: Partial<Hour>[]; remark: boolean; use: string[] }[];
  assert.ok(cases.length >= 10);
  for (const c of cases) {
    const f = readFinderFile(file({ hours: c.hours.map((h, i) => hour(i, h)) }))!;
    assert.equal(troubleText(f).some((s) => s.startsWith("Slow pings on the line often come from")), c.remark, c.name);
    assert.deepEqual(useText(f), c.use, c.name);
  }
});

test("the provider's report blames use at home only if that isn't ruled out", () => {
  const blames = (f: Found) => providerTroubles(f).includes("Heavy use at home can cause this too.");
  assert.match(providerTroubles(slow([QUIET, QUIET])), /^In 2 of 2 hours, at least 5% of pings took 60 ms longer than usual after the home router\.$/);
  for (const use of [[QUIET, BUSY], [QUIET, MIXED], [QUIET, []], [BUSY], [[]]]) assert.ok(blames(slow(use)), JSON.stringify(use));
});

test("low tests over Wi-Fi or a full port aren't put down to the provider", () => {
  const low = { low: true, again: true, down: 40 };
  const read = (...tests: SpeedTest[]) => readFinderFile(file({ tests }))!;
  const usual = (more: Partial<SpeedTest>) => [1, 2, 3, 4, 5].map((n) => speedTest(n, more));
  const text = (more: Partial<SpeedTest>) => testsText(read(...usual(more), speedTest(6, { ...low, ...more })));
  assert.match(text({ how: "wifi" }), /still was 10 minutes later\. It was over Wi-Fi, which may be the reason\.$/);
  for (const how of ["cable", "unknown", undefined] as const) assert.match(text({ ...(how && { how }) }), /still was 10 minutes later\.$/);
  // Mixed: the provider gets those by cable, and hears that there were others.
  const mixed = read(...usual({ how: "cable" }), speedTest(6, { ...low, how: "wifi" }), speedTest(7, { ...low, how: "cable" }));
  assert.deepEqual(lowTests(fairTests(mixed).found).map((t) => t.how), ["cable"]);
  assert.match(providerTests(mixed), /^The finder ran 6 speed tests\..* Once the speed was under 80% .* later\. 1 more test ran over Wi-Fi at home and is left out here\.$/);
  const all = read(...usual({ how: "wifi" }));
  assert.ok(fairTests(all).unfair && /All of them ran over Wi-Fi at home, which may have been the limit/.test(providerTests(all)));
  assert.equal(providerTests(read(...usual({}))), testsText(read(...usual({}))));
  // The port got slower, as with a bad cable. It explains a slow download, and not a slow upload.
  const port = { how: "cable", port: 100 } as const;
  const was = [1, 2, 3, 4, 5].map((n) => speedTest(n, { down: 400 }));
  assert.match(testsText(read(...was, speedTest(6, { ...low, ...port, down: 94 }))), /It was about as fast as the computer's network port, which may be the reason\. The computer's network port runs at 100 Mbps/);
  assert.doesNotMatch(testsText(read(...was, speedTest(6, { ...low, ...port, down: 94, up: 2 }))), /may be the reason/);
  assert.match(testNote(speedTest(1, { ...port, down: 94 })), /About as fast as the computer's port, 100 Mbps$/);
  assert.match(testNote(speedTest(1, { how: "wifi" })), /Over Wi-Fi$/);
  const plan = { download: 500, upload: 50 };
  assert.deepEqual(summarizeFinder([speedTest(1, { ...port, down: 94 }), speedTest(2, { down: 94 })], plan).map((l) => l.low), [1, 2]);
  // Kept like the rest, and nonsense is dropped.
  assert.deepEqual(unpackFound(JSON.parse(JSON.stringify(packFound(mixed)))), mixed);
  assert.ok(!("how" in readFinderFile(file({ tests: [{ ...speedTest(1), how: "<b>" }] }))!.tests![0]!));
});

test("tests that someone at home asked for don't count as usual", () => {
  const mine = [speedTest(1), speedTest(2)], asked = [speedTest(3, { down: 2, asked: true }), speedTest(4, { down: 3, asked: true })];
  const f = unpackFound(JSON.parse(JSON.stringify(packFound(readFinderFile(file({ tests: [...mine, ...asked] }))!))))!;
  assert.deepEqual(f.tests!.map((t) => t.asked === true), [false, false, true, true]);
  assert.equal(plannedTests(f).length, 2);
  assert.equal(testsText(f), `${testsText(readFinderFile(file({ tests: mine }))!)} Someone at home asked for 2 more tests, which don't count as usual.`);
  assert.equal(testsText(readFinderFile(file({ tests: asked.slice(0, 1) }))!), "Someone at home asked for 1 speed test, which doesn't count as usual.");
  assert.match(testNote(f.tests!.at(-1)!), /Someone at home asked for it$/);
});
