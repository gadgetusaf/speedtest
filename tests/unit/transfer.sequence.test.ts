// Order, time and failure: what a transfer does when things happen late, twice,
// at once or not at all. Everything runs on a made-up clock, so nothing waits.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { closeTest, openTest, RefusedError } from "../../engine/session.ts";
import { measureDownload, measureUpload } from "../../engine/transfer.ts";
import type { Session } from "../../engine/types.ts";

const TEST = "http://test/api/test/1";
const session = (o: Partial<Session> = {}): Session => ({
  server: "http://test", test: TEST, duration: 1, warmup: 0.5, streams: 3, pings: 1, sockets: false, ...o,
});

type Owner = "server" | "page" | "deadline";
interface Timer { at: number; seq: number; every?: number; owner: Owner; run: () => void }
const realImmediate = setImmediate;
const flush = () => new Promise<void>((r) => realImmediate(r));

/** Time that moves only when told to. On a tie the server goes first. */
class Clock {
  now = 0;
  seq = 0;
  timers = new Set<Timer>();
  add(owner: Owner, ms: number, run: () => void, every?: number): Timer {
    const timer = { at: this.now + ms, seq: this.seq++, every, owner, run };
    this.timers.add(timer);
    return timer;
  }
  next(): Timer | undefined {
    const rank = (t: Timer) => (t.owner === "server" ? 0 : 1);
    return [...this.timers].sort((a, b) => a.at - b.at || rank(a) - rank(b) || a.seq - b.seq)[0];
  }
  async step(): Promise<void> {
    const timer = this.next()!;
    this.now = Math.max(this.now, timer.at); // late timers run once, as after a pause
    if (timer.every) Object.assign(timer, { at: this.now + timer.every, seq: this.seq++ });
    else this.timers.delete(timer);
    timer.run();
    await flush();
  }
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await flush();
    for (let t = this.next(); t && t.at <= end; t = this.next()) await this.step();
    this.now = end;
  }
  /** Runs until `work` settles, and says how and when. */
  async finish<T>(work: Promise<T>, limit = 60_000): Promise<{ value?: T; error?: any; at: number }> {
    let end: { value?: T; error?: any; at: number } | undefined;
    work.then((value) => (end = { value, at: this.now }), (error) => (end = { error, at: this.now }));
    await flush();
    while (!end) {
      assert.ok(this.next() && this.now < limit, `still not settled at ${this.now} ms`);
      await this.step();
    }
    return end;
  }
  owned(owner: Owner): number {
    return [...this.timers].filter((t) => t.owner === owner).length;
  }
}

interface Request { kind: "download" | "upload" | "probe" | "other"; at: number; url: string; init: RequestInit; open: boolean }
type Answer = (signal: AbortSignal, n: number) => Response | Promise<Response>;
interface Handlers { download?: Answer; upload?: Answer; probe?: Answer; other?: Answer }

/** Puts in a clock and a server, and takes both away after the test. */
function world(t: TestContext, handlers: (clock: Clock) => Handlers = () => ({})) {
  const clock = new Clock();
  const requests: Request[] = [];
  const put = (target: object, name: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(target, name, before) : Reflect.deleteProperty(target, name)));
  };
  const clear = (timer?: Timer) => void (timer && clock.timers.delete(timer));
  put(globalThis, "setTimeout", (run: () => void, ms = 0) => clock.add("page", ms, run));
  put(globalThis, "setInterval", (run: () => void, ms: number) => clock.add("page", ms, run, ms));
  put(globalThis, "clearTimeout", clear);
  put(globalThis, "clearInterval", clear);
  put(globalThis, "location", { href: "http://test/" });
  put(performance, "now", () => clock.now);
  put(performance, "getEntriesByName", () => []);
  put(AbortSignal, "timeout", (ms: number) => {
    const c = new AbortController();
    clock.add("deadline", ms, () => c.abort(new DOMException("The operation timed out", "TimeoutError")));
    return c.signal;
  });
  const h: Required<Handlers> = {
    download: steady(clock),
    upload: hang,
    probe: () => Response.json({ t: clock.now, bytes: clock.now * 125 }), // 1 Mbps
    other: () => Response.json({}),
    ...handlers(clock),
  };
  const seen = { download: 0, upload: 0, probe: 0, other: 0 };
  put(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const kind = url.includes("/download?") ? "download" : url.endsWith("/upload") ? "upload" : url.includes("?n=") ? "probe" : "other";
    const request = { kind, at: clock.now, url, init, open: true } as Request;
    requests.push(request);
    init.signal?.throwIfAborted();
    try {
      return await h[kind](init.signal!, seen[kind]++);
    } finally {
      request.open = false;
    }
  });
  const of = (kind: Request["kind"]) => requests.filter((r) => r.kind === kind);
  return { clock, requests, of, put };
}

