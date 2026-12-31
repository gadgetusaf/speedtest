// The rules of a transfer and of opening a test, on a pretend clock and a pretend
// server, so every speed, moment and limit can be worked out by hand.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { deflateSync } from "node:zlib";
import { closeTest, openTest, RefusedError } from "../../engine/session.ts";
import { measureDownload, measureUpload } from "../../engine/transfer.ts";
import type { Session } from "../../engine/types.ts";

const TEST = "http://test/api/test/1";
/** 100 ms of warm-up, then 300 ms measured, on one connection. */
const quick: Session = { server: "http://test", test: TEST, duration: 0.3, warmup: 0.1, streams: 1, pings: 1, sockets: false };
/** Bytes that make 1 Mbps when sent every 100 ms. */
const MBIT = 12_500;

// ---- The clock: time only moves when nothing else is left to do.

type Timer = { at: number; every: number | null; run: () => void };
let now = 0;
let nextId = 1;
let timers = new Map<number, Timer>();
let timeouts: number[] = []; // every AbortSignal.timeout asked for

function add(run: () => void, ms: number, every: number | null): number {
  timers.set(nextId, { at: now + ms, every, run });
  return nextId++;
}
const after = (ms: number, run: () => void) => add(run, ms, null);
const settleDown = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
async function step(): Promise<void> {
  let next: [number, Timer] | undefined; // the earliest; of equals, the oldest
  for (const entry of timers) if (!next || entry[1].at < next[1].at) next = entry;
  assert.ok(next, "nothing left to wait for, yet not finished");
  const [id, timer] = next;
  now = timer.at;
  if (timer.every === null) timers.delete(id);
  else timer.at += timer.every;
  timer.run();
  await settleDown();
}
/** Moves time until `work` is over, and gives its result or error. */
async function finish<T>(work: Promise<T>): Promise<{ value?: T; error?: unknown; at: number }> {
  let end: { value?: T; error?: unknown; at: number } | undefined;
  work.then((value) => (end = { value, at: now }), (error: unknown) => (end = { error, at: now }));
  await settleDown();
  while (!end) {
    assert.ok(now < 60_000, "still running after a minute");
    await step();
  }
  return end;
}
async function ok<T>(work: Promise<T>): Promise<T> {
  const end = await finish(work);
  if ("error" in end) throw end.error;
  return end.value!;
}
async function failure(work: Promise<unknown>): Promise<{ message: string; at: number }> {
  const { error, at } = await finish(work);
  assert.ok(error instanceof Error, `expected an Error, got ${String(error)}`);
  return { message: error.message, at };
}
async function pass(ms: number): Promise<void> {
  const until = now + ms;
  after(ms, () => {});
  while (now < until) await step();
}

