import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { measurePing, probe, watchPing } from "../../engine/ping.ts";
import { elapsed, latency, median, recent, throughput } from "../../engine/stats.ts";
import type { Sample, Session } from "../../engine/types.ts";

/** Samples from [ms, bytes] pairs. 1 Mbps is 125 bytes per ms. */
const at = (...points: [number, number][]): Sample[] => points.map(([t, bytes]) => ({ t, bytes }));

describe("elapsed", () => {
  const cases: [string, Sample[], number][] = [
    ["data already in the first sample counts from that sample", at([5000, 10], [5100, 20], [5300, 30]), 300],
    ["a stall after data has flowed still counts", at([0, 0], [100, 0], [200, 9], [900, 9]), 800],
  ];
  for (const [name, samples, want] of cases) test(name, () => assert.equal(elapsed(samples), want));
});

describe("throughput", () => {
  test("a megabit is 1,000,000 bits, not 1,048,576", () => {
    assert.equal(throughput(at([0, 0], [1000, 1_000_000]), 0), 8);
  });

  test("the documented 2 s warm-up is dropped and the next 8 s averaged", () => {
    // 5 Mbps while ramping up, then 4 s at 100 and 4 s at 200.
    const samples = at([0, 0], [1000, 625_000], [2000, 1_250_000], [6000, 51_250_000], [10_000, 151_250_000]);
    assert.equal(throughput(samples, 2000), 150);
  });

  test("a sample exactly at the end of warm-up is where measuring starts", () => {
    assert.equal(throughput(at([0, 0], [1000, 500], [2000, 1_250_500], [3000, 6_250_500]), 1000), 25);
  });

  test("a sample 1 ms short of the end of warm-up is still warm-up", () => {
    assert.equal(throughput(at([0, 0], [999, 500], [2000, 1_250_500], [3000, 6_250_500]), 1000), 40);
  });

  test("without warm-up the first data counts, but the idle time before it doesn't", () => {
    assert.equal(throughput(at([0, 0], [4000, 0], [5000, 2_500_000]), 0), 20);
  });

  test("warm-up is counted from the first sample when the clock starts late and data is already there", () => {
    // Upload samples carry the server's own clock and count.
    assert.equal(throughput(at([90_000, 700], [91_000, 1700], [92_000, 1_251_700]), 1000), 10);
  });

  test("one sample after warm-up isn't enough to measure", () => {
    assert.throws(() => throughput(at([0, 0], [500, 10], [1000, 20]), 1000), { message: "The test ended before warm-up finished" });
  });

  test("no data is reported as that, even when the test also ended during warm-up", () => {
    assert.throws(() => throughput(at([0, 0], [100, 0]), 2000), { message: "No data was transferred" });
  });
});

describe("recent", () => {
  const cases: [string, Sample[], number | undefined, number][] = [
    ["two samples at the same instant show 0, not Infinity", at([300, 0], [300, 5000]), undefined, 0],
    ["the default window reaches back exactly 1 s", at([0, 0], [1, 125_000], [1001, 1_375_000]), undefined, 10],
    ["a sample just outside the window is left out", at([0, 0], [2, 1_000_000], [502, 1_125_000], [1002.5, 2_376_250]), undefined, 20],
    ["a chosen window replaces the default", at([0, 0], [800, 0], [1000, 750_000]), 200, 30],
    ["before a full window has passed, everything so far counts", at([0, 0], [100, 25_000], [200, 100_000]), undefined, 4],
  ];
  for (const [name, samples, window, want] of cases) test(name, () => assert.equal(recent(samples, window), want));

  // On a badly clogged line each upload ping, which brings the byte count, takes over a second.
  test("samples further apart than the window still show the speed", () => {
    assert.equal(recent(at([0, 0], [1250, 1_562_500], [2500, 3_125_000])), 10);
  });
});

