import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { measurePing, probe, watchPing } from "../../engine/ping.ts";
import { elapsed, latency, median, recent, throughput } from "../../engine/stats.ts";
import type { Sample, Session } from "../../engine/types.ts";

// ---------------------------------------------------------------- helpers

/** Seeded random numbers (mulberry32), so a failure can be repeated. */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}
type Random = ReturnType<typeof seeded>;

/** Checks one rule over many seeds and names the seed that broke it. */
function forSeeds(check: (r: Random, name: string) => void) {
  for (let seed = 1; seed <= 300; seed++) check(seeded(seed), `seed ${seed}`);
}

const close = (got: number, want: number, name: string) =>
  assert.ok(Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want)), `${name}: got ${got}, want ${want}`);

/** A transfer with uneven steps that moves data from its second sample on. */
function transfer(r: Random): Sample[] {
  const samples = [{ t: r.int(0, 5000), bytes: 0 }];
  for (let i = r.int(5, 60); i > 0; i--) {
    const last = samples.at(-1)!;
    samples.push({ t: last.t + r.int(1, 300), bytes: last.bytes + (samples.length === 1 ? 1 : 0) + r.int(0, 5_000_000) });
  }
  return samples;
}
const rttsOf = (r: Random) => Array.from({ length: r.int(1, 40) }, () => (r.int(0, 5) ? r.int(5, 60) : r.int(60, 3000)));

interface Answer {
  status?: number;
  body?: string;
  /** Ms on the fake clock until the whole answer is in. */
  wall?: number;
  /** What the browser's timing list says; null if it recorded nothing. */
  timing?: Record<string, unknown> | null;
  /** The connection breaks: before the answer, or while reading it. */
  fails?: Error;
  breaks?: Error;
  /** Never answers: only the signal can end it. */
  hangs?: boolean;
}
const network = (ms: number, more = {}) => ({ requestStart: 1000, responseStart: 1000 + ms, nextHopProtocol: "http/1.1", ...more });

/** A pretend browser with its own clock. Waits pass at once but move the clock. */
function browser(t: TestContext, answer: (n: number) => Answer, listSize = 250) {
  let now = 5000;
  let list: Record<string, unknown>[] = [];
  const seen = { urls: [] as string[], caches: [] as unknown[], waits: [] as number[], timeouts: [] as number[], expire: [] as AbortController[], list: () => list };
  const later = setImmediate;
  const place = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: "http://page.test/index.html" }, configurable: true, writable: true });
  t.after(() => {
    if (place) Object.defineProperty(globalThis, "location", place);
    else delete (globalThis as { location?: unknown }).location;
  });
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "clearResourceTimings", () => { list = []; });
  t.mock.method(performance, "getEntriesByName", (name: string) => list.filter((e) => e.name === name) as never);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const c = new AbortController();
    seen.timeouts.push(ms);
    seen.expire.push(c);
    return c.signal;
  });
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms = 0) => {
    seen.waits.push(ms);
    later(() => { now += ms; fn(); });
  }) as never);
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    const a = answer(seen.urls.length);
    seen.urls.push(url);
    seen.caches.push(init.cache);
    init.signal!.throwIfAborted();
    if (a.hangs) await new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    if (a.fails) throw a.fails;
    now += a.wall ?? 50;
    const timing = a.timing === undefined ? network(20) : a.timing;
    if (timing && list.length < listSize) list.push({ name: new URL(url, "http://page.test/index.html").href, ...timing });
    const status = a.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => { if (a.breaks) throw a.breaks; return a.body ?? ""; } };
  }) as never);
  return seen;
}
const turns = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const session = (more: Partial<Session> = {}): Session =>
  ({ server: "http://s.test", test: "http://s.test/api/test/1", duration: 1, warmup: 0, streams: 1, pings: 3, sockets: false, ...more });

// ---------------------------------------------------------------- samples

test("throughput: data already in the first sample is where the count starts, not extra data", () => {
  // 12,500 bytes in 100 ms is 1 Mbps, whatever came before.
  assert.equal(throughput([{ t: 0, bytes: 900_000 }, { t: 100, bytes: 912_500 }], 0), 1);
});

test("throughput: everything arriving in one clock tick is refused, not infinitely fast", () => {
  assert.throws(() => throughput([{ t: 700, bytes: 5 }, { t: 700, bytes: 5_000_000 }], 0), { message: "The test ended before warm-up finished" });
});

test("throughput: a clock that jumps back is refused, not a negative speed", () => {
  assert.throws(() => throughput([{ t: 9000, bytes: 0 }, { t: 9100, bytes: 100 }, { t: 40, bytes: 90_000 }], 0), { message: "The test ended before warm-up finished" });
});

