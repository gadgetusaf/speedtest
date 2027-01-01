import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { closeTest, openTest, RefusedError } from "../../engine/session.ts";
import { measureDownload, measureUpload } from "../../engine/transfer.ts";
import type { Session } from "../../engine/types.ts";

// Damaged, hostile and nonsensical answers from the server or something in
// between. Time is simulated, so ten seconds of silence pass in an instant and
// speeds come out exact.

const TEST = "http://test/api/test/1";
const session = (o: Partial<Session> = {}): Session =>
  ({ server: "http://test", test: TEST, duration: 1, warmup: 0.5, streams: 1, pings: 1, sockets: false, ...o });

// ---- a clock that only moves when everything is waiting

type Timer = { at: number; every: number; run: () => void };
let now = 0;
let timers = new Map<number, Timer>();
let nextId = 1;
const add = (run: () => void, ms = 0, every = 0) => (timers.set(nextId, { at: now + ms, every, run }), nextId++);
const intervals = () => [...timers.values()].filter((t) => t.every > 0).length;

async function idle() {
  for (let i = 0; i < 2; i++) await new Promise((r) => setImmediate(r));
}

async function advance(until: () => boolean, limit: number) {
  await idle();
  while (!until()) {
    const next = [...timers].reduce<[number, Timer] | null>((a, b) => (a && a[1].at <= b[1].at ? a : b), null);
    if (!next || next[1].at > limit) return;
    const [id, timer] = next;
    now = Math.max(now, timer.at);
    if (timer.every) timer.at += timer.every;
    else timers.delete(id);
    timer.run();
    await idle();
  }
}

type Outcome<T> = { value?: T; error?: Error; ms: number };

/** Runs `work` to its end in simulated time, and says how it ended and when. */
async function settle<T>(work: Promise<T>, limitMs = 60_000): Promise<Outcome<T>> {
  const begun = now;
  let end: Outcome<T> | undefined;
  work.then((value) => (end = { value, ms: now - begun }), (error) => (end = { error, ms: now - begun }));
  await advance(() => end !== undefined, begun + limitMs);
  assert.ok(end, `still running after ${limitMs / 1000} simulated seconds`);
  return end;
}

const sameError = (end: Outcome<unknown>, message: string, input = "") =>
  assert.equal(end.error?.message ?? `no error, but ${JSON.stringify(end.value)}`, message, input);

/** Resolves after simulated `ms`, or rejects as fetch does when aborted. */
const later = <T>(ms: number, signal: AbortSignal | null | undefined, value: () => T) =>
  new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const id = add(() => { try { resolve(value()); } catch (e) { reject(e); } }, ms);
    signal?.addEventListener("abort", () => (timers.delete(id), reject(signal.reason)), { once: true });
  });
const never = (signal?: AbortSignal | null) => later(1e9, signal, () => assert.fail("not reached"));

const real = {
  fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, WebSocket: globalThis.WebSocket,
};
const realTimeout = AbortSignal.timeout;
const realNow = Object.getOwnPropertyDescriptor(performance, "now");
const realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");

beforeEach(() => {
  now = 5_000;
  timers = new Map();
  const clear = (id: unknown) => void timers.delete(id as number);
  Object.assign(globalThis, {
    setTimeout: (f: () => void, ms?: number) => add(f, ms),
    setInterval: (f: () => void, ms: number) => add(f, ms, ms),
    clearTimeout: clear, clearInterval: clear,
  });
  AbortSignal.timeout = (ms) => {
    const c = new AbortController();
    add(() => c.abort(new DOMException("The operation timed out", "TimeoutError")), ms);
    return c.signal;
  };
  Object.defineProperty(performance, "now", { value: () => now, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { href: "http://test/" }, configurable: true, writable: true });
});

afterEach(() => {
  Object.assign(globalThis, real);
  AbortSignal.timeout = realTimeout;
  if (realNow) Object.defineProperty(performance, "now", realNow);
  else delete (performance as { now?: unknown }).now;
  if (realLocation) Object.defineProperty(globalThis, "location", realLocation);
  else delete (globalThis as { location?: unknown }).location;
});

// ---- a server that can misbehave

type Init = RequestInit & { signal: AbortSignal };
type Handler = (init: Init, nth: number) => Promise<unknown>;
type Seen = { kind: "ping" | "download" | "upload"; signal: AbortSignal; at: number };

