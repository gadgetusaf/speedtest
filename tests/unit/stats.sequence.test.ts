// Order, time and failure: clocks that jump, probes that overlap, fail, or are stopped halfway.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { measurePing, probe, watchPing } from "../../engine/ping.ts";
import { elapsed, latency, median, recent, throughput } from "../../engine/stats.ts";
import type { Session } from "../../engine/types.ts";

const URL_ = "http://test/api/test/1";
const session = (pings = 3, url = URL_): Session =>
  ({ server: "http://test", test: url, duration: 1, warmup: 0, streams: 1, pings, sockets: false });

interface Reply {
  /** Ms until the headers arrive; Infinity for never. */
  after?: number;
  /** Further ms until the body arrives. */
  bodyAfter?: number;
  status?: number;
  body?: string;
  /** The connection breaks instead of answering. */
  fail?: string;
  /** Network time in the browser's timing entry; none is recorded if left out. */
  network?: number;
  /** Raw timing entry, in place of `network`. */
  entry?: { requestStart: number; responseStart: number };
  /** Ms after the body until the browser records the entry. */
  recordedAfter?: number;
}
interface Request {
  url: string;
  at: number;
  signal: AbortSignal;
}

const realImmediate = setImmediate;
const flush = () => new Promise<void>((r) => realImmediate(r));

/** A browser with a clock that moves only when told to. */
function browser(t: TestContext, reply: (index: number, url: string) => Reply) {
  let now = 1000;
  let order = 0;
  let timers: { at: number; order: number; fn: () => void }[] = [];
  let entries: { name: string; requestStart: number; responseStart: number }[] = [];
  const requests: Request[] = [];
  const state = { open: 0, mostOpen: 0 };
  const later = (fn: () => void, ms: number) => {
    if (ms !== Infinity) timers.push({ at: now + ms, order: order++, fn });
  };
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      later(resolve, ms);
    });

  const stub = (target: object, key: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (old) Object.defineProperty(target, key, old);
      else Reflect.deleteProperty(target, key);
    });
  };
  stub(globalThis, "location", { href: "http://test/" });
  stub(globalThis, "setTimeout", (fn: () => void, ms = 0) => later(fn, ms));
  stub(performance, "now", () => now);
  stub(performance, "clearResourceTimings", () => { entries = []; });
  stub(performance, "getEntriesByName", (name: string) => entries.filter((e) => e.name === name));
  stub(AbortSignal, "timeout", (ms: number) => {
    const c = new AbortController();
    later(() => c.abort(new DOMException("timed out", "TimeoutError")), ms);
    return c.signal;
  });
  stub(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const r = reply(requests.length, url);
    const signal = init.signal!;
    requests.push({ url, at: now, signal });
    state.mostOpen = Math.max(state.mostOpen, ++state.open);
    try {
      await wait(r.after ?? 10, signal);
      if (r.fail) throw new TypeError(r.fail);
    } catch (e) {
      state.open--;
      throw e;
    }
    const status = r.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => {
        try {
          await wait(r.bodyAfter ?? 0, signal);
        } finally {
          state.open--;
        }
        const entry = r.entry ?? (r.network === undefined ? undefined : { requestStart: 500, responseStart: 500 + r.network });
        // Like a real browser, a full list takes no more entries.
        if (entry) later(() => { if (entries.length < 250) entries.push({ name: url, ...entry }); }, r.recordedAfter ?? 0);
        return r.body ?? "";
      },
    };
  });

  /** Fires the next timer that is due by `limit`; false if there is none. */
  const step = (limit = Infinity) => {
    timers.sort((a, b) => a.at - b.at || a.order - b.order);
    if (!timers.length || timers[0]!.at > limit) return false;
    const next = timers.shift()!;
    now = Math.max(now, next.at);
    next.fn();
    return true;
  };
  return {
    requests,
    state,
    fillTimings: (n: number) => {
      entries = Array.from({ length: n }, (_, i) => ({ name: `http://test/asset-${i}.js`, requestStart: 1, responseStart: 2 }));
    },
    /** Ms since the browser opened. */
    clock: () => now - 1000,
    /** The clock moves but nothing runs, as when a computer sleeps. */
    jump: (ms: number) => { now += ms; },
    async advance(ms: number) {
      const end = now + ms;
      await flush();
      while (step(end)) await flush();
      now = Math.max(now, end);
    },
    /** Runs the clock until `p` settles. */
    async until<T>(p: Promise<T>): Promise<T> {
      let settled = false;
      p.then(() => (settled = true), () => (settled = true));
      await flush();
      for (let i = 0; !settled; i++) {
        if (i > 10_000 || !step()) throw new Error("The promise never settled");
        await flush();
      }
      return p;
    },
  };
}