test("throughput: a warm-up that isn't a usable number is refused", () => {
  const samples = [{ t: 0, bytes: 0 }, { t: 100, bytes: 12_500 }, { t: 200, bytes: 25_000 }];
  for (const warmup of [NaN, Infinity, 1e308]) {
    assert.throws(() => throughput(samples, warmup), { message: "The test ended before warm-up finished" }, `warm-up ${warmup}`);
  }
});

test("throughput: a broken byte count of NaN is not taken for data", () => {
  assert.throws(() => throughput([{ t: 0, bytes: NaN }, { t: 100, bytes: NaN }], 0), { message: "No data was transferred" });
});

test("elapsed: data in the very first sample starts the clock there", () => {
  assert.equal(elapsed([{ t: 250, bytes: 1 }, { t: 1000, bytes: 1 }]), 750);
});

test("elapsed: a stall after the first byte still counts as test time", () => {
  assert.equal(elapsed([{ t: 0, bytes: 0 }, { t: 100, bytes: 0 }, { t: 200, bytes: 1 }, { t: 9000, bytes: 1 }]), 8900);
});

test("recent: two samples in the same clock tick read 0, not infinity", () => {
  assert.equal(recent([{ t: 100, bytes: 0 }, { t: 100, bytes: 1_000_000 }]), 0);
});

test("recent: a clock that jumps back reads 0, not a negative speed", () => {
  assert.equal(recent([{ t: 1000, bytes: 0 }, { t: 400, bytes: 5000 }]), 0);
});

test("recent: a sample exactly one window old is included", () => {
  // 1 Mbps for the first 100 ms of the window, then nothing.
  const samples = [{ t: 0, bytes: 0 }, { t: 500, bytes: 0 }, { t: 600, bytes: 12_500 }, { t: 1500, bytes: 12_500 }];
  assert.equal(recent(samples), 0.1);
});

test("recent: petabyte counters keep their small differences", () => {
  const base = 2 ** 52;
  assert.equal(recent([{ t: 0, bytes: base }, { t: 1000, bytes: base + 125_000 }]), 1);
});

test("recent: a link slow to answer still shows its speed", () => {
  // A steady 10 Mbps, sampled every 1.5 s.
  const samples = [0, 1500, 3000, 4500].map((t) => ({ t, bytes: t * 1250 }));
  assert.equal(recent(samples), 10);
});

test("samples are never changed: locked ones work in every function", () => {
  const samples = Object.freeze([{ t: 0, bytes: 0 }, { t: 100, bytes: 12_500 }, { t: 200, bytes: 25_000 }].map((s) => Object.freeze(s))) as Sample[];
  assert.deepEqual([elapsed(samples), throughput(samples, 100), recent(samples)], [200, 1, 1]);
});

test("invariant: throughput is the bytes after warm-up over the time after warm-up", () => {
  forSeeds((r, name) => {
    const samples = transfer(r);
    const warmup = r.int(0, samples.at(-1)!.t - samples[0]!.t - 1);
    let bits = 0;
    let ms = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1]!.t - samples[0]!.t < warmup) continue;
      bits += (samples[i]!.bytes - samples[i - 1]!.bytes) * 8;
      ms += samples[i]!.t - samples[i - 1]!.t;
    }
    if (ms) close(throughput(samples, warmup), bits / ms / 1000, name);
    else assert.throws(() => throughput(samples, warmup), { message: "The test ended before warm-up finished" }, name);
  });
});

test("invariant: a long wait before the data changes neither speed nor length", () => {
  forSeeds((r, name) => {
    const samples = transfer(r);
    const idle = Array.from({ length: r.int(1, 50) }, (_, i) => ({ t: samples[0]!.t - 100 * (i + 1), bytes: 0 })).reverse();
    assert.equal(throughput([...idle, ...samples], 0), throughput(samples, 0), name);
    assert.equal(elapsed([...idle, ...samples]), elapsed(samples), name);
  });
});

test("invariant: where the clock starts doesn't matter", () => {
  forSeeds((r, name) => {
    const samples = transfer(r);
    const shift = r.int(-1e9, 1e12);
    const moved = samples.map((s) => ({ ...s, t: s.t + shift }));
    assert.deepEqual([elapsed(moved), throughput(moved, 0), recent(moved)], [elapsed(samples), throughput(samples, 0), recent(samples)], `${name}, shift ${shift}`);
  });
});

test("invariant: the live speed lies between the slowest and fastest step in its window", () => {
  forSeeds((r, name) => {
    const samples = transfer(r);
    const span = r.int(300, 2000); // never shorter than a step
    const end = samples.at(-1)!.t;
    const steps = samples.slice(1).flatMap((s, i) => {
      const before = samples[i]!;
      return before.t >= end - span ? [((s.bytes - before.bytes) * 8) / (s.t - before.t) / 1000] : [];
    });
    const got = recent(samples, span);
    assert.ok(got >= Math.min(...steps) - 1e-9 && got <= Math.max(...steps) + 1e-9, `${name}: ${got} outside ${Math.min(...steps)} to ${Math.max(...steps)}`);
  });
});