function serve(h: { ping?: Handler; download?: Handler; upload?: Handler }): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string, init: Init) => {
    const kind = url.startsWith(`${TEST}/download?`) ? "download" : url === `${TEST}/upload` ? "upload" : "ping";
    if (kind === "ping") assert.ok(url.startsWith(`${TEST}?`), url);
    const nth = seen.filter((s) => s.kind === kind).length;
    // Without this, a loop that never waits would hang the whole file.
    if (seen.length > 3_000) throw new Error("asked the server over 3,000 times");
    seen.push({ kind, signal: init.signal, at: now });
    return (h[kind] ?? ((i: Init) => later(5, i.signal, () => new Response("{}"))))(init, nth);
  }) as unknown as typeof fetch;
  return seen;
}
const count = (seen: Seen[], kind: Seen["kind"]) => seen.filter((s) => s.kind === kind).length;
const stillOpen = (seen: Seen[]) => seen.filter((s) => s.kind !== "ping" && !s.signal.aborted).length;

/** A response whose pieces have these sizes and come 10 ms apart, 5 ms off the sampling. */
function pieces(signal: AbortSignal, size: (nth: number) => number | null, first = 5) {
  let n = 0;
  const read = () =>
    later(n ? 10 : first, signal, () => {
      const byteLength = size(n++);
      return byteLength === null ? { done: true } : { done: false, value: { byteLength } };
    });
  return { ok: true, status: 200, body: { getReader: () => ({ read }) } };
}
/** 1,000 bytes every 10 ms: 0.8 Mbps. */
const steady: Handler = async ({ signal }) => pieces(signal, () => 1000);

/** Answers pings with these reports, the last one repeating. `rtt` 20 + 30 + 50 makes one every 100 ms. */
const reports = (list: (nth: number) => unknown): Handler => (init, nth) =>
  later(20, init.signal, () => {
    const r = list(nth);
    return new Response(typeof r === "string" ? r : JSON.stringify(r));
  });
/** 12,500 bytes every 100 ms: 1 Mbps. */
const good = (n: number) => ({ t: n * 100, bytes: n * 12_500 });
const hold: Handler = ({ signal }) => never(signal);

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}
const close = (got: number, want: number, input: string) =>
  assert.ok(Math.abs(got - want) <= Math.abs(want) * 1e-9, `${input}: got ${got}, want ${want}`);

// ---- openTest

const answer = (body: BodyInit | null, status = 201) => (globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch);
const opening = () => settle(openTest("http://test"));

test("openTest: an answer cut off halfway is reported by its status, not as a JSON error", async () => {
  for (const body of ['{"id":"abc', "", '{"id":"abc"}}']) {
    answer(body);
    sameError(await opening(), "The server answered HTTP 201", JSON.stringify(body));
  }
});

test("openTest: JSON that isn't an object is no test", async () => {
  for (const body of ["null", "true", "7", '"abc"', '["abc"]', '[{"id":"abc"}]']) {
    answer(body);
    sameError(await opening(), "The server answered HTTP 201", body);
  }
});

test("openTest: an ID that isn't text never ends up in a URL", async () => {
  for (const id of [null, 0, 12, true, ["abc"], { toString: "abc" }]) {
    answer(JSON.stringify({ id }));
    sameError(await opening(), "The server answered HTTP 201", JSON.stringify(id));
  }
});

test("openTest: an ID on a failed answer isn't used", async () => {
  for (const status of [400, 429, 500, 503]) {
    answer('{"id":"abc"}', status);
    sameError(await opening(), `The server answered HTTP ${status}`);
  }
});

test("openTest: a reason that isn't text is a plain error, not a refusal", async () => {
  for (const reason of [null, 5, true, {}, ["hourly"]]) {
    answer(JSON.stringify({ reason, retryAfter: 9 }), 429);
    const end = await opening();
    sameError(end, "The server answered HTTP 429", JSON.stringify(reason));
    assert.ok(!(end.error instanceof RefusedError), JSON.stringify(reason));
  }
});