// ---- One probe ----

test("probe waits for a timing entry the browser records late", async (t) => {
  const b = browser(t, () => ({ after: 90, network: 20, recordedAfter: 25 }));
  assert.equal((await b.until(probe(URL_))).rtt, 20);
});

test("probe leaves its own wait for the timing entry out of the ping", async (t) => {
  const b = browser(t, () => ({ after: 40 }));
  assert.equal((await b.until(probe(URL_))).rtt, 40);
});

test("probe keeps reading network timings after the browser's list has filled up", async (t) => {
  const b = browser(t, () => ({ after: 90, network: 20 }));
  b.fillTimings(250);
  assert.equal((await b.until(probe(URL_))).rtt, 20);
});

test("probe falls back to the clock when the timing entry has no response time", async (t) => {
  const b = browser(t, () => ({ after: 40, entry: { requestStart: 500, responseStart: 0 } }));
  assert.equal((await b.until(probe(URL_))).rtt, 40);
});

test("probe ignores the wall clock going back an hour mid-request", async (t) => {
  let date = 1_800_000_000_000;
  t.mock.method(Date, "now", () => date);
  const b = browser(t, () => ({ after: 40 }));
  const p = probe(URL_);
  await b.advance(20);
  date -= 3_600_000;
  assert.equal((await b.until(p)).rtt, 40);
});

test("probe does not count a freeze of the page as ping when the browser has network timing", async (t) => {
  const b = browser(t, () => ({ after: 20, network: 20 }));
  const p = probe(URL_);
  await b.advance(5);
  b.jump(6_000); // short of the time limit
  assert.equal((await b.until(p)).rtt, 20);
});

test("probes answered out of order each keep their own answer and timing", async (t) => {
  const b = browser(t, (i) => (i === 0 ? { after: 100, network: 95, body: "first" } : { after: 90, network: 15, body: "second" }));
  const [first, second] = await b.until(Promise.all([probe(URL_), probe(URL_)]));
  assert.deepEqual([first.body, first.rtt, second.body, second.rtt], ["first", 95, "second", 15]);
});

test("probes sent at the same moment never share an address", async (t) => {
  const b = browser(t, () => ({}));
  await b.until(Promise.all(Array.from({ length: 5 }, () => probe(URL_))));
  assert.equal(new Set(b.requests.map((r) => r.url)).size, 5, b.requests.map((r) => r.url).join(" "));
});

test("probe after a failed one uses a new address and works", async (t) => {
  const b = browser(t, (i) => (i === 0 ? { fail: "network down" } : { after: 12 }));
  await assert.rejects(b.until(probe(URL_)), { name: "TypeError", message: "network down" });
  assert.equal((await b.until(probe(URL_))).rtt, 12);
  assert.notEqual(b.requests[0]!.url, b.requests[1]!.url);
});

for (const [name, reply] of [
  ["never answers", { after: Infinity }],
  ["stops halfway through its answer", { after: 10, bodyAfter: Infinity }],
] as [string, Reply][])
  test(`probe gives up after 10 seconds when the server ${name}`, async (t) => {
    const b = browser(t, () => reply);
    await assert.rejects(b.until(probe(URL_)), { name: "TimeoutError" });
    assert.equal(b.clock(), 10_000);
  });

test("probe that can be stopped still gives up after 10 seconds", async (t) => {
  const b = browser(t, () => ({ after: Infinity }));
  await assert.rejects(b.until(probe(URL_, new AbortController().signal)), { name: "TimeoutError" });
  assert.equal(b.clock(), 10_000);
});