// ---------------------------------------------------------------- numbers

test("median: sorts as numbers, not as text", () => {
  assert.equal(median([100, 9, 10]), 10);
});

test("median: numbers below zero keep their order", () => {
  assert.equal(median([-5, 3, -10, -1]), -3);
});

test("median: nothing to go on gives a value callers can skip, never a made-up 0 or a crash", () => {
  assert.equal(median([]), NaN);
});

test("invariant: half the values are at or below the median, and half at or above", () => {
  forSeeds((r, name) => {
    const xs = Array.from({ length: r.int(1, 50) }, () => r.int(-20, 20));
    const m = median(xs);
    assert.ok(xs.filter((x) => x <= m).length * 2 >= xs.length, `${name}: ${m} is too low for ${xs}`);
    assert.ok(xs.filter((x) => x >= m).length * 2 >= xs.length, `${name}: ${m} is too high for ${xs}`);
  });
});

test("latency: a clock too coarse to see any delay gives zeros, not spikes", () => {
  assert.deepEqual(latency([0, 0, 0]), { median: 0, min: 0, max: 0, jitter: 0, spikes: 0, count: 3 });
});

test("latency: a spike must be more than half again plus 10 ms", () => {
  // The median is 20, so the line is at 40.
  assert.equal(latency([20, 20, 20, 20, 40]).spikes, 0, "exactly 40 ms");
  assert.equal(latency([20, 20, 20, 20, 40.01]).spikes, 1, "just over 40 ms");
});

test("latency: a link that is slow most of the time has no spikes, only a high ping", () => {
  assert.deepEqual(latency([10, 500, 500, 500]), { median: 500, min: 10, max: 500, jitter: 0, spikes: 0, count: 4 });
});

test("latency: 50,000 probes don't overflow", () => {
  const rtts = Array.from({ length: 50_000 }, (_, i) => 10 + (i % 5));
  assert.deepEqual(latency(rtts), { median: 12, min: 10, max: 14, jitter: 1, spikes: 0, count: 50_000 });
});

test("invariant: the order of the probes doesn't matter, and their list is left alone", () => {
  forSeeds((r, name) => {
    const rtts = Object.freeze(rttsOf(r)) as number[];
    const mixed = [...rtts];
    for (let i = mixed.length - 1; i > 0; i--) {
      const j = r.int(0, i);
      [mixed[i], mixed[j]] = [mixed[j]!, mixed[i]!];
    }
    assert.deepEqual(latency(mixed), latency(rtts), name);
  });
});

test("invariant: ping figures agree with each other", () => {
  forSeeds((r, name) => {
    const rtts = rttsOf(r);
    const l = latency(rtts);
    assert.ok(l.min <= l.median && l.median <= l.max, `${name}: median ${l.median} outside ${l.min} to ${l.max}`);
    assert.ok(l.jitter >= 0 && l.jitter <= l.max - l.min, `${name}: jitter ${l.jitter}`);
    assert.ok(l.spikes <= rtts.length / 2, `${name}: ${l.spikes} spikes of ${rtts.length}`);
    assert.equal(l.count, rtts.length, name);
  });
});

test("invariant: a longer route adds to the ping, not to the jitter", () => {
  forSeeds((r, name) => {
    const rtts = rttsOf(r);
    const extra = r.int(1, 500);
    const [near, far] = [latency(rtts), latency(rtts.map((x) => x + extra))];
    assert.deepEqual([far.median, far.min, far.max, far.jitter], [near.median + extra, near.min + extra, near.max + extra, near.jitter], name);
  });
});

// ---------------------------------------------------------------- probe

const oddTimings: [string, Record<string, unknown> | null][] = [
  ["hides the times from other sites (all 0)", { requestStart: 0, responseStart: 800, nextHopProtocol: "" }],
  ["has no answer time", network(0, { responseStart: 0 })],
  ["is too coarse to see the delay", network(0)],
  ["holds NaN", network(NaN)],
  ["recorded nothing", null],
];
for (const [name, timing] of oddTimings) {
  test(`probe: falls back to its own clock when the browser's timing ${name}`, async (t) => {
    browser(t, () => ({ wall: 64, timing }));
    // Without the 30 ms it waits for the timing entry.
    assert.equal((await probe("http://s.test/x")).rtt, 64);
  });
}

