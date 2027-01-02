// Steadiness with more idle pings, Wi-Fi before the plan, full lines before the provider, and why a test failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FailedError, type Failure, type Latency, LoadError, RefusedError, type Result, UploadError } from "../../engine/index.ts";
import { failureOf, StalledError, StatusError } from "../../engine/session.ts";
import { answer, type Evidence, failText } from "../../web/answer.ts";
import { unsteady } from "../../web/diagnose.ts";
import type { Found, Hour } from "../../web/finder.ts";
import { guide, type Known } from "../../web/guide.ts";
import type { KeptCheck } from "../../web/wifi.ts";

const NOW = Date.UTC(2026, 11, 30, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lat = (median: number, spikes = 0, count = 30): Latency => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count });
const line = (o: Partial<Result> = {}): Result => ({ ping: lat(12, 0, 50), download: 300, upload: 40, downloadPing: lat(15), uploadPing: lat(16), ...o });
const NO = { download: 0, upload: 0 };
const say = (r: Result, k: Partial<Evidence> = {}, name?: string) =>
  answer({ at: NOW, result: r, ...(name && { name }) }, { entries: [], crowded: new Set(), plan: NO, watches: [], found: null, wifi: null, home: null, ...k }, NOW);
const lost = (near?: number, o: Partial<KeptCheck> = {}): KeptCheck => ({ at: NOW - HOUR, cable: true, kind: "lost", headline: "Your Wi-Fi loses speed on the way to “Den”.", ...(near && { near: { download: near, upload: 40 } }), ...o });

test("more idle pings don't hide spikes, neither their own nor those under load", () => {
  const is = (idle: [number, number], down: [number, number]) => unsteady(line({ ping: lat(12, ...idle), downloadPing: lat(15, ...down) })) !== null;
  assert.equal(is([0, 50], [5, 30]), true, "5 of 60 under load");
  assert.equal(is([0, 50], [3, 30]), false);
  assert.equal(is([4, 50], [0, 30]), true, "8% of the idle ones");
  assert.equal(is([3, 50], [0, 30]), false);
  assert.deepEqual(unsteady(line({ ping: lat(12, 5, 50) })), { spikes: 5, count: 110, max: 312 }, "the words still give all pings");
  // As before in tests with 20 of them.
  assert.deepEqual([is([2, 20], [0, 60]), is([3, 20], [0, 60]), is([0, 20], [4, 30]), is([0, 20], [3, 30])], [false, true, true, false]);
});