test("openTest: a reason with markup or odd Unicode arrives unchanged", async () => {
  for (const reason of ["<img src=x onerror=alert(1)>", "\u202Eylruoh\u0000", "👩‍👩‍👧 é e\u0301", "__proto__", "$& %s"]) {
    answer(JSON.stringify({ reason, retryAfter: 5 }), 429);
    const end = await opening();
    sameError(end, `The server refused the test: ${reason}`);
    assert.deepEqual((end.error as RefusedError).refusal, { reason, retryAfter: 5 });
  }
});

test("openTest: an unusable wait becomes one minute", async () => {
  for (const wait of ["", ',"retryAfter":null', ',"retryAfter":"soon"', ',"retryAfter":{}', ',"retryAfter":[1,2]', ',"retryAfter":0']) {
    answer(`{"reason":"busy"${wait}}`, 503);
    assert.deepEqual(((await opening()).error as RefusedError).refusal, { reason: "busy", retryAfter: 60 }, wait);
  }
});

test("openTest: a wait is never negative or endless", async () => {
  const wrong: string[] = [];
  for (const wait of ["-5", "-3600", "1e999", '"Infinity"']) {
    answer(`{"reason":"busy","retryAfter":${wait}}`, 503);
    const { retryAfter } = ((await opening()).error as RefusedError).refusal;
    if (!(retryAfter > 0 && Number.isFinite(retryAfter))) wrong.push(`${wait} became ${retryAfter}`);
  }
  assert.deepEqual(wrong, []);
});

test("openTest: a refusal counts even if a proxy turned its status into 200", async () => {
  answer('{"reason":"daily","retryAfter":30}', 200);
  const end = await opening();
  assert.ok(end.error instanceof RefusedError, String(end.error ?? end.value));
  assert.equal(end.error.refusal.reason, "daily");
});