const real = {
  fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch"),
  location: Object.getOwnPropertyDescriptor(globalThis, "location"),
  WebSocket: Object.getOwnPropertyDescriptor(globalThis, "WebSocket"),
  setTimeout: Object.getOwnPropertyDescriptor(globalThis, "setTimeout"),
  clearTimeout: Object.getOwnPropertyDescriptor(globalThis, "clearTimeout"),
  setInterval: Object.getOwnPropertyDescriptor(globalThis, "setInterval"),
  clearInterval: Object.getOwnPropertyDescriptor(globalThis, "clearInterval"),
};
const realNow = Object.getOwnPropertyDescriptor(performance, "now");
const realTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
const stub = (name: keyof typeof real, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

beforeEach(() => {
  now = 0;
  timers = new Map();
  timeouts = [];
  stub("location", { href: "http://test/" });
  stub("setTimeout", (run: () => void, ms = 0) => after(ms, run));
  stub("setInterval", (run: () => void, ms: number) => add(run, ms, ms));
  stub("clearTimeout", (id: number) => timers.delete(id));
  stub("clearInterval", (id: number) => timers.delete(id));
  Object.defineProperty(performance, "now", { value: () => now, configurable: true });
  Object.defineProperty(AbortSignal, "timeout", {
    configurable: true,
    writable: true,
    value: (ms: number) => {
      timeouts.push(ms);
      const c = new AbortController();
      after(ms, () => c.abort(new DOMException("timed out", "TimeoutError")));
      return c.signal;
    },
  });
});
afterEach(() => {
  for (const [name, was] of Object.entries(real)) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  if (realNow) Object.defineProperty(performance, "now", realNow);
  else delete (performance as { now?: unknown }).now;
  Object.defineProperty(AbortSignal, "timeout", realTimeout);
});

// ---- The server.

interface Call { kind: "download" | "upload" | "ping"; url: string; init: RequestInit; at: number }
interface Server {
  download?: (signal: AbortSignal, nth: number) => Response | Promise<Response>;
  upload?: (signal: AbortSignal, nth: number) => Response | Promise<Response>;
  /** What a ping brings back, 20 ms after it was sent at `t`. */
  ping?: (t: number, nth: number) => unknown;
}

const until = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

/** Sends pieces of `size(n)` bytes at 50 ms, 150 ms, 250 ms and so on. */
const sending = (size: (n: number) => number) => (signal: AbortSignal) => {
  let n = 0;
  return new Response(new ReadableStream({
    start(c) {
      const id = add(() => { const s = size(n++); if (s > 0) c.enqueue(new Uint8Array(s)); }, 50, 100);
      signal.addEventListener("abort", () => (timers.delete(id), c.error(signal.reason)));
    },
  }));
};
/** 1 Mbps as the server's own clock sees it. */
const steady = (t: number) => ({ t, bytes: t * 125 });

function serve(s: Server): Call[] {
  const calls: Call[] = [];
  stub("fetch", async (url: string, init: RequestInit) => {
    const kind = url.includes("/download") ? "download" : init.method === "POST" ? "upload" : "ping";
    const nth = calls.filter((c) => c.kind === kind).length;
    calls.push({ kind, url, init, at: now });
    const signal = init.signal!;
    if (kind === "download") return (s.download ?? sending(() => MBIT))(signal, nth);
    if (kind === "upload") return s.upload ? s.upload(signal, nth) : until(signal);
    const sent = now;
    const answer = (s.ping ?? steady)(sent, nth);
    await Promise.race([new Promise<void>((r) => after(20, r)), until(signal)]);
    return answer instanceof Response ? answer : Response.json(answer);
  });
  return calls;
}
const of = (calls: Call[], kind: Call["kind"]) => calls.filter((c) => c.kind === kind);

function follow() {
  const seen: [number, number][] = [];
  return { seen, onValue: (mbps: number, ms: number) => void seen.push([mbps, ms]) };
}
const nothing = () => {};

// ---- Opening and closing a test.

/** Answers every request the same way, and notes what was asked. */
function answer(make: () => Response | Promise<Response>) {
  const asked: { url: string; method: string | undefined }[] = [];
  stub("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, method: init.method });
    return make();
  });
  return asked;
}

test("opening a test is one POST to the chosen server, given 10 seconds", async () => {
  const asked = answer(() => Response.json({ id: "Ab-9" }, { status: 201 }));
  assert.equal(await openTest("https://far.example:8443"), "https://far.example:8443/api/test/Ab-9");
  assert.deepEqual(asked, [{ url: "https://far.example:8443/api/test", method: "POST" }]);
  assert.deepEqual(timeouts, [10_000]);
});

test("a server that never answers fails the opening after 10 seconds", async () => {
  stub("fetch", (_: string, init: RequestInit) => until(init.signal!));
  const { error, at } = await finish(openTest("http://test"));
  assert.equal((error as Error).name, "TimeoutError");
  assert.equal(at, 10_000);
});

for (const [what, response, message] of [
  ["a sign-in page answered with 200", () => new Response("<h1>Welcome</h1>"), "The server answered HTTP 200"],
  ["an id that is a number", () => Response.json({ id: 7 }, { status: 201 }), "The server answered HTTP 201"],
  ["an id on a failed answer", () => Response.json({ id: "abc" }, { status: 500 }), "The server answered HTTP 500"],
  ["JSON that is just null", () => Response.json(null, { status: 503 }), "The server answered HTTP 503"],
  ["an error in someone else's JSON", () => Response.json({ reason: { code: 5 } }, { status: 403 }), "The server answered HTTP 403"],
] as const) {
  test(`not opened, and not called a refusal: ${what}`, async () => {
    answer(response);
    await assert.rejects(openTest("http://test"), (e: Error) => {
      assert.equal(e.message, message);
      assert.ok(!(e instanceof RefusedError));
      return true;
    });
  });
}