describe("median", () => {
  const cases: [string, number[], number][] = [
    ["of two values is halfway between them", [10, 5], 7.5],
    ["sorts by size, not as text", [100, 9, 20], 20],
    ["of an even count averages the middle two only", [1000, 3, 1, 4], 3.5],
  ];
  for (const [name, xs, want] of cases) test(`median ${name}`, () => assert.equal(median(xs), want));

  test("median leaves the caller's list in its order", () => {
    const xs = [3, 1, 2];
    median(xs);
    assert.deepEqual(xs, [3, 1, 2]);
  });
});

describe("latency", () => {
  // A spike is more than half as much again as the median, plus 10 ms.
  const spikes: [string, number[], number][] = [
    ["exactly at the limit isn't a spike", [20, 20, 20, 40], 0],
    ["just over the limit is a spike", [20, 20, 20, 40.5], 1],
    ["a few ms on a very fast link aren't a spike", [1, 1, 1, 11], 0],
    ["a slow link gets proportionally more room", [200, 200, 200, 305], 0],
    ["a probe far below the median isn't a spike", [100, 100, 100, 1], 0],
  ];
  for (const [name, rtts, want] of spikes) test(name, () => assert.equal(latency(rtts).spikes, want));

  test("jitter is the median distance from the median, not an average or a range", () => {
    assert.equal(latency([10, 20, 60]).jitter, 10);
  });

  test("a single probe is a whole answer without jitter", () => {
    assert.deepEqual(latency([7.5]), { median: 7.5, min: 7.5, max: 7.5, jitter: 0, spikes: 0, count: 1 });
  });
});

// A pretend browser: its clock only moves when a test lets it.
interface Reply {
  /** Ms the script waits for the answer. */
  wall?: number;
  /** The browser's own timing: [requestStart, responseStart]. Left out: none recorded. */
  timing?: [number, number];
  protocol?: string;
  /** Ms after the answer until the timing is listed. */
  late?: number;
  status?: number;
  body?: string;
  hang?: boolean;
}
type Timer = { at: number; run: () => void };

const real = {
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
  location: Object.getOwnPropertyDescriptor(globalThis, "location"),
  timeout: AbortSignal.timeout,
};
const LIST_LIMIT = 250; // what browsers keep unless told otherwise
let clock = 0;
let timers: Timer[] = [];
let entries: { name: string; requestStart: number; responseStart: number; nextHopProtocol: string }[] = [];
let requests: { url: string; cache?: string; at: number }[] = [];
let reply: (n: number) => Reply;

const flush = () => new Promise<void>((r) => setImmediate(r));
const after = (ms: number, run: () => void) => void timers.push({ at: clock + ms, run });

/** Lets `ms` pass, running whatever falls due on the way. */
async function pass(ms: number) {
  const end = clock + ms;
  for (;;) {
    await flush();
    const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    timers.splice(timers.indexOf(next), 1);
    clock = next.at;
    next.run();
  }
  clock = end;
}

/** Lets time pass until `p` is settled. */
async function finish<T>(p: Promise<T>): Promise<T> {
  let settled = false;
  p.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < 2000; i++) {
    await flush();
    if (settled) return p;
    assert.ok(timers.length > 0, "waiting for something that never comes");
    await pass(Math.min(...timers.map((t) => t.at)) - clock);
  }
  assert.fail("never finished");
}

const own = { now: Object.getOwnPropertyDescriptor(performance, "now"), clear: Object.getOwnPropertyDescriptor(performance, "clearResourceTimings"), list: Object.getOwnPropertyDescriptor(performance, "getEntriesByName") };
const stub = (o: object, key: string, value: unknown) => Object.defineProperty(o, key, { value, configurable: true, writable: true });
const restore = (o: object, key: string, was?: PropertyDescriptor) => {
  delete (o as Record<string, unknown>)[key];
  if (was) Object.defineProperty(o, key, was);
};

function fakeFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const r = reply(requests.length);
  requests.push({ url, cache: init.cache, at: clock });
  return new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason));
    if (r.hang) return;
    after(r.wall ?? 5, () => {
      const [requestStart, responseStart] = r.timing ?? [0, 0];
      const entry = { name: new URL(url, "https://speed.test/page").href, requestStart, responseStart, nextHopProtocol: r.protocol ?? "http/1.1" };
      const list = () => void (entries.length < LIST_LIMIT && entries.push(entry));
      if (r.timing) r.late ? after(r.late, list) : list();
      resolve(new Response(r.body ?? "", { status: r.status ?? 200 }));
    });
  });
}

const session = (pings: number): Session => ({
  server: "https://speed.test", duration: 8, warmup: 2, streams: 5, pings, test: "https://speed.test/api/test/abc", sockets: false,
});

describe("ping", () => {
  beforeEach(() => {
    clock = 1000;
    timers = [];
    entries = [];
    requests = [];
    reply = () => ({});
    globalThis.fetch = fakeFetch as typeof fetch;
    globalThis.setTimeout = ((run: () => void, ms = 0) => after(ms, run)) as unknown as typeof setTimeout;
    stub(globalThis, "location", { href: "https://speed.test/page" });
    stub(performance, "now", () => clock);
    stub(performance, "clearResourceTimings", () => void (entries = []));
    stub(performance, "getEntriesByName", (name: string) => entries.filter((e) => e.name === name));
    AbortSignal.timeout = (ms) => {
      const c = new AbortController();
      after(ms, () => c.abort(new DOMException("too slow", "TimeoutError")));
      return c.signal;
    };
  });
  afterEach(() => {
    globalThis.fetch = real.fetch;
    globalThis.setTimeout = real.setTimeout;
    AbortSignal.timeout = real.timeout;
    restore(globalThis, "location", real.location);
    restore(performance, "now", own.now);
    restore(performance, "clearResourceTimings", own.clear);
    restore(performance, "getEntriesByName", own.list);
  });

  test("the browser's network timing wins over the script's clock", async () => {
    reply = () => ({ wall: 90, timing: [1010, 1022.5], protocol: "h2", body: "{\"t\":1}" });
    assert.deepEqual(await finish(probe("https://speed.test/x")), { rtt: 12.5, body: "{\"t\":1}", protocol: "h2" });
  });

  const fallbacks: [string, [number, number] | undefined, string][] = [
    ["no timing was recorded", undefined, ""],
    ["the browser hides the request's start", [0, 1040], "http/1.1"],
    ["the browser's timing rounds to nothing", [1010, 1010], "http/1.1"],
  ];
  for (const [name, timing, protocol] of fallbacks) {
    test(`the script's clock is used, without the pause after it, when ${name}`, async () => {
      reply = () => ({ wall: 42, timing });
      assert.deepEqual(await finish(probe("https://speed.test/x")), { rtt: 42, body: "", protocol });
    });
  }

  test("a timing listed shortly after the answer is still used", async () => {
    reply = () => ({ wall: 90, timing: [1000, 1008], late: 25 });
    assert.equal((await finish(probe("https://speed.test/x"))).rtt, 8);
  });

  test("a test address without a host finds its timing too", async () => {
    reply = () => ({ wall: 90, timing: [1000, 1009] });
    assert.equal((await finish(probe("/api/test/abc"))).rtt, 9);
  });

  test("every ping asks for a new address and skips the cache", async () => {
    for (let i = 0; i < 3; i++) await finish(probe("https://speed.test/x"));
    assert.equal(new Set(requests.map((r) => r.url)).size, 3, requests.map((r) => r.url).join(" "));
    for (const r of requests) {
      assert.match(r.url, /^https:\/\/speed\.test\/x\?n=\d+$/);
      assert.equal(r.cache, "no-store", r.url);
    }
  });

  test("an error answer isn't timed as a ping", async () => {
    reply = () => ({ status: 503 });
    await assert.rejects(finish(probe("https://speed.test/x")), { message: "Ping failed: HTTP 503" });
  });

  for (const stoppable of [false, true]) {
    test(`a ping ${stoppable ? "that can be stopped" : "on its own"} gives up after 10 s, not before`, async () => {
      reply = () => ({ hang: true });
      let failed = "";
      probe("https://speed.test/x", stoppable ? new AbortController().signal : undefined).catch((e) => (failed = e.name));
      await pass(9_999);
      assert.equal(failed, "", "gave up early");
      await pass(1);
      assert.equal(failed, "TimeoutError");
    });
  }

  test("the browser's list of timings never fills up in a long test", async () => {
    reply = () => ({ wall: 60, timing: [1000, 1007] });
    const got = await finish(measurePing(session(LIST_LIMIT + 5), () => {}));
    assert.deepEqual([got.min, got.max, got.count], [7, 7, LIST_LIMIT + 5]);
  });

  test("the ping that opens the connection isn't counted or shown", async () => {
    reply = (n) => ({ wall: [500, 30, 10, 20][n] });
    const shown: number[] = [];
    const got = await finish(measurePing(session(3), (ms) => shown.push(ms)));
    assert.deepEqual(shown, [30, 10, 20]);
    assert.deepEqual(got, { median: 20, min: 10, max: 30, jitter: 10, spikes: 0, count: 3, low: 10, high: 30 });
    assert.equal(requests.length, 4);
  });

  test("a ping that fails midway fails the ping test", async () => {
    reply = (n) => ({ status: n === 2 ? 500 : 200 });
    const shown: number[] = [];
    await assert.rejects(finish(measurePing(session(5), (ms) => shown.push(ms))), { message: "Ping failed: HTTP 500" });
    assert.deepEqual([shown.length, requests.length], [1, 3]);
  });

  test("busy pings wait until the download has warmed up", async () => {
    let warm = false;
    const stop = new AbortController();
    const result = watchPing(session(20), stop.signal, () => warm);
    await pass(2000);
    assert.equal(requests.length, 0);
    assert.equal(result(), null);
    warm = true;
    reply = () => ({ wall: 25 });
    await pass(150);
    stop.abort();
    assert.deepEqual(result(), { median: 25, min: 25, max: 25, jitter: 0, spikes: 0, count: 1 });
  });

  test("busy pings go one at a time with a pause between them", async () => {
    reply = () => ({ wall: 200 });
    const stop = new AbortController();
    watchPing(session(20), stop.signal, () => true);
    await pass(899);
    stop.abort();
    // 200 for the answer, 30 for its timing, 70 of pause.
    assert.deepEqual(requests.map((r) => r.at - 1000), [0, 300, 600]);
  });

  test("stopping counts the busy ping under way for as long as it took, and sends no more", async () => {
    reply = (n) => ({ wall: n < 2 ? 10 + n : 400 });
    const stop = new AbortController();
    const result = watchPing(session(20), stop.signal, () => true);
    await pass(500);
    stop.abort();
    await pass(5000);
    assert.equal(requests.length, 3);
    assert.deepEqual(result(), { median: 11, min: 10, max: 249, jitter: 1, spikes: 1, count: 3 });
  });

  test("a failed busy ping keeps those before it", async () => {
    reply = (n) => (n < 1 ? { wall: 15 } : { status: 404 });
    const stop = new AbortController();
    const result = watchPing(session(20), stop.signal, () => true);
    await pass(1000);
    stop.abort();
    assert.equal(result()?.count, 1);
    assert.equal(result()?.median, 15);
  });

  test("nothing is pinged when the download was stopped before it began", async () => {
    const result = watchPing(session(20), AbortSignal.abort(), () => true);
    await pass(500);
    assert.equal(requests.length, 0);
    assert.equal(result(), null);
  });
});