test("openTest: a connection lost while reading the answer is reported by its status", async () => {
  answer(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"id":')), c.error(new TypeError("terminated"))) }), 502);
  sameError(await opening(), "The server answered HTTP 502");
});

test("openTest: a server that never answers is given up on after 10 seconds", async () => {
  globalThis.fetch = ((_: string, init: Init) => never(init.signal)) as unknown as typeof fetch;
  const end = await opening();
  assert.deepEqual([end.error?.name, end.ms], ["TimeoutError", 10_000]);
});

// ---- closeTest

test("closeTest: a failing server or lost network doesn't spoil the finished result", async () => {
  const asked: unknown[] = [];
  for (const reply of [() => Promise.reject(new TypeError("Failed to fetch")), async () => new Response("<h1>no</h1>", { status: 500 })]) {
    globalThis.fetch = ((url: string, init: Init) => (asked.push([init.method, url]), reply())) as unknown as typeof fetch;
    const end = await settle(closeTest(TEST));
    assert.equal(end.error, undefined);
  }
  assert.deepEqual(asked, [["DELETE", TEST], ["DELETE", TEST]]);
});

test("closeTest: a server that never answers holds the result back 2 seconds at most", async () => {
  globalThis.fetch = ((_: string, init: Init) => never(init.signal)) as unknown as typeof fetch;
  const end = await settle(closeTest(TEST));
  assert.deepEqual([end.error, end.ms], [undefined, 2_000]);
});

// ---- measureDownload

const download = (o?: Partial<Session>, onValue: (mbps: number, ms: number) => void = () => {}) => settle(measureDownload(session(o), onValue));

test("download: an error page's bytes are never counted as speed", async () => {
  for (const status of [403, 404, 429, 500, 503]) {
    const seen = serve({ download: async () => new Response("x".repeat(50_000), { status }) });
    sameError(await download({ streams: 3 }), `Download failed: HTTP ${status}`);
    assert.equal(stillOpen(seen), 0, `HTTP ${status} left streams open`);
  }
});

test("download: an answer without a body is a failure", async () => {
  serve({ download: async () => new Response(null, { status: 204 }) });
  sameError(await download(), "Download failed: HTTP 204");
});

test("download: bodies cut short are asked for again and all their bytes count", async () => {
  // Five pieces, then an early end, which itself takes one 10 ms turn. The next
  // request starts 5 ms in, so 5,000 bytes take 55 ms.
  const seen = serve({ download: async ({ signal }) => pieces(signal, (n) => (n < 5 ? 1000 : null)) });
  const end = await download({ duration: 3.3, warmup: 1.1 });
  assert.ok(count(seen, "download") > 70, `${count(seen, "download")} requests`);
  const want = (5000 * 8) / 55 / 1000;
  assert.ok(Math.abs(end.value!.mbps - want) < want * 0.01, `${end.value!.mbps}, want about ${want}`);
});

test("download: bodies that are always empty end as a stall", async () => {
  serve({ download: ({ signal }) => later(40, signal, () => new Response("")) });
  const end = await download();
  sameError(end, "Download stalled");
  assert.ok(end.ms > 10_000 && end.ms <= 10_200, `after ${end.ms} ms`);
});

test("download: a stall shows zero speed all along and leaves nothing running", async () => {
  const shown: number[] = [];
  const seen = serve({ download: hold });
  sameError(await download({ streams: 4 }, (v, ms) => shown.push(v, ms)), "Download stalled");
  assert.ok(shown.length > 0 && shown.every((v) => v === 0), `${shown.filter((v) => v !== 0)}`);
  assert.deepEqual([stillOpen(seen), intervals()], [0, 0]);
});

test("download: with no streams to run it says so instead of waiting forever", async () => {
  for (const streams of [0, -1, NaN]) {
    serve({});
    sameError(await download({ streams }), "Download stalled", `${streams} streams`);
  }
});

test("download: data that starts just before the stall limit is measured from there", async () => {
  serve({ download: async ({ signal }) => pieces(signal, () => 1000, 9_905) });
  const end = await download();
  assert.equal(end.error, undefined);
  close(end.value!.mbps, 0.8, "speed");
  assert.equal(end.ms, 9_900 + 1_500); // the wait, then warm-up and test in full
});

test("download: a stream of five that keeps breaking ends the test with its own error", async () => {
  const shown: number[] = [];
  const seen = serve({
    download: async ({ signal }, nth) => pieces(signal, (n) => {
      if (nth === 3 && n === 60 || nth > 4) throw new TypeError("network error on stream 4");
      return 1000;
    }),
  });
  sameError(await download({ streams: 5, duration: 5 }, (v) => shown.push(v)), "network error on stream 4");
  const calls = shown.length;
  await advance(() => false, now + 3_000);
  assert.deepEqual([stillOpen(seen), shown.length - calls], [0, 0], "open streams, late updates");
});

test("download: being cut off by a limit midway is an error, not a slow result", async () => {
  serve({
    download: async ({ signal }, nth) => (nth === 0 ? pieces(signal, (n) => (n < 100 ? 1000 : null)) : new Response('{"reason":"hourly"}', { status: 429 })),
  });
  sameError(await download(), "Download failed: HTTP 429");
});

test("download: broken pings leave the speed right and the ping empty", async () => {
  serve({ download: steady, ping: ({ signal }) => later(5, signal, () => new Response("no", { status: 500 })) });
  const end = await download();
  assert.equal(end.value!.ping, null);
  close(end.value!.mbps, 0.8, "speed");
});

test("download: pings that worked before one failed are kept", async () => {
  serve({ download: steady, ping: ({ signal }, nth) => later(nth === 0 ? 8 : 12, signal, () => new Response("", { status: nth < 2 ? 200 : 502 })) });
  const { ping } = (await download()).value!;
  assert.deepEqual(ping, { median: 10, min: 8, max: 12, jitter: 2, spikes: 0, count: 2 });
});

test("download: pings that hang don't hold up the result", async () => {
  serve({ download: steady, ping: hold });
  const end = await download();
  assert.deepEqual([end.value?.ping, end.ms], [null, 1_600]);
});

test("download: byte counts far past 32 bits stay exact", async () => {
  // 10 GB every 10 ms is 8 Tbps.
  serve({ download: async ({ signal }) => pieces(signal, () => 1e10) });
  const shown: number[] = [];
  close((await download({}, (v) => shown.push(v))).value!.mbps, 8e6, "result");
  close(shown.at(-1)!, 8e6, "live");
});

test("download: a test of no length still measures between two samples, not a speed of 0 or NaN", async () => {
  serve({ download: steady });
  const end = await download({ duration: 0 });
  assert.ok(end.value!.mbps > 0, JSON.stringify(end));
});

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  static script: (ws: FakeSocket) => void = () => {};
  readyState = 1;
  bufferedAmount = 1e12;
  closed = false;
  url: string;
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
    FakeSocket.script(this);
  }
  close() { this.closed = true; }
  send() {}
}
function sockets(script: (ws: FakeSocket) => void) {
  FakeSocket.all = [];
  FakeSocket.script = script;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  return FakeSocket.all;
}