test("probe starts a new 10 seconds for every request", async (t) => {
  const b = browser(t, () => ({ after: 9_000 }));
  const rtts = [];
  for (let i = 0; i < 3; i++) rtts.push((await b.until(probe(URL_))).rtt);
  assert.deepEqual(rtts, [9_000, 9_000, 9_000]);
});

for (const [name, reply] of [
  ["before the answer", { after: 500 }],
  ["halfway through the answer", { after: 10, bodyAfter: 500 }],
] as [string, Reply][])
  test(`probe stopped ${name} ends at once with the reason it was stopped`, async (t) => {
    const b = browser(t, () => reply);
    const stop = new AbortController();
    const p = probe(URL_, stop.signal);
    p.catch(() => {});
    await b.advance(100);
    stop.abort(new Error("visitor pressed stop"));
    await assert.rejects(b.until(p), { message: "visitor pressed stop" });
    assert.equal(b.clock(), 100);
  });

test("probe of a test the server has forgotten reports the status", async (t) => {
  const b = browser(t, () => ({ status: 404, body: '{"t":1,"bytes":2}' }));
  await assert.rejects(b.until(probe(URL_)), { message: "Ping failed: HTTP 404" });
});

// ---- The ping phase ----

test("measurePing leaves out the slow first request and reports the rest in order", async (t) => {
  const b = browser(t, (i) => ({ after: [500, 30, 10, 20][i]! }));
  const seen: number[] = [];
  const result = await b.until(measurePing(session(3), (ms) => seen.push(ms)));
  assert.deepEqual(seen, [30, 10, 20]);
  assert.deepEqual(result, { median: 20, min: 10, max: 30, jitter: 10, spikes: 0, count: 3, low: 10, high: 30 });
});

test("measurePing never has two pings on the line at once", async (t) => {
  const b = browser(t, () => ({ after: 300, bodyAfter: 50 }));
  await b.until(measurePing(session(4), () => {}));
  assert.equal(b.requests.length, 5);
  assert.equal(b.state.mostOpen, 1);
});

test("measurePing shows each ping before it sends the next", async (t) => {
  const b = browser(t, () => ({}));
  const sentWhenShown: number[] = [];
  await b.until(measurePing(session(3), () => sentWhenShown.push(b.requests.length)));
  assert.deepEqual(sentWhenShown, [2, 3, 4]);
});

for (const [name, failing, shown] of [
  ["the connection-opening request", 0, []],
  ["the last ping", 3, [11, 12]],
] as [string, number, number[]][])
  test(`measurePing fails, and sends nothing more, when ${name} fails`, async (t) => {
    const b = browser(t, (i) => (i === failing ? { status: 503 } : { after: 10 + i }));
    const seen: number[] = [];
    await assert.rejects(b.until(measurePing(session(3), (ms) => seen.push(ms))), { message: "Ping failed: HTTP 503" });
    await b.advance(5_000);
    assert.deepEqual(seen, shown);
    assert.equal(b.requests.length, failing + 1);
  });

test("measurePing stops pinging when showing a value fails", async (t) => {
  const b = browser(t, () => ({}));
  await assert.rejects(b.until(measurePing(session(5), () => { throw new Error("page is gone"); })), { message: "page is gone" });
  await b.advance(5_000);
  assert.equal(b.requests.length, 2);
});

test("measurePing with no pings to count refuses to invent a result", async (t) => {
  const b = browser(t, () => ({}));
  await assert.rejects(b.until(measurePing(session(0), () => {})), { message: "No latency probes succeeded" });
});

test("two ping phases at once do not mix their pings", async (t) => {
  const b = browser(t, (_, url) => ({ after: url.includes("/near?") ? 5 : 200 }));
  const [near, far] = await b.until(Promise.all([
    measurePing(session(4, "http://test/near"), () => {}),
    measurePing(session(2, "http://test/far"), () => {}),
  ]));
  assert.deepEqual([near.min, near.max, near.count], [5, 5, 4]);
  assert.deepEqual([far.min, far.max, far.count], [200, 200, 2]);
});

test("a ping phase run again after a failure keeps nothing from the first", async (t) => {
  const b = browser(t, (i) => (i < 2 ? { after: 900 } : i < 6 ? { fail: "network down" } : { after: 10 })); // four tries
  await assert.rejects(b.until(measurePing(session(3), () => {})), { message: "network down" });
  const again = await b.until(measurePing(session(3), () => {}));
  assert.deepEqual(again, { median: 10, min: 10, max: 10, jitter: 0, spikes: 0, count: 3, low: 10, high: 10 });
});