test("probe: a browser that doesn't tell the protocol gives an empty one, not undefined", async (t) => {
  browser(t, () => ({ timing: network(20, { nextHopProtocol: undefined }) }));
  assert.deepEqual(await probe("http://s.test/x"), { rtt: 20, body: "", protocol: "" });
});

test("probe: refuses an error page, and names its status", async (t) => {
  const statuses = [302, 404, 429, 503];
  browser(t, (n) => ({ status: statuses[n]!, body: '{"t":1,"bytes":2}' }));
  for (const status of statuses) await assert.rejects(probe("http://s.test/x"), { message: `Ping failed: HTTP ${status}` }, `HTTP ${status}`);
});

test("probe: an answer that breaks off is an error, not a short ping", async (t) => {
  const breaks = new TypeError("connection lost");
  browser(t, () => ({ breaks }));
  await assert.rejects(probe("http://s.test/x"), breaks);
});

test("probe: keeps using network timing after the browser's list would be full", async (t) => {
  const seen = browser(t, () => ({ wall: 90, timing: network(7) }), 3);
  for (let i = 1; i <= 8; i++) assert.equal((await probe("http://s.test/x")).rtt, 7, `probe ${i}`);
  assert.equal(new Set(seen.urls).size, 8, "every address is new, so no cache can answer");
  assert.deepEqual([...new Set(seen.caches)], ["no-store"]);
});

test("probe: finds its timing when the address is relative or not ASCII", async (t) => {
  browser(t, () => ({ wall: 90, timing: network(7) }));
  for (const url of ["/api/test/1", "http://bücher.test/tëst/✓ 1"]) assert.equal((await probe(url)).rtt, 7, url);
});

test("probe: a server that never answers is given up after 10 s, with or without a stop signal", async (t) => {
  const seen = browser(t, () => ({ hangs: true }));
  for (const [i, stop] of [undefined, new AbortController().signal].entries()) {
    const late = new DOMException("too late", "TimeoutError");
    let outcome: unknown = "still waiting";
    probe("http://s.test/x", stop).then(() => { outcome = "answered"; }, (e) => { outcome = e; });
    seen.expire[i]!.abort(late);
    await turns(20);
    assert.equal(outcome, late, stop ? "with a stop signal" : "without one");
  }
  assert.deepEqual(seen.timeouts, [10_000, 10_000]);
});

// ---------------------------------------------------------------- series of pings

test("measurePing: a count of zero, below zero or NaN says no probe succeeded", async (t) => {
  browser(t, () => ({}));
  for (const pings of [0, -3, NaN]) {
    await assert.rejects(measurePing(session({ pings }), () => {}), { message: "No latency probes succeeded" }, `pings ${pings}`);
  }
});

test("measurePing: the slow first connection is neither shown nor counted", async (t) => {
  const ms = [900, 10, 14, 12];
  browser(t, (n) => ({ timing: network(ms[n]!) }));
  const shown: number[] = [];
  const result = await measurePing(session(), (v) => shown.push(v));
  assert.deepEqual(shown, [10, 14, 12]);
  assert.deepEqual(result, { median: 12, min: 10, max: 14, jitter: 2, spikes: 0, count: 3, low: 10, high: 14 });
});

test("measurePing: a failure partway ends the test there with its reason", async (t) => {
  const seen = browser(t, (n) => ({ status: n === 2 ? 502 : 200 }));
  const shown: number[] = [];
  await assert.rejects(measurePing(session({ pings: 9 }), (v) => shown.push(v)), { message: "Ping failed: HTTP 502" });
  assert.deepEqual([shown, seen.urls.length], [[20], 3]);
});

test("watchPing: sends nothing before the transfer is ready, and reports null", async (t) => {
  const seen = browser(t, () => ({}));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => false);
  await turns(20);
  stop.abort();
  await turns(5);
  assert.deepEqual([result(), seen.urls.length], [null, 0]);
  assert.deepEqual([...new Set(seen.waits)], [70], "rests between checks");
});

test("watchPing: a failing probe keeps the pings already measured", async (t) => {
  const ms = [10, 30];
  browser(t, (n) => (n < 2 ? { timing: network(ms[n]!) } : { fails: new TypeError("network down") }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await turns(40);
  stop.abort();
  await turns(5);
  assert.deepEqual(result(), { median: 20, min: 10, max: 30, jitter: 10, spikes: 0, count: 2 });
});

test("watchPing: a probe cut off by the end of the transfer isn't counted", async (t) => {
  const seen = browser(t, (n) => (n === 0 ? { timing: network(25) } : { hangs: true }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await turns(20);
  assert.equal(seen.urls.length, 2, "the second probe is under way");
  stop.abort();
  await turns(10);
  assert.deepEqual([result()?.count, result()?.max, seen.urls.length], [1, 25, 2]);
});