test("download: a stream whose socket is cut twice goes on with plain requests, and says so", async () => {
  const seen = serve({ download: steady });
  const all = sockets((ws) => {
    add(() => ws.onmessage!({ data: new ArrayBuffer(1000) }), 5, 10);
    if (all.length === 2 || all.length > 3) add(() => ws.onclose!(), all.length > 3 ? 1 : 100);
  });
  const end = await download({ sockets: true, streams: 3, duration: 5 });
  assert.equal(end.value?.fell, true);
  assert.deepEqual(all.map((ws) => [ws.url, ws.closed]), Array(4).fill(["ws://test/api/test/1/socket/download", true]));
  assert.equal(seen.filter((s) => s.kind === "download").length, 1);
  assert.equal(stillOpen(seen), 0);
});

test("download: sockets that open but bring nothing give way to plain requests", async () => {
  const seen = serve({ download: steady });
  const all = sockets((ws) => add(() => ws.onopen!(), 5));
  const end = await download({ sockets: true, streams: 3, duration: 1 });
  assert.ok(end.value!.mbps > 0 && end.value!.fell, JSON.stringify(end));
  assert.equal(all.length, 3);
  assert.equal(seen.filter((s) => s.kind === "download").length, 3);
});

test("download: one that begins and then brings nothing was cut off, and isn't slow", async () => {
  serve({});
  sockets((ws) => { for (let i = 1; i < 60; i++) add(() => ws.onmessage!({ data: new ArrayBuffer(1000) }), i * 10); });
  sameError(await download({ sockets: true, duration: 8 }), "no data came for 5 seconds");
});

test("download: pings that never get through the queue count as the wait they had", async () => {
  serve({ download: steady, ping: (init) => never(init.signal) });
  const end = await download({ warmup: 1, duration: 4 });
  assert.equal(end.value!.ping!.count, 1);
  assert.ok(end.value!.ping!.median > 3_000, JSON.stringify(end.value));
});

test("upload: in a queue longer than the test, it goes on until two counts can be compared", async () => {
  // The first after the start comes at once, and the rest only every 6 seconds.
  serve({ ping: async (_, n) => {
    if (n > 1) await new Promise<void>((r) => add(r, 6_000));
    return Response.json({ t: now, bytes: n ? now * 125 : 0 });
  }, upload: hold });
  const end = await upload({ warmup: 2, duration: 3 });
  assert.ok(Math.abs(end.value!.mbps - 1) < 0.05, JSON.stringify(end));
});

test("download: a text message on the socket can't keep the test running forever", async () => {
  serve({});
  sockets((ws) => {
    add(() => ws.onmessage!({ data: "hello" }), 5);
    add(() => ws.onmessage!({ data: new ArrayBuffer(1000) }), 15, 10);
  });
  const end = await settle(measureDownload(session({ sockets: true }), () => {}), 15_000);
  assert.ok(end.error || end.value!.mbps > 0, JSON.stringify(end.value));
});

test("download: for any pattern of pieces, the result is the bytes after warm-up over their time", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const rnd = random(seed);
    const begun = now;
    const arrivals: { at: number; bytes: number }[] = [];
    serve({
      download: async ({ signal }) => {
        const read = () =>
          later(1 + Math.floor(rnd() * 150) + 0.5, signal, () => {
            const byteLength = rnd() < 0.2 ? 0 : Math.floor(rnd() * 1e6);
            arrivals.push({ at: now - begun, bytes: byteLength });
            return rnd() < 0.1 ? { done: true } : { done: false, value: { byteLength } };
          }).then((r) => (r.done && (arrivals.at(-1)!.bytes = 0), r));
        return { ok: true, status: 200, body: { getReader: () => ({ read }) } };
      },
    });
    const shown: [number, number][] = [];
    const end = await download({ streams: 1 + (seed % 4) }, (v, ms) => shown.push([v, ms]));
    // Worked out from the arrivals: samples fall on every 100 ms.
    const by = (t: number) => arrivals.reduce((sum, a) => sum + (a.at < t ? a.bytes : 0), 0);
    let start = 100;
    while (by(start) === 0) start += 100;
    start = Math.max(100, start - 100);
    const want = ((by(start + 1500) - by(start + 500)) * 8) / 1000 / 1000;
    assert.equal(end.error, undefined, `seed ${seed}: ${end.error}`);
    close(end.value!.mbps, want, `seed ${seed}`);
    assert.ok(shown.every(([v, ms]) => Number.isFinite(v) && v >= 0 && ms >= 0), `seed ${seed}: ${shown}`);
  }
});