for (const [what, retryAfter, wait] of [
  ["the shortest wait, 1 second, is kept", 1, 1],
  ["a missing wait becomes a minute", undefined, 60],
  ["a wait that isn't a number becomes a minute", "soon", 60],
] as const) {
  test(`refused: ${what}`, async () => {
    answer(() => Response.json({ reason: "busy", retryAfter }, { status: 503 }));
    await assert.rejects(openTest("http://test"), (e: RefusedError) => {
      assert.ok(e instanceof RefusedError);
      assert.equal(e.message, "The server refused the test: busy");
      assert.deepEqual(e.refusal, { reason: "busy", retryAfter: wait });
      return true;
    });
  });
}

test("closing a test is one DELETE to its URL", async () => {
  const asked = answer(() => new Response(null, { status: 204 }));
  await closeTest(TEST);
  assert.deepEqual(asked, [{ url: TEST, method: "DELETE" }]);
});

test("a lost connection while closing doesn't spoil the finished test", async () => {
  answer(() => Promise.reject(new TypeError("fetch failed")));
  assert.equal(await closeTest(TEST), undefined);
});

test("closing gives up quietly after 2 seconds, so the result isn't held back", async () => {
  stub("fetch", (_: string, init: RequestInit) => until(init.signal!));
  const end = await finish(closeTest(TEST));
  assert.deepEqual(end, { value: undefined, at: 2_000 });
});

// ---- Download.

test("download asks for 1 GiB, past every cache", async () => {
  const calls = serve({});
  await ok(measureDownload(quick, nothing));
  const [call] = of(calls, "download");
  assert.equal(call!.url, `${TEST}/download?bytes=1073741824`);
  assert.equal(call!.init.cache, "no-store");
});

test("download reports the live speed and the time since data began, every 100 ms", async () => {
  serve({});
  const { seen, onValue } = follow();
  await ok(measureDownload(quick, onValue));
  assert.deepEqual(seen, [[0, 0], [1, 100], [1, 200], [1, 300], [1, 400]]);
});

test("download adds up all its connections", async () => {
  serve({});
  assert.equal((await ok(measureDownload({ ...quick, streams: 3 }, nothing))).mbps, 3);
});

test("download leaves the warm-up out of the speed", async () => {
  // Pieces 0 and 1 arrive by the end of the warm-up, at 200 ms.
  serve({ download: sending((n) => (n < 2 ? 40 : 2) * MBIT) });
  assert.equal((await ok(measureDownload(quick, nothing))).mbps, 2);
});

test("download without a warm-up counts from the first data", async () => {
  serve({ download: sending((n) => (n < 2 ? 4 : 1) * MBIT) });
  const { mbps } = await ok(measureDownload({ ...quick, warmup: 0 }, nothing));
  assert.equal(mbps, 2); // 4 + 1 + 1 over 300 ms
});

test("a slow start doesn't eat into the download's measuring time", async () => {
  // The first data comes at 1050 ms, so time counts from the sample at 1000 ms.
  serve({ download: sending((n) => (n < 10 ? 0 : MBIT)) });
  const { seen, onValue } = follow();
  const { value, at } = await finish(measureDownload(quick, onValue));
  assert.equal(value!.mbps, 1);
  assert.deepEqual(seen.map(([, ms]) => ms), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 200, 300, 400]);
  assert.equal(at, 1400);
});

test("the standard download takes 2 s of warm-up and 8 s of measuring", async () => {
  serve({});
  const { seen, onValue } = follow();
  await ok(measureDownload({ ...quick, warmup: 2, duration: 8 }, onValue));
  assert.equal(seen.at(-1)![1], 10_000);
  assert.equal(seen.length, 101);
});

test("a download that runs out is asked for again on the same connection", async () => {
  const calls = serve({
    download: async () => {
      await new Promise<void>((r) => after(50, r));
      return new Response(new Uint8Array(MBIT / 2));
    },
  });
  const { mbps } = await ok(measureDownload(quick, nothing));
  assert.equal(mbps, 1);
  assert.deepEqual(of(calls, "download").slice(0, 4).map((c) => c.at), [0, 50, 100, 150]);
});

for (const [status, body] of [[429, "too many"], [204, null]] as const) {
  test(`download fails with the status when the answer is ${status}`, async () => {
    serve({ download: () => new Response(body, { status }) });
    assert.equal((await failure(measureDownload(quick, nothing))).message, `Download failed: HTTP ${status}`);
  });
}

test("one failed connection ends the download and stops the others", async () => {
  const calls = serve({
    download: async (signal, nth) => {
      if (nth !== 1) return sending(() => MBIT)(signal);
      await new Promise<void>((r) => after(120, r));
      return new Response("gone", { status: 404 });
    },
  });
  const { message, at } = await failure(measureDownload({ ...quick, streams: 3 }, nothing));
  assert.equal(message, "Download failed: HTTP 404");
  assert.equal(at, 120);
  assert.deepEqual(of(calls, "download").map((c) => c.init.signal!.aborted), [true, true, true]);
});