// ---- Ping while the line is busy ----

test("watchPing sends nothing and has no result until the transfer is warm", async (t) => {
  const b = browser(t, () => ({ after: 10 }));
  const stop = new AbortController();
  let warm = false;
  const result = watchPing(session(), stop.signal, () => warm);
  await b.advance(2_000);
  assert.deepEqual([b.requests.length, result()], [0, null]);
  warm = true;
  await b.advance(100);
  stop.abort();
  assert.equal(b.requests.length, 1);
  assert.equal(result()?.count, 1);
});

test("watchPing pauses and resumes without losing earlier pings", async (t) => {
  const b = browser(t, (i) => ({ after: i === 0 ? 20 : 40 }));
  const stop = new AbortController();
  let warm = true;
  const result = watchPing(session(), stop.signal, () => warm);
  await b.advance(60);
  warm = false;
  await b.advance(1_000);
  assert.equal(b.requests.length, 1);
  warm = true;
  await b.advance(150); // the next look, then 40 ms and the wait for the timing
  stop.abort();
  const r = result();
  assert.deepEqual([r?.min, r?.max, r?.count], [20, 40, 2]);
});

test("watchPing that is stopped before it starts sends nothing", async (t) => {
  const b = browser(t, () => ({}));
  const result = watchPing(session(), AbortSignal.abort(), () => true);
  await b.advance(1_000);
  assert.deepEqual([b.requests.length, result()], [0, null]);
});

