// The home's use of its line and the finder's speed tests: read, kept and put in words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Found, type Hour, loadFound, lowTests, merge, packFound, providerUse, readFinderFile, saveFound, since, type SpeedTest, testNote, testsText, unpackFound, useText } from "../../web/finder.ts";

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