// ---- measureUpload

const upload = (o?: Partial<Session>, onValue: (mbps: number, ms: number) => void = () => {}) => settle(measureUpload(session(o), onValue));

test("upload: nothing is sent if the first answer isn't a report", async () => {
  for (const [body, status] of [["<!doctype html><p>Sign in to Wi-Fi", 200], ['{"t":0,"by', 200], ["gone", 404]] as const) {
    const seen = serve({ ping: async () => new Response(body, { status }), upload: hold });
    const end = await upload();
    assert.ok(end.error, `${body} gave ${JSON.stringify(end.value)}`);
    if (status !== 200) sameError(end, `Ping failed: HTTP ${status}`);
    assert.equal(count(seen, "upload"), 0, body);
  }
});

test("upload: a refused upload is an error that stops the other streams", async () => {
  for (const status of [400, 413, 502]) {
    const seen = serve({
      ping: reports(good),
      upload: ({ signal }, nth) => (nth === 2 ? later(300, signal, () => new Response("", { status })) : never(signal)),
    });
    sameError(await upload({ streams: 4 }), `Upload failed: HTTP ${status}`);
    assert.deepEqual([count(seen, "upload"), stillOpen(seen)], [4, 0], `HTTP ${status}`);
  }
});

test("upload: a report that turns into a web page midway stops the test", async () => {
  const seen = serve({ ping: reports((n) => (n < 8 ? good(n) : "<h1>Bad gateway</h1>")), upload: hold });
  const end = await upload({ streams: 3 });
  assert.ok(end.error instanceof SyntaxError, String(end.error ?? JSON.stringify(end.value)));
  assert.equal(stillOpen(seen), 0);
});

test("upload: a test the server forgot midway ends with the status", async () => {
  const seen = serve({ ping: (init, n) => (n < 8 ? reports(good)(init, n) : later(20, init.signal, () => new Response("", { status: 404 }))), upload: hold });
  sameError(await upload({ streams: 3 }), "Ping failed: HTTP 404");
  assert.equal(stillOpen(seen), 0);
});

test("upload: a report that never comes is given up on after 25 seconds", async () => {
  const seen = serve({ ping: (init, n) => (n < 3 ? reports(good)(init, n) : never(init.signal)), upload: hold });
  const end = await upload();
  assert.equal(end.error?.name, "TimeoutError");
  assert.equal(now - seen.filter((s) => s.kind === "ping").at(-1)!.at, 25_000);
  assert.equal(stillOpen(seen), 0);
});

test("upload: a cache repeating one old report ends as a stall", async () => {
  const seen = serve({ ping: reports(() => ({ t: 300, bytes: 40_000 })), upload: hold });
  const end = await upload();
  sameError(end, "Upload stalled");
  assert.ok(end.ms > 10_000 && end.ms <= 10_300, `after ${end.ms} ms`);
  assert.equal(stillOpen(seen), 0);
});

test("upload: a server that never counts a byte ends as a stall, showing zero", async () => {
  const shown: number[] = [];
  serve({ ping: reports((n) => ({ t: n * 100, bytes: 0 })), upload: hold });
  sameError(await upload({}, (v, ms) => shown.push(v, ms)), "Upload stalled");
  assert.ok(shown.length > 0 && shown.every((v) => v === 0), `${shown.filter((v) => v !== 0)}`);
});

test("upload: pauses shorter than the limit add up without counting as a stall", async () => {
  // One more byte every 9 seconds, on a server whose clock barely moves.
  serve({ ping: reports((n) => ({ t: n, bytes: 1 + Math.floor(n / 90) })), upload: hold });
  const end = await upload({ duration: 0.2, warmup: 0.1 });
  assert.equal(end.error, undefined);
  assert.ok(end.ms > 25_000, `ended after ${end.ms} ms`);
});