test("watchPing stopped between pings sends no more", async (t) => {
  const b = browser(t, () => ({ after: 10 }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await b.advance(60); // answered at 10, recorded at 40, next due at 110
  stop.abort();
  await b.advance(5_000);
  assert.equal(b.requests.length, 1);
  assert.equal(result()?.count, 1);
});

test("watchPing stopped mid-ping cancels it and counts how long it had waited", async (t) => {
  const b = browser(t, (i) => ({ after: i === 0 ? 10 : 3_000 }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await b.advance(500);
  assert.equal(b.state.open, 1);
  stop.abort();
  await b.advance(5_000);
  assert.equal(b.state.open, 0);
  assert.equal(b.requests[1]!.signal.aborted, true);
  assert.deepEqual(result(), { median: 185, min: 10, max: 360, jitter: 175, spikes: 1, count: 2 });
});

test("watchPing that fails halfway keeps its earlier pings and raises no stray error", async (t) => {
  const stray: unknown[] = [];
  const note = (e: unknown) => stray.push(e);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  const b = browser(t, (i) => (i < 2 ? { after: 10 + i * 10 } : { fail: "network down" }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await b.advance(1_000);
  stop.abort();
  await b.advance(1_000);
  assert.deepEqual(stray, []);
  assert.deepEqual(result(), { median: 15, min: 10, max: 20, jitter: 5, spikes: 0, count: 2 });
});

test("watchPing on a clogged line waits for each answer before asking again", async (t) => {
  const b = browser(t, () => ({ after: 900 }));
  const stop = new AbortController();
  watchPing(session(), stop.signal, () => true);
  await b.advance(3_500);
  stop.abort();
  assert.equal(b.state.mostOpen, 1);
  assert.deepEqual(b.requests.map((r) => r.at - 1000), [0, 1_000, 2_000, 3_000]);
});

test("watchPing result read early does not change as more pings come in", async (t) => {
  const b = browser(t, (i) => ({ after: i === 0 ? 10 : 50 }));
  const stop = new AbortController();
  const result = watchPing(session(), stop.signal, () => true);
  await b.advance(60);
  const early = result();
  await b.advance(200);
  stop.abort();
  assert.deepEqual([early?.max, early?.count], [10, 1]);
  assert.deepEqual([result()?.max, result()?.count], [50, 2]);
});

test("stopping one watchPing leaves another running", async (t) => {
  const b = browser(t, () => ({ after: 10 }));
  const [a, c] = [new AbortController(), new AbortController()];
  const first = watchPing(session(1, "http://test/a"), a.signal, () => true);
  const second = watchPing(session(1, "http://test/c"), c.signal, () => true);
  await b.advance(60);
  a.abort();
  await b.advance(220); // two more rounds of 110 ms
  c.abort();
  assert.deepEqual([first()?.count, second()?.count], [1, 3]);
});

// ---- Samples in time ----

// 1 Mbps is 125 bytes per ms.
const MBPS = 125;

test("throughput after a sleep that hides the end of warm-up uses only what came after", () => {
  const before = [{ t: 0, bytes: 0 }, { t: 500, bytes: 500 * 10 * MBPS }];
  const woke = before[1]!.bytes;
  const after = [5_000, 6_000, 7_000].map((t) => ({ t, bytes: woke + (t - 5_000) * 100 * MBPS }));
  assert.equal(throughput([...before, ...after], 1_000), 100);
});

test("throughput refuses when a sleep swallowed the whole measured time", () => {
  const samples = [{ t: 0, bytes: 0 }, { t: 100, bytes: 5_000 }, { t: 3_600_000, bytes: 6_000 }];
  assert.throws(() => throughput(samples, 1_000), { message: "The test ended before warm-up finished" });
});

test("throughput refuses when the clock ends up behind where warm-up finished", () => {
  const samples = [{ t: 0, bytes: 0 }, { t: 5_000, bytes: 5_000 }, { t: 1_000, bytes: 9_000 }];
  assert.throws(() => throughput(samples, 2_000), { message: "The test ended before warm-up finished" });
});

test("throughput asked after every sample refuses until warm-up is over, then is steady", () => {
  const samples: { t: number; bytes: number }[] = [];
  const answers = [0, 500, 1_000, 1_500, 2_000].map((t) => {
    samples.push({ t, bytes: t * 40 * MBPS });
    try {
      return throughput(samples, 1_000);
    } catch (e) {
      return (e as Error).message;
    }
  });
  const early = "The test ended before warm-up finished";
  assert.deepEqual(answers, ["No data was transferred", early, early, 40, 40]);
});

test("throughput of a transfer already under way counts only the new bytes", () => {
  const already = 9_000_000;
  const samples = [{ t: 700, bytes: already }, { t: 1_700, bytes: already + 1_000 * 20 * MBPS }];
  assert.equal(throughput(samples, 0), 20);
  assert.equal(elapsed(samples), 1_000);
});

test("elapsed keeps growing through a stall, so a stalled test still ends", () => {
  const samples = [{ t: 0, bytes: 0 }, { t: 100, bytes: 800 }, { t: 200, bytes: 800 }, { t: 9_000, bytes: 800 }];
  assert.equal(elapsed(samples), 9_000);
});

test("recent falls to zero in a stall and recovers in full a second after it", () => {
  const samples: { t: number; bytes: number }[] = [];
  const shown: Record<number, number> = {};
  let bytes = 0;
  for (let t = 0; t <= 6_000; t += 100) {
    if (t > 0 && (t <= 2_000 || t > 4_000)) bytes += 100 * 50 * MBPS;
    samples.push({ t, bytes });
    shown[t] = recent(samples);
  }
  assert.deepEqual([2_000, 2_500, 3_000, 4_000, 4_500, 5_000].map((t) => shown[t]), [50, 25, 0, 0, 25, 50]);
});

for (const [name, last] of [["stands still", 5_000], ["goes back", 4_500]] as const)
  test(`recent shows zero, not a wild number, when the clock ${name}`, () => {
    assert.equal(recent([{ t: 5_000, bytes: 1_000 }, { t: last, bytes: 90_000 }]), 0);
  });

test("recent still shows a speed when samples are more than a second apart", () => {
    // Upload samples arrive one per ping, so a clogged line spaces them out like this.
    const samples = [0, 1_200, 2_400, 3_600].map((t) => ({ t, bytes: t * 10 * MBPS }));
    assert.equal(recent(samples), 10);
  });

test("latency and median leave the caller's list in the order the pings came", () => {
  const rtts = [100, 9, 20, 1_000, 30];
  assert.equal(median(rtts), 30);
  assert.equal(latency(rtts).median, 30);
  assert.deepEqual(rtts, [100, 9, 20, 1_000, 30]);
});