test("a download cut off again and again fails with the connection's own error", async () => {
  serve({
    download: () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(MBIT));
        after(150, () => c.error(new TypeError("network lost")));
      },
    })),
  });
  assert.equal((await failure(measureDownload({ ...quick, duration: 3 }, nothing))).message, "network lost");
});

test("a download with no data at all has stalled once 10 seconds have passed", async () => {
  serve({ download: sending(() => 0) });
  assert.deepEqual(await failure(measureDownload(quick, nothing)), { message: "Download stalled", at: 10_100 });
});

test("a download whose first data comes just over 10 seconds in still counts", async () => {
  serve({ download: sending((n) => (n < 100 ? 0 : MBIT)) }); // the first at 10,050 ms
  assert.equal((await ok(measureDownload(quick, nothing))).mbps, 1);
});

test("nothing goes on after a download: no values, no requests, all connections closed", async () => {
  const calls = serve({});
  const { seen, onValue } = follow();
  await ok(measureDownload({ ...quick, streams: 2 }, onValue));
  const before = [seen.length, calls.length];
  await pass(1000);
  assert.deepEqual([seen.length, calls.length], before);
  assert.deepEqual(of(calls, "download").map((c) => c.init.signal!.aborted), [true, true]);
});

test("download pings only once the warm-up is over", async () => {
  const calls = serve({});
  const { ping } = await ok(measureDownload({ ...quick, warmup: 1, duration: 1 }, nothing));
  // Data shows from 100 ms on, so the warm-up ends at 1100 ms.
  assert.ok(of(calls, "ping")[0]!.at >= 1100, `first ping at ${of(calls, "ping")[0]!.at} ms`);
  assert.equal(ping!.median, 20);
});

test("a download whose pings all fail keeps its speed and has no ping", async () => {
  serve({ ping: () => new Response("busy", { status: 503 }) });
  assert.deepEqual(await ok(measureDownload(quick, nothing)), { mbps: 1, ping: null, fell: false });
});

// ---- Upload.

test("upload looks at the count first, and only then sends", async () => {
  const calls = serve({});
  await ok(measureUpload({ ...quick, streams: 2 }, nothing));
  assert.deepEqual(calls.slice(0, 4).map((c) => c.kind), ["ping", "upload", "upload", "ping"]);
  assert.equal(of(calls, "upload")[0]!.at, 50); // 20 ms there and back, 30 ms for the timing entry
});

test("upload sends 4 MiB pieces that can't be compressed", async () => {
  const calls = serve({});
  await ok(measureUpload(quick, nothing));
  const { url, init } = of(calls, "upload")[0]!;
  assert.equal(url, `${TEST}/upload`);
  const body = init.body as Blob;
  assert.equal(body.size, 4_194_304);
  const part = new Uint8Array(await body.slice(0, 1 << 20).arrayBuffer());
  const packed = deflateSync(part, { level: 1 }).length;
  assert.ok(packed >= part.length, `1 MiB shrank to ${packed} bytes`);
});

test("upload reports the live speed and time by the server's count", async () => {
  serve({}); // pings are sent at 0, 50, 150, ... ms
  const { seen, onValue } = follow();
  await ok(measureUpload(quick, onValue));
  assert.deepEqual(seen, [[1, 50], [1, 150], [1, 250], [1, 350], [1, 450]]);
});

test("upload goes by the server's clock, not the browser's", async () => {
  // The server's clock starts elsewhere and runs twice as fast.
  serve({ ping: (t) => ({ t: 5000 + 2 * t, bytes: t * 250 }) });
  const { seen, onValue } = follow();
  assert.equal((await ok(measureUpload(quick, onValue))).mbps, 1);
  assert.deepEqual(seen.map(([, ms]) => ms), [100, 300, 500]);
});

test("upload leaves the warm-up out of the speed", async () => {
  // 1 MB in the first 150 ms, then 3 Mbps.
  serve({ ping: (t) => ({ t, bytes: t < 150 ? t * 1000 : 1_000_000 + (t - 150) * 375 }) });
  assert.equal((await ok(measureUpload(quick, nothing))).mbps, 3);
});