test("speed that the Wi-Fi loses isn't put down to the plan", () => {
  const a = say(line({ download: 12 }), { wifi: lost(300) });
  assert.match(a.says, /your download isn't fast\. Your Wi-Fi is likely why\.$/);
  assert.match(a.reasons.join(), /^Wi-Fi check on/);
  assert.equal(a.next?.go, "walk");
  assert.match(say(line({ download: 12, upload: 3 }), { plan: { download: 0, upload: 3 }, wifi: lost(300) }).says, /Wi-Fi is likely part of it/);
  const plan = (k: Partial<Evidence>, name?: string) => assert.equal(say(line({ download: 12 }), k, name).next?.go, "plan", JSON.stringify(k));
  plan({});
  plan({ wifi: lost(13) }); // as fast as beside the router
  plan({ wifi: lost(300), link: "cable" });
  plan({ wifi: lost(300) }, "By the router");
  plan({ wifi: lost(300, { at: NOW - 31 * DAY }) });
  assert.doesNotMatch(say(line({ download: 12 }), { wifi: lost(300), link: "mobile" }).says, /Your Wi-Fi/);
});
test("the guide says the same of the same tests", () => {
  const slow = (wifi: KeptCheck, name?: string, download = 12) => guide("slow", { entries: [1, 2, 3].map((d) => ({ at: NOW - d * DAY, result: line({ download }), ...(name && { name }) })), crowded: new Set(), plan: NO, watches: [], found: null, wifi, now: NOW });
  for (const speed of [3, 12]) assert.equal(slow(lost(300), undefined, speed).next.go, "walk");
  assert.match(slow(lost(300)).evidence.join(), /Wi-Fi check on/);
  assert.equal(slow(lost(13)).next.go, "plan");
  assert.equal(slow(lost(300), "By the router").next.go, "plan");
  const same = slow(lost(12, { kind: "same", headline: "“Den” is about as fast as the cable." }));
  assert.equal(same.next.go, "plan");
  assert.match(same.evidence.join(), /as fast as the cable/);
});

const QUIET = [3600, 10, 1, 3600, 0, 300, 0, 290], BUSY = [3600, 1000, 100, 3600, 1800, 300, 280, 5];
/** Slow in every fourth hour: on the line, at home, or with pings lost on the line. */
const finder = (bad: number[][], use?: number[]): Found => ({
  id: "a", made: NOW, outages: [],
  hours: Array.from({ length: 48 }, (_, i): Hour => ({
    at: NOW - (48 - i) * HOUR, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 1, internetPing: 12,
    steps: i % 4 ? [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]] : bad, ...(use && !(i % 4) && { use }),
  })),
});
const ON_LINE = [[1800, 0, 0], [1800, 0, 300], [1800, 0, 300]];
test("slow pings on the line are put down to big transfers if the tests show those", () => {
  const calls = (found: Found, busy = 200) => guide("calls", { entries: [1, 2, 3].map((d) => ({ at: NOW - d * DAY, result: line({ uploadPing: lat(busy) }) })), crowded: new Set(), plan: NO, watches: [], found, wifi: null, now: NOW } satisfies Known);
  for (const use of [undefined, BUSY]) {
    const a = calls(finder(ON_LINE, use));
    assert.match(a.says, /^Likely big transfers/);
    assert.match(a.next.text, /Smart Queue/);
    assert.match(a.evidence[0]!, /^Problem finder.*slow pings in 12 of 48 hours/);
    assert.match(a.evidence[1]!, /^Ping rose by 60 ms or more during 3 of 3 tests/);
  }
  const quiet = calls(finder(ON_LINE, QUIET));
  assert.match(quiet.says, /your provider, as it was also slow while your home was quiet/);
  assert.match(quiet.evidence[1]!, /^In 12 of 12 slow hours/);
  assert.equal(quiet.next.go, "times");
  assert.match(calls(finder(ON_LINE), 20).says, /unless big transfers at home fill it/, "the tests show none");
  assert.match(calls(finder([[1800, 0, 300], [1800, 0, 300], [1800, 0, 300]])).says, /^Likely at home/);
  assert.match(calls(finder([[1800, 0, 0], [1800, 90, 0], [1800, 90, 0]])).says, /unless big transfers/, "lost pings stay as they were");
});

test("the engine tells an error of the site from a connection that fails and data that stops", () => {
  const found = [new StatusError("Ping failed: HTTP 404"), new TypeError("Failed to fetch"), new DOMException("late", "TimeoutError"), new StalledError("Upload stalled"), new Error("x"), "offline", undefined].map(failureOf);
  assert.deepEqual(found, ["site", "reach", "reach", "stall", undefined, undefined, undefined]);
});
test("a failed test says whose trouble it is, as far as that is known", () => {
  const text = (failure?: Failure, online = true) => failText(new FailedError("raw words", failure), online);
  assert.match(text("site"), /^This site answered with an error.*not your connection.*\(raw words\)$/);
  assert.match(text("site", false), /^This site answered/);
  assert.match(text("reach"), /^The connection to this site failed.*other sites.*\(raw words\)$/);
  assert.match(text("reach", false), /^You're offline/);
  assert.match(text("stall"), /^Data stopped moving.*drop monitor.*\(raw words\)$/);
  assert.equal(text(), "The test couldn't finish (raw words). Check your connection and try again.");
  assert.match(failText(new UploadError("Upload stalled", { ping: lat(12), download: 9, downloadPing: null }, "stall"), true), /^Data stopped moving/);
  assert.match(failText(new LoadError("x"), true), /reload the page/);
  assert.match(failText(new LoadError("x"), false), /^You're offline/);
  assert.doesNotMatch(failText(new RefusedError({ reason: "hourly", retryAfter: 60 }), true), /connection|error/);
});