test("upload: only a real yes counts as crowded", async () => {
  for (const crowded of ["true", "false", 1, {}, [true], null]) {
    serve({ ping: reports((n) => ({ ...good(n), crowded })), upload: hold });
    assert.equal((await upload()).value?.crowded, false, JSON.stringify(crowded));
  }
});

test("upload: the last word on crowding wins, also when it's left out", async () => {
  // Reports 0 to 15 are read: 1.5 seconds, one every 100 ms.
  for (const [from, to, want] of [[3, 14, false], [15, 99, true], [0, 0, false]] as const) {
    serve({ ping: reports((n) => (n >= from && n <= to ? { ...good(n), crowded: true } : good(n))), upload: hold });
    assert.equal((await upload()).value?.crowded, want, `crowded in reports ${from} to ${to}`);
  }
});

test("upload: where the server's clock and byte count start makes no difference", async () => {
  for (const [t, bytes] of [[1.8e12, 0], [-1e6, 0], [0, 5e14], [1.8e12, 5e14]] as const) {
    serve({ ping: reports((n) => ({ t: t + n * 100, bytes: bytes + n * 12_500 })), upload: hold });
    const end = await upload();
    assert.equal(end.error, undefined, `t ${t}, bytes ${bytes}`);
    close(end.value!.mbps, 1, `t ${t}, bytes ${bytes}`);
  }
});

test("upload: a server clock leaping past the whole test is an error, not a made-up speed", async () => {
  serve({ ping: reports((n) => (n < 3 ? good(n) : { t: 1e6, bytes: n * 12_500 })), upload: hold });
  const shown: number[] = [];
  sameError(await upload({}, (v) => shown.push(v)), "it was interrupted, as when a device sleeps");
  assert.ok(shown.every((v) => Number.isFinite(v) && v >= 0), `${shown}`);
});

test("upload: a report without a usable time ends in an error, whenever it comes", async () => {
  for (const report of [{}, [], { bytes: 1e6 }, { t: "x", bytes: 1e6 }]) {
    for (const at of [1, 9]) {
      const seen = serve({ ping: reports((n) => (n >= at ? report : good(n))), upload: hold });
      const end = await upload({ streams: 2 });
      const input = `${JSON.stringify(report)} from report ${at}`;
      assert.ok(end.error instanceof Error, `${input} gave ${JSON.stringify(end.value)}`);
      assert.equal(stillOpen(seen), 0, input);
    }
  }
});

test("upload: a result is never negative, infinite or NaN", async () => {
  const wrong: string[] = [];
  for (const bytes of [',"bytes":0', ',"bytes":-5000000', ',"bytes":1e999', ""]) {
    serve({ ping: reports((n) => (n < 15 ? good(n) : `{"t":${n * 100}${bytes}}`)), upload: hold });
    const { error, value } = await upload();
    if (!error && !(Number.isFinite(value!.mbps) && value!.mbps >= 0)) wrong.push(`{"t":1500${bytes}} gave ${value!.mbps} Mbps`);
  }
  assert.deepEqual(wrong, []);
});

test("upload: for any growing reports, the result is the bytes after warm-up over the server's time", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const rnd = random(seed);
    const list = [{ t: Math.floor(rnd() * 1e6), bytes: 0 }];
    for (let i = 1; i < 400; i++) {
      const last = list[i - 1]!;
      // Repeated times and pauses happen too.
      list.push({ t: last.t + (rnd() < 0.2 ? 0 : Math.floor(rnd() * 200)), bytes: last.bytes + (rnd() < 0.3 ? 0 : Math.floor(rnd() * 1e7)) });
    }
    serve({ ping: reports((n) => list[n]), upload: hold });
    const shown: [number, number][] = [];
    const end = await upload({}, (v, ms) => shown.push([v, ms]));
    const start = list[list.findIndex((s) => s.bytes > 0) - 1]!;
    const from = list.find((s) => s.t >= start.t + 500)!;
    const to = list.find((s) => s.t >= start.t + 1500 && s.bytes > 0)!;
    assert.equal(end.error, undefined, `seed ${seed}: ${end.error}`);
    close(end.value!.mbps, ((to.bytes - from.bytes) * 8) / (to.t - from.t) / 1000, `seed ${seed}`);
    assert.ok(shown.every(([v, ms]) => Number.isFinite(v) && v >= 0 && ms >= 0), `seed ${seed}: ${shown}`);
  }
});