test("upload counts only the pings sent after the warm-up", async () => {
  // Warm at 150 ms, so the pings sent at 250, 350 and 450 ms count.
  serve({});
  const { ping } = await ok(measureUpload(quick, nothing));
  assert.deepEqual(ping, { median: 20, min: 20, max: 20, jitter: 0, spikes: 0, count: 3 });
});

test("a finished piece is followed by the next one", async () => {
  const calls = serve({
    upload: async () => {
      await new Promise<void>((r) => after(100, r));
      return new Response(null, { status: 204 });
    },
  });
  await ok(measureUpload(quick, nothing));
  assert.deepEqual(of(calls, "upload").slice(0, 4).map((c) => c.at), [50, 150, 250, 350]);
});

for (const [what, crowdedAt, expected] of [
  ["crowded only at first", (nth: number) => nth < 4, false],
  ["crowded by the last answer", (nth: number) => nth === 5, true],
] as const) {
  test(`the last answer decides: ${what} is ${expected}`, async () => {
    const calls = serve({ ping: (t, nth) => ({ ...steady(t), ...(crowdedAt(nth) && { crowded: true }) }) });
    assert.equal((await ok(measureUpload(quick, nothing))).crowded, expected);
    assert.equal(of(calls, "ping").length, 6);
  });
}

test("a proxy that won't take 4 MiB fails the upload with its status", async () => {
  const calls = serve({ upload: () => new Response("too large", { status: 413 }) });
  assert.equal((await failure(measureUpload(quick, nothing))).message, "Upload failed: HTTP 413");
  const sent = calls.length;
  await pass(1000);
  assert.equal(calls.length, sent, "requests after the failure");
});

test("a test that has expired fails before anything is uploaded", async () => {
  const calls = serve({ ping: () => new Response("unknown", { status: 404 }) });
  assert.equal((await failure(measureUpload(quick, nothing))).message, "Ping failed: HTTP 404");
  assert.equal(of(calls, "upload").length, 0);
});

test("an upload that stops arriving halfway has stalled after 10 seconds", async () => {
  serve({ ping: (t) => ({ t, bytes: Math.min(t, 1050) * 125 }) });
  // The last growth is seen at 1100 ms. The answer at 11,100 ms is exactly 10 s later.
  const { message, at } = await failure(measureUpload({ ...quick, duration: 30 }, nothing));
  assert.deepEqual({ message, at }, { message: "Upload stalled", at: 11_200 });
});

test("an upload that pauses for just under 10 seconds carries on, and the wait starts over", async () => {
  const moves = [50, 9950];
  serve({ ping: (t) => ({ t, bytes: 1000 * moves.filter((m) => t >= m).length }) });
  const { seen, onValue } = follow();
  await ok(measureUpload({ ...quick, duration: 10.5 }, onValue));
  assert.ok(seen.at(-1)![1] >= 10_600, `ended at ${seen.at(-1)![1]} ms`);
});

// ---- Over WebSockets, when plain requests would share a connection.

class Socket {
  static OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  closed = false;
  binaryType = "";
  url: string;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: ArrayBuffer }) => void;
  constructor(url: string) {
    this.url = url;
    Socket.all.push(this);
    after(10, () => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: Uint8Array) { this.bufferedAmount += data.byteLength; }
  close() { this.closed = true; this.readyState = 3; }
}

test("over WebSockets, a download counts their data and closes them at the end", async () => {
  Socket.all = [];
  stub("WebSocket", Socket);
  const calls = serve({});
  const id = add(() => Socket.all.forEach((s) => s.onmessage?.({ data: new ArrayBuffer(MBIT) })), 50, 100);
  const { mbps } = await ok(measureDownload({ ...quick, streams: 2, sockets: true }, nothing));
  timers.delete(id);
  assert.equal(mbps, 2);
  assert.deepEqual(Socket.all.map((s) => [s.url, s.closed]), Array(2).fill(["ws://test/api/test/1/socket/download", true]));
  assert.equal(of(calls, "download").length, 0);
});

test("over WebSockets, an upload sends nothing by plain request", async () => {
  Socket.all = [];
  stub("WebSocket", Socket);
  const calls = serve({});
  assert.equal((await ok(measureUpload({ ...quick, streams: 2, sockets: true }, nothing))).mbps, 1);
  assert.deepEqual(Socket.all.map((s) => [s.url, s.closed]), Array(2).fill(["ws://test/api/test/1/socket/upload", true]));
  assert.equal(of(calls, "upload").length, 0);
});