/** Never answers; ends only when given up on. */
const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

const after = <T>(clock: Clock, ms: number, value: () => T, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const timer = clock.add("server", ms, () => resolve(value()));
    signal.addEventListener("abort", () => (clock.timers.delete(timer), reject(signal.reason)), { once: true });
  });

/** Sends `size(now)` bytes every 10 ms. The default is 0.8 Mbps a stream. */
function steady(clock: Clock, size: (now: number) => number = () => 1000, more: (c: ReadableStreamDefaultController, stop: () => void) => void = () => {}): Answer {
  return (signal) =>
    new Response(
      new ReadableStream({
        start(c) {
          const timer = clock.add("server", 10, () => {
            const n = size(clock.now);
            if (n) c.enqueue(new Uint8Array(n));
          }, 10);
          const stop = () => void clock.timers.delete(timer);
          signal.addEventListener("abort", () => {
            if (clock.timers.has(timer)) stop(), c.error(signal.reason);
          });
          more(c, stop);
        },
      }),
    );
}

const near = (actual: number, expected: number, what: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: expected ${expected}, got ${actual}`);

/** Nothing may still be running, and nothing may start later. */
async function assertQuiet(w: ReturnType<typeof world>, calls: () => number) {
  const before = { requests: w.requests.length, calls: calls() };
  await w.clock.advance(2_000);
  assert.deepEqual({ requests: w.requests.length, calls: calls() }, before, "went on after the end");
  assert.equal(w.clock.owned("page"), 0, "timers left behind");
  assert.equal(w.clock.owned("server"), 0, "transfers left open");
}

// ---- Download: time ----

test("download: the clock starts with the first data, not with the request", async (t) => {
  const w = world(t, (clock) => ({ download: steady(clock, (now) => (now > 3_000 ? 1000 : 0)) }));
  const { value, at } = await w.clock.finish(measureDownload(session(), () => {}));
  near(value!.mbps, 2.4, "mbps");
  assert.equal(at, 4_500); // 3 s of silence, then the full 1.5 s
});

test("download: a slow start inside warm-up doesn't count", async (t) => {
  const w = world(t, (clock) => ({ download: steady(clock, (now) => (now <= 500 ? 10 : 1000)) }));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  near(value!.mbps, 2.4, "mbps");
});

test("download: a pause halfway pulls the average down by its share", async (t) => {
  // Measured from 600 to 1600 ms; nothing arrives for 250 ms of it.
  const w = world(t, (clock) => ({ download: steady(clock, (now) => (now > 1_000 && now <= 1_250 ? 0 : 1000)) }));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  near(value!.mbps, 1.8, "mbps");
});

test("download: late timers don't change the result, because real times are used", async (t) => {
  const w = world(t);
  // The sampling timer fires 70 ms late each time while data keeps coming.
  const every = globalThis.setInterval as unknown as (run: () => void, ms: number) => Timer;
  w.put(globalThis, "setInterval", (run: () => void, ms: number) => every(run, ms + 70));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  near(value!.mbps, 2.4, "mbps");
});

test("the computer's date may jump mid-test without touching either result", async (t) => {
  const w = world(t);
  let calls = 0;
  w.put(Date, "now", () => 1_800_000_000_000 + (calls++ % 2 ? -3_600_000 : 3_600_000));
  const down = await w.clock.finish(measureDownload(session(), () => {}));
  const up = await w.clock.finish(measureUpload(session(), () => {}));
  near(down.value!.mbps, 2.4, "download");
  near(up.value!.mbps, 1, "upload");
});

test("download: live updates come every 100 ms, timed from the first data", async (t) => {
  const w = world(t, (clock) => ({ download: steady(clock, (now) => (now > 200 ? 1000 : 0)) }));
  const seen: [number, number, number][] = [];
  await w.clock.finish(measureDownload(session({ duration: 0.25, warmup: 0.25 }), (v, ms) => seen.push([w.clock.now, v, ms])));
  assert.deepEqual(seen.map(([at, , ms]) => [at, ms]), [[100, 0], [200, 0], [300, 100], [400, 200], [500, 300], [600, 400], [700, 500]]);
  assert.deepEqual(seen.slice(0, 2).map(([, v]) => v), [0, 0]);
});

// ---- Download: failure ----

test("download: silence is called a stall only after 10 seconds", async (t) => {
  const w = world(t, () => ({ download: hang }));
  const { error, at } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.equal(error?.message, "Download stalled");
  assert.ok(at > 10_000 && at <= 10_200, `gave up at ${at} ms`);
  assert.ok(w.of("download").every((r) => !r.open), "a request was left open");
  await assertQuiet(w, () => 0);
});

test("download: data that first arrives after 9.9 seconds still makes a result", async (t) => {
  const w = world(t, (clock) => ({ download: steady(clock, (now) => (now > 9_900 ? 1000 : 0)) }));
  const { value, error } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.equal(error, undefined);
  near(value!.mbps, 2.4, "mbps");
});

const broken: [string, (clock: Clock) => Answer, string][] = [
  ["an error status", () => () => new Response("busy", { status: 503 }), "Download failed: HTTP 503"],
  ["an answer without a body", () => () => new Response(null, { status: 204 }), "Download failed: HTTP 204"],
  ["a refused connection", () => async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
  ["a line cut again and again", (clock) => steady(clock, undefined, (c, stop) => {
    clock.add("server", 5, () => (stop(), c.error(new TypeError("network error"))));
  }), "network error"],
];
for (const [name, answer, message] of broken) {
  test(`download: ${name} on one stream fails the test and stops the others`, async (t) => {
    const w = world(t, (clock) => {
      const good = steady(clock), bad = answer(clock);
      return { download: (signal, n) => (n === 1 || n > 2 ? bad : good)(signal, n) };
    });
    let calls = 0;
    const { error, at } = await w.clock.finish(measureDownload(session({ duration: 3 }), () => calls++));
    assert.equal(error?.message, message);
    assert.ok(at < (error instanceof TypeError ? 1_600 : 800), `reported only at ${at} ms`);
    assert.ok(w.of("download").every((r) => r.init.signal!.aborted), "a stream wasn't stopped");
    await assertQuiet(w, () => calls);
  });
}

test("download: a stream that runs out of data asks for more, and its bytes add up", async (t) => {
  const w = world(t, (clock) => {
    const sent: number[] = [];
    return {
      // 35 pieces, 10 ms apart, and then the end.
      download: (signal, n) => new Response(new ReadableStream({
        start(c) {
          sent[n] = 0;
          const timer = clock.add("server", 10, () => {
            c.enqueue(new Uint8Array(1000));
            if (++sent[n]! === 35) clock.timers.delete(timer), c.close();
          }, 10);
          signal.addEventListener("abort", () => clock.timers.delete(timer) && c.error(signal.reason));
        },
      })),
    };
  });
  const { value } = await w.clock.finish(measureDownload(session({ streams: 1 }), () => {}));
  assert.deepEqual(w.of("download").map((r) => r.at), [0, 350, 700, 1050, 1400]);
  near(value!.mbps, 0.8, "mbps");
});

test("download: a stream that ends just as the test stops isn't started again", async (t) => {
  const w = world(t, (clock) => ({
    download: (signal) => new Response(new ReadableStream({
      start(c) {
        const timer = clock.add("server", 10, () => c.enqueue(new Uint8Array(1000)), 10);
        signal.addEventListener("abort", () => (clock.timers.delete(timer), c.close()));
      },
    })),
  }));
  const { error } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.equal(error, undefined);
  assert.equal(w.of("download").length, 3);
});

test("download: when it finishes, no request, timer or live update is left", async (t) => {
  const w = world(t);
  let calls = 0;
  const { value } = await w.clock.finish(measureDownload(session(), () => calls++));
  assert.ok(value);
  assert.ok(w.of("download").every((r) => r.init.signal!.aborted), "a stream wasn't stopped");
  await assertQuiet(w, () => calls);
});

test("download: a finished test waits for slow connections to close before the next phase", async (t) => {
  let closed = 0;
  const w = world(t, (clock) => {
    const good = steady(clock);
    return {
      download: (signal, n) => n > 0 ? good(signal, n) : new Promise((_, reject) =>
        signal.addEventListener("abort", () => clock.add("server", 300, () => (closed = clock.now, reject(signal.reason))))),
    };
  });
  const { value, at } = await w.clock.finish(measureDownload(session(), () => {}));
  near(value!.mbps, 1.6, "mbps"); // two streams, and the wait isn't counted
  assert.ok(closed > 0, "the slow connection never closed");
  assert.equal(at, closed);
});

// ---- Ping during a download ----

test("download: pings during warm-up aren't made, and later ones are", async (t) => {
  const w = world(t, (clock) => ({ probe: (signal) => after(clock, 20, () => new Response("{}"), signal) }));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.ok(w.of("probe")[0]!.at >= 600, `first ping at ${w.of("probe")[0]!.at} ms`);
  assert.equal(value!.ping?.median, 20);
  assert.equal(value!.ping?.max, 20);
});

test("download: pings that never come back leave no ping, but keep the speed", async (t) => {
  const w = world(t, () => ({ probe: hang }));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.equal(value!.ping, null);
  near(value!.mbps, 2.4, "mbps");
  assert.equal(w.of("probe").length, 1); // one at a time
  assert.equal(w.of("probe")[0]!.open, false);
});

test("download: a ping that fails halfway keeps the ones before it", async (t) => {
  const w = world(t, (clock) => ({
    probe: (signal, n) => n < 3 ? after(clock, 10 * (n + 1), () => new Response("{}"), signal) : new Response("", { status: 500 }),
  }));
  const { value } = await w.clock.finish(measureDownload(session(), () => {}));
  assert.deepEqual([value!.ping?.count, value!.ping?.min, value!.ping?.median, value!.ping?.max], [3, 10, 20, 30]);
  near(value!.mbps, 2.4, "mbps");
});

test("two downloads at once keep their own counts", async (t) => {
  const w = world(t);
  const both = Promise.all([
    measureDownload(session({ streams: 1 }), () => {}),
    measureDownload(session({ streams: 4 }), () => {}),
  ]);
  const { value } = await w.clock.finish(both);
  near(value![0].mbps, 0.8, "one stream");
  near(value![1].mbps, 3.2, "four streams");
});

// ---- Upload: time ----

test("upload: the server's clock decides, whatever its starting point and the page's delays", async (t) => {
  const w = world(t, (clock) => ({
    // The count is taken when the ping arrives; the answer takes a while, unevenly.
    probe: (signal, n) => {
      const report = { t: 7_000_000 + clock.now, bytes: clock.now * 250 };
      return after(clock, (n * 37) % 90, () => Response.json(report), signal);
    },
  }));
  const { value } = await w.clock.finish(measureUpload(session(), () => {}));
  near(value!.mbps, 2, "mbps");
});

test("upload: bytes counted before this test started aren't credited to it", async (t) => {
  const w = world(t, (clock) => ({ probe: () => Response.json({ t: 50 + clock.now, bytes: 9e9 + clock.now * 125 }) }));
  const { value } = await w.clock.finish(measureUpload(session(), () => {}));
  near(value!.mbps, 1, "mbps");
});

test("upload: the first count is taken before anything is sent", async (t) => {
  const w = world(t, (clock) => ({ probe: (signal) => after(clock, 200, () => Response.json({ t: clock.now, bytes: clock.now * 125 }), signal) }));
  await w.clock.finish(measureUpload(session(), () => {}));
  assert.equal(w.requests[0]!.kind, "probe");
  assert.ok(w.of("upload").every((r) => r.at >= 200), `sent at ${w.of("upload").map((r) => r.at)} ms`);
  assert.equal(w.of("upload").length, 3);
});

test("upload: only pings sent after warm-up count as ping under load", async (t) => {
  const w = world(t, (clock) => ({
    probe: (signal) => after(clock, clock.now < 500 ? 180 : 20, () => Response.json({ t: clock.now, bytes: clock.now * 125 }), signal),
  }));
  const { value } = await w.clock.finish(measureUpload(session(), () => {}));
  assert.equal(value!.ping?.max, 20);
  assert.equal(value!.ping?.min, 20);
});

test("upload: slow pings are never sent on top of each other", async (t) => {
  let open = 0, most = 0;
  const w = world(t, (clock) => ({
    probe: (signal) => {
      most = Math.max(most, ++open);
      return after(clock, 400, () => (open--, Response.json({ t: clock.now, bytes: clock.now * 125 })), signal);
    },
  }));
  await w.clock.finish(measureUpload(session(), () => {}));
  assert.equal(most, 1);
  assert.equal(new Set(w.of("probe").map((r) => r.url)).size, w.of("probe").length, "a ping address was used twice");
});

test("upload: live speed still shows when each ping takes over a second", async (t) => {
  const w = world(t, (clock) => ({
    probe: (signal) => after(clock, 1_200, () => Response.json({ t: clock.now, bytes: clock.now * 125 }), signal),
  }));
  const live: number[] = [];
  const { value } = await w.clock.finish(measureUpload(session({ duration: 8, warmup: 2 }), (v) => live.push(v)));
  near(value!.mbps, 1, "final mbps");
  assert.deepEqual(live.map((v) => Math.round(v * 1000) / 1000), live.map(() => 1));
});

// ---- Upload: failure ----

test("upload: a server that receives nothing is a stall after 10 seconds", async (t) => {
  const w = world(t, (clock) => ({ probe: () => Response.json({ t: clock.now, bytes: 0 }) }));
  let calls = 0;
  const { error, at } = await w.clock.finish(measureUpload(session(), () => calls++));
  assert.equal(error?.message, "Upload stalled");
  assert.ok(at > 10_000 && at <= 10_300, `gave up at ${at} ms`);
  await assertQuiet(w, () => calls);
});

test("upload: data that arrives in bursts 9 seconds apart is slow, not stalled", async (t) => {
  const w = world(t, (clock) => ({ probe: () => Response.json({ t: clock.now, bytes: Math.floor(clock.now / 9_000) * 1e6 }) }));
  const { error, at } = await w.clock.finish(measureUpload(session({ duration: 20, warmup: 1 }), () => {}));
  assert.equal(error, undefined);
  assert.ok(at >= 29_000, `ended at ${at} ms`);
});

test("upload: data that stops for good halfway is a stall, counted from the last arrival", async (t) => {
  const w = world(t, (clock) => ({ probe: () => Response.json({ t: clock.now, bytes: Math.min(clock.now, 5_000) * 125 }) }));
  const { error, at } = await w.clock.finish(measureUpload(session({ duration: 30 }), () => {}));
  assert.equal(error?.message, "Upload stalled");
  assert.ok(at > 15_000 && at <= 15_300, `gave up at ${at} ms`);
});

test("upload: if the first count can't be had, nothing is sent", async (t) => {
  const w = world(t, () => ({ probe: () => new Response("", { status: 404 }) }));
  const { error } = await w.clock.finish(measureUpload(session(), () => {}));
  assert.equal(error?.message, "Ping failed: HTTP 404");
  assert.equal(w.of("upload").length, 0);
});

test("upload: a test the server forgets halfway fails and stops every stream", async (t) => {
  const w = world(t, (clock) => ({
    probe: () => clock.now < 700 ? Response.json({ t: clock.now, bytes: clock.now * 125 }) : new Response("", { status: 404 }),
  }));
  let calls = 0;
  const { error } = await w.clock.finish(measureUpload(session(), () => calls++));
  assert.equal(error?.message, "Ping failed: HTTP 404");
  assert.ok(w.of("upload").every((r) => !r.open && r.init.signal!.aborted), "a stream wasn't stopped");
  await assertQuiet(w, () => calls);
});

test("upload: a ping that hangs halfway times out after 10 seconds instead of forever", async (t) => {
  const w = world(t, (clock) => ({
    probe: (signal) => clock.now < 700 ? Response.json({ t: clock.now, bytes: clock.now * 125 }) : hang(signal),
  }));
  const { error, at } = await w.clock.finish(measureUpload(session(), () => {}));
  assert.equal(error?.name, "TimeoutError");
  assert.equal(at, w.of("probe").at(-1)!.at + 10_000);
  assert.ok(w.of("upload").every((r) => !r.open), "a stream was left open");
});

test("upload: one refused piece fails the test at once", async (t) => {
  const w = world(t, (clock) => ({
    upload: (signal, n) => n === 2 ? after(clock, 333, () => new Response("", { status: 413 }), signal) : hang(signal),
  }));
  let calls = 0;
  const { error, at } = await w.clock.finish(measureUpload(session(), () => calls++));
  assert.equal(error?.message, "Upload failed: HTTP 413");
  assert.ok(at < 500, `reported only at ${at} ms`);
  assert.ok(w.of("upload").every((r) => !r.open), "a stream was left open");
  await assertQuiet(w, () => calls);
});

test("upload: each finished piece is followed by the next on that stream only", async (t) => {
  const w = world(t, (clock) => ({
    upload: (signal, n) => n === 1 || n >= 3 ? after(clock, 300, () => new Response(null, { status: 204 }), signal) : hang(signal),
  }));
  const { value } = await w.clock.finish(measureUpload(session(), () => {}));
  near(value!.mbps, 1, "mbps");
  const [first] = w.of("upload");
  const starts = w.of("upload").map((r) => r.at - first!.at);
  assert.deepEqual(starts.slice(0, 7), [0, 0, 0, 300, 600, 900, 1200]);
  assert.ok(w.of("upload").every((r) => r.init.body === first!.init.body), "a piece was built again");
  const sent = w.of("upload").length;
  await w.clock.advance(2_000);
  assert.equal(w.of("upload").length, sent);
});

for (const [name, first, last] of [["clears", true, false], ["appears", false, true]] as const) {
  test(`upload: crowding that ${name} during the test is reported as it was at the end`, async (t) => {
    const w = world(t, (clock) => ({
      probe: () => Response.json({ t: clock.now, bytes: clock.now * 125, crowded: clock.now < 1_000 ? first : last }),
    }));
    const { value } = await w.clock.finish(measureUpload(session(), () => {}));
    assert.equal(value!.crowded, last);
  });
}

// ---- Over sockets ----

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent = 0;
  url: string;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: ArrayBuffer }) => void;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  open() { this.readyState = 1; this.onopen?.(); }
  send(data: Uint8Array) { this.sent += data.byteLength; this.bufferedAmount += data.byteLength; }
  close() { if (this.readyState < 3) { this.readyState = 3; this.onclose?.(); } }
}
function sockets(w: ReturnType<typeof world>) {
  FakeSocket.all = [];
  w.put(globalThis, "WebSocket", FakeSocket);
  return FakeSocket.all;
}

test("sockets: a download counts every message and closes every socket at the end", async (t) => {
  const w = world(t);
  const all = sockets(w);
  const feed = w.clock.add("server", 10, () => {
    for (const s of all) if (s.readyState < 3) s.onmessage?.({ data: new ArrayBuffer(1000) });
  }, 10);
  const { value, error } = await w.clock.finish(measureDownload(session({ sockets: true }), () => {}));
  w.clock.timers.delete(feed);
  assert.equal(error, undefined); // closing them ourselves isn't a failure
  near(value!.mbps, 2.4, "mbps");
  assert.deepEqual(all.map((s) => [s.url, s.readyState]), Array(3).fill(["ws://test/api/test/1/socket/download", 3]));
  assert.equal(w.of("download").length, 0);
});

test("sockets: one that drops halfway is opened again, and the result stands", async (t) => {
  const w = world(t);
  const all = sockets(w);
  w.clock.add("server", 450, () => all[1]!.close());
  const feed = w.clock.add("server", 10, () => all.forEach((s) => s.readyState < 3 && s.onmessage?.({ data: new ArrayBuffer(1000) })), 10);
  const { value } = await w.clock.finish(measureDownload(session({ sockets: true }), () => {}));
  w.clock.timers.delete(feed);
  assert.ok(value!.mbps > 0);
  assert.deepEqual(all.map((s) => s.readyState), [3, 3, 3, 3]);
  await assertQuiet(w, () => all.length);
});

test("sockets: an upload sends once open, keeps the line full, and stops at the end", async (t) => {
  const w = world(t);
  const all = sockets(w);
  const work = measureUpload(session({ sockets: true, streams: 2 }), () => {});
  await w.clock.advance(100);
  assert.deepEqual(all.map((s) => s.sent), [0, 0]);
  all[0]!.open(); // the second never opens
  await w.clock.advance(50);
  const queued = all[0]!.sent;
  assert.ok(queued > 0, "nothing was sent after opening");
  await w.clock.advance(50);
  assert.equal(all[0]!.sent, queued, "piled up more than the line took");
  all[0]!.bufferedAmount = 0;
  await w.clock.advance(50);
  assert.ok(all[0]!.sent > queued, "didn't refill");
  const { value } = await w.clock.finish(work);
  near(value!.mbps, 1, "mbps");
  const total = all[0]!.sent;
  all[0]!.bufferedAmount = 0;
  all[1]!.open(); // too late
  await assertQuiet(w, () => all[0]!.sent);
  assert.deepEqual(all.map((s) => s.sent), [total, 0]);
});

// ---- Opening and closing a test ----

test("opening a test gives up after 10 seconds of silence, having asked once", async (t) => {
  const w = world(t, () => ({ other: hang }));
  const { error, at } = await w.clock.finish(openTest("http://test"));
  assert.equal(error?.name, "TimeoutError");
  assert.equal(at, 10_000);
  assert.deepEqual(w.requests.map((r) => [r.init.method, r.url]), [["POST", "http://test/api/test"]]);
});

test("a try after one that timed out has its own 10 seconds", async (t) => {
  const w = world(t, (clock) => ({
    other: (signal, n) => n === 0 ? hang(signal) : after(clock, 9_000, () => Response.json({ id: "second" }), signal),
  }));
  assert.equal((await w.clock.finish(openTest("http://test"))).error?.name, "TimeoutError");
  const { value, at } = await w.clock.finish(openTest("http://test"));
  assert.equal(value, "http://test/api/test/second");
  assert.equal(at, 19_000);
});

test("two tests opened at once each get their own answer, even out of order", async (t) => {
  const w = world(t, (clock) => ({
    other: (signal, n) => n === 0
      ? after(clock, 500, () => Response.json({ id: "slow" }), signal)
      : after(clock, 100, () => Response.json({ reason: "busy", retryAfter: 5 }, { status: 503 }), signal),
  }));
  const [slow, refused] = (await w.clock.finish(Promise.allSettled([openTest("http://test"), openTest("http://test")]))).value!;
  assert.deepEqual(slow, { status: "fulfilled", value: "http://test/api/test/slow" });
  assert.ok(refused!.status === "rejected" && refused.reason instanceof RefusedError);
  assert.deepEqual(refused.reason.refusal, { reason: "busy", retryAfter: 5 });
  assert.equal(refused.reason.message, "The server refused the test: busy");
});

test("an answer cut off halfway through is an error, not a test or a refusal", async (t) => {
  const w = world(t, () => ({
    other: () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"id":"abc"'));
        c.error(new TypeError("network error"));
      },
    }), { status: 201 }),
  }));
  const { value, error } = await w.clock.finish(openTest("http://test"));
  assert.equal(value, undefined);
  assert.ok(error instanceof Error && !(error instanceof RefusedError), `${error}`);
});

test("closing a test waits for a silent server 2 seconds at most, and never fails", async (t) => {
  const w = world(t, () => ({ other: hang }));
  const { error, at } = await w.clock.finish(closeTest(TEST));
  assert.equal(error, undefined);
  assert.equal(at, 2_000);
  assert.deepEqual(w.requests.map((r) => [r.init.method, r.url]), [["DELETE", TEST]]);
});

test("closing a test when the network is gone, and again when the server forgot it, is fine", async (t) => {
  const w = world(t, () => ({
    other: (_, n) => {
      if (n === 0) throw new TypeError("Failed to fetch");
      return new Response("", { status: 404 });
    },
  }));
  for (const time of ["first", "second"]) {
    const end = await w.clock.finish(closeTest(TEST));
    assert.deepEqual(end, { value: undefined, at: 0 }, `${time} close`);
  }
  assert.equal(w.requests.length, 2);
});
