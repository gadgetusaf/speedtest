// Hostile and broken input for the WebSocket transfers, the worker and the way in.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, mock, test } from "node:test";
import { RefusedError, runSpeedTest } from "../../engine/index.ts";
import { sharesConnection, socketDownload, socketsWork, socketUpload } from "../../engine/sockets.ts";
import type { Options, Result, WorkerMessage } from "../../engine/types.ts";

const KB = 1024;
const MB = 1024 * KB;
const g = globalThis as any;

/** Lets everything that needs no timer happen. */
const turn = () => new Promise<void>((r) => setImmediate(r));
let clock = 0;
/** Moves the fake clock on in small steps, letting promises run in between. */
async function pass(ms: number, step = 5) {
  for (let done = 0; done < ms; done += step) {
    clock += step;
    mock.timers.tick(step);
    await turn();
  }
}

function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

/** Like a browser's: close events come later, and binary data is a Blob unless asked otherwise. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  static made: (ws: FakeSocket) => void = () => {};
  url: string;
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  closes = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: object) => void) | null = null;
  onerror: ((e: object) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
    FakeSocket.made(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** The other side, or something in between, ends it. */
  drop(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onerror?.({});
    this.onclose?.({ code, wasClean: code === 1000 });
  }
  close() {
    this.closes++;
    if (this.readyState >= 2) return;
    this.readyState = 2;
    queueMicrotask(() => this.drop(1005));
  }
  send(data: Uint8Array) {
    if (this.readyState === 0) throw new DOMException("Still in CONNECTING state", "InvalidStateError");
    this.sent.push(data);
    this.bufferedAmount += data.byteLength;
  }
  frame(bytes: number) {
    if (this.readyState !== 1) return;
    this.onmessage?.({ data: this.binaryType === "arraybuffer" ? new ArrayBuffer(bytes) : new Blob([new Uint8Array(bytes)]) });
  }
  get bytes() {
    return this.sent.reduce((n, c) => n + c.byteLength, 0);
  }
}

class FakeWorker {
  static all: FakeWorker[] = [];
  posted: any[] = [];
  ended = 0;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message?: string }) => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: unknown) {
    this.posted.push(structuredClone(m)); // as browsers do; throws on functions
  }
  terminate() {
    this.ended++;
  }
}

const STUBBED = ["WebSocket", "Worker", "self", "location", "fetch"];
const before = STUBBED.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
const put = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });

beforeEach(() => {
  clock = 0;
  FakeSocket.all = [];
  FakeSocket.made = () => {};
  FakeWorker.all = [];
  put("WebSocket", FakeSocket);
  put("Worker", FakeWorker);
  put("location", { origin: "http://page.test", href: "http://page.test/" });
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  delete (performance as any).now;
  for (const [k, d] of before) d ? Object.defineProperty(globalThis, k, d) : delete g[k];
});

/** Notes how a promise ends without waiting for it. */
function watch<T>(p: Promise<T>) {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: any } = { state: "pending" };
  p.then((value) => Object.assign(seen, { state: "resolved", value }), (value) => Object.assign(seen, { state: "rejected", value }));
  return seen;
}

const T = "http://test/api/test/1";

// ---- opening sockets

test("only the scheme changes, whatever odd address the test has", async () => {
  const r = seeded(1);
  const hosts = ["http.example", "https", "[::1]:8080", "xn--bcher-kva.example", "10.0.0.1:65535", "http-http.test"];
  const ids = ["http", "https://x", "a%2Fb", "%00", "é中", "http://http://"];
  for (let i = 0; i < 300; i++) {
    const secure = r.next() < 0.5;
    const rest = `://${r.pick(hosts)}/${r.pick(["", "http/", "speed/"])}api/test/${r.pick(ids)}`;
    const from = (secure ? "https" : "http") + rest;
    const to = (secure ? "wss" : "ws") + rest;
    FakeSocket.all = [];
    const stop = new AbortController();
    watch(socketDownload(from, stop.signal, () => {}));
    watch(socketUpload(from, stop.signal));
    watch(socketsWork(from));
    assert.deepEqual(FakeSocket.all.map((s) => s.url), [`${to}/socket/download`, `${to}/socket/upload`, `${to}/socket/upload`], from);
    stop.abort();
  }
});

test("a transfer that was stopped before it began opens no connection", async () => {
  const why = new Error("too late");
  const signal = AbortSignal.abort(why);
  const both = [watch(socketDownload(T, signal, () => {})), watch(socketUpload(T, signal))];
  await turn();
  assert.deepEqual(both, Array(2).fill({ state: "rejected", value: why }));
  assert.equal(FakeSocket.all.length, 0);
});

test("an address the browser refuses fails the transfer with the browser's reason", async () => {
  const why = new DOMException("The URL is invalid", "SyntaxError");
  FakeSocket.made = () => { throw why; };
  const { signal } = new AbortController();
  await assert.rejects(socketDownload("http://a b", signal, () => {}), (e) => e === why);
  await assert.rejects(socketUpload("http://a b", signal), (e) => e === why);
});

test("stopping a transfer gives back the very reason, even an empty one", async () => {
  for (const reason of [null, 0, "", false]) {
    const stop = new AbortController();
    const both = [watch(socketDownload(T, stop.signal, () => {})), watch(socketUpload(T, stop.signal))];
    stop.abort(reason);
    await turn();
    assert.deepEqual(both, Array(2).fill({ state: "rejected", value: reason }), JSON.stringify(reason));
  }
});

test("one stop closes every connection, open or still opening", async () => {
  const stop = new AbortController();
  const seen = [
    ...Array.from({ length: 5 }, () => watch(socketDownload(T, stop.signal, () => {}))),
    ...Array.from({ length: 5 }, () => watch(socketUpload(T, stop.signal))),
  ];
  FakeSocket.all.forEach((ws, i) => i % 2 && ws.open());
  stop.abort("stop");
  await turn();
  assert.deepEqual(FakeSocket.all.map((ws) => ws.readyState), Array(10).fill(FakeSocket.CLOSED));
  assert.deepEqual(seen, Array(10).fill({ state: "rejected", value: "stop" }));
});

test("a connection the server ends is a failure, however politely it was closed", async () => {
  for (const code of [1000, 1001, 1006, 1009, 1011]) {
    for (const opened of [true, false]) {
      FakeSocket.all = [];
      const { signal } = new AbortController();
      const both = [watch(socketDownload(T, signal, () => {})), watch(socketUpload(T, signal))];
      for (const ws of FakeSocket.all) {
        if (opened) ws.open();
        ws.drop(code);
      }
      await turn();
      assert.deepEqual(both.map((s) => s.value?.message), Array(2).fill("The connection closed early"), `code ${code}, opened ${opened}`);
    }
  }
});

// ---- download

test("random frames, empty ones included, add up to exactly what was sent", async () => {
  const r = seeded(2);
  for (let round = 0; round < 50; round++) {
    FakeSocket.all = [];
    const stop = new AbortController();
    const got: number[] = [];
    watch(socketDownload(T, stop.signal, (n) => got.push(n)));
    const ws = FakeSocket.all[0]!;
    ws.open();
    const sizes = Array.from({ length: r.int(20) }, () => r.pick([0, 1, 125, 126, 65535, 65536, r.int(9999)]));
    for (const n of sizes) ws.frame(n);
    assert.deepEqual(got, sizes, `round ${round}`);
    stop.abort();
  }
});

test("a frame past 4 GB is counted in full", () => {
  const stop = new AbortController();
  const got: number[] = [];
  watch(socketDownload(T, stop.signal, (n) => got.push(n)));
  FakeSocket.all[0]!.open();
  FakeSocket.all[0]!.onmessage!({ data: { byteLength: 2 ** 32 + 7 } });
  assert.deepEqual(got, [4294967303]);
  stop.abort();
});

test("a text message can't turn the byte count into NaN", () => {
  const stop = new AbortController();
  let bytes = 0;
  watch(socketDownload(T, stop.signal, (n) => (bytes += n)));
  const ws = FakeSocket.all[0]!;
  ws.open();
  ws.frame(1000);
  ws.onmessage!({ data: "<h1>Blocked by your network</h1>" });
  ws.frame(1000);
  stop.abort();
  assert.ok(Number.isFinite(bytes) && bytes >= 2000, `counted ${bytes}`);
});

// ---- upload

function startUpload() {
  const stop = new AbortController();
  const seen = watch(socketUpload(T, stop.signal));
  return { stop, seen, ws: FakeSocket.all.at(-1)! };
}

test("nothing is sent while the connection is still opening", async () => {
  const { ws, stop, seen } = startUpload();
  await pass(100);
  assert.equal(ws.sent.length, 0);
  assert.equal(seen.state, "pending");
  ws.open();
  assert.ok(ws.sent.length > 0, "and then it starts at once");
  stop.abort();
});

test("a connection that opens just after the stop sends nothing", async () => {
  const { ws, stop } = startUpload();
  stop.abort();
  ws.open(); // the event was already on its way
  await pass(50);
  assert.equal(ws.sent.length, 0);
});

test("what is sent can't be compressed, and fits any frame limit", () => {
  const { ws, stop } = startUpload();
  ws.open();
  for (const c of ws.sent) assert.ok(c.byteLength > 0 && c.byteLength <= 16 * MB, `${c.byteLength}`);
  const counts = new Array(256).fill(0);
  for (const b of ws.sent[0]!) counts[b]++;
  // Bits per byte: 8 is pure noise.
  const n = ws.sent[0]!.byteLength;
  const bits = -counts.reduce((sum, c) => sum + (c ? (c / n) * Math.log2(c / n) : 0), 0);
  assert.ok(bits > 7.9, `${bits} bits per byte`);
  // The end is as random as the start.
  assert.ok(new Set(ws.sent[0]!.subarray(-1024)).size > 200);
  stop.abort();
});

test("an endlessly fast link is given 8 MB at a time, never more", async () => {
  const { ws, stop } = startUpload();
  ws.open();
  const queued: number[] = [];
  for (let i = 0; i < 30; i++) {
    queued.push(ws.bufferedAmount);
    ws.bufferedAmount = 0;
    await pass(5);
  }
  assert.equal(Math.max(...queued), 8 * MB);
  assert.equal(queued.at(-1), 8 * MB);
  stop.abort();
});

test("a link that never runs dry doesn't get a longer queue", async () => {
  const { ws, stop } = startUpload();
  ws.open();
  const first = ws.bufferedAmount;
  for (let i = 0; i < 200; i++) {
    ws.bufferedAmount -= Math.min(10 * KB, ws.bufferedAmount - 1);
    await pass(5);
    assert.ok(ws.bufferedAmount < first + 64 * KB, `${ws.bufferedAmount} after ${i} rounds, from ${first}`);
  }
  assert.ok(ws.bytes > first, "it did keep sending");
  stop.abort();
});

test("a stuck link isn't sent any more, however long it stays stuck", async () => {
  const { ws, stop, seen } = startUpload();
  ws.open();
  for (const stuck of [ws.bufferedAmount, 2 ** 31, 2 ** 40, Infinity]) {
    ws.bufferedAmount = stuck;
    const sent = ws.sent.length;
    await pass(500);
    assert.equal(ws.sent.length, sent, `with ${stuck} bytes waiting`);
  }
  assert.equal(seen.state, "pending");
  stop.abort();
});

test("nothing is sent into a connection that is closing", async () => {
  for (const state of [FakeSocket.CLOSING, FakeSocket.CLOSED]) {
    const { ws, stop } = startUpload();
    ws.open();
    const sent = ws.sent.length;
    ws.readyState = state;
    ws.bufferedAmount = 0;
    await pass(50);
    assert.equal(ws.sent.length, sent, `ready state ${state}`);
    stop.abort();
  }
});

test("a stopped upload sends nothing more, even if its close never comes", async () => {
  const { ws, stop } = startUpload();
  ws.close = () => {}; // stays open
  ws.open();
  const sent = ws.sent.length;
  stop.abort();
  ws.bufferedAmount = 0;
  await pass(50);
  assert.equal(ws.sent.length, sent);
});

test("whatever a link's speed, the queue is refilled every round, to 8 MB at most", async () => {
  const r = seeded(3);
  for (let link = 0; link < 20; link++) {
    const { ws, stop } = startUpload();
    ws.open();
    const top = r.pick([1 * KB, 100 * KB, 3 * MB, 20 * MB]);
    let drained = 0;
    for (let i = 0; i < 40; i++) {
      const out = Math.min(ws.bufferedAmount, r.int(top));
      ws.bufferedAmount -= out;
      drained += out;
      await pass(5);
      // The last chunk may stick out over the top.
      const at = `link ${link} (up to ${top} a round), round ${i}`;
      assert.ok(ws.bufferedAmount >= 256 * KB && ws.bufferedAmount < 8 * MB + 64 * KB, `${ws.bufferedAmount} waiting: ${at}`);
      assert.equal(ws.bytes, drained + ws.bufferedAmount, at);
    }
    stop.abort();
    await turn();
  }
});

// ---- does the connection get shared, and do sockets work

/** Answers pings, and has the browser report this protocol for them. */
function protocol(nextHopProtocol: unknown) {
  put("fetch", async () => Response.json({ t: 0, bytes: 0 }));
  mock.method(performance, "getEntriesByName", () => (nextHopProtocol === null ? [] : [{ requestStart: 1, responseStart: 2, nextHopProtocol }]) as any);
}
async function shares() {
  const seen = watch(sharesConnection(T));
  await pass(60);
  return seen;
}

test("HTTP/2 and 3 share a connection, drafts and unencrypted ones included", async () => {
  for (const p of ["h2", "h2c", "h3", "h3-29", "h3-Q050"]) {
    protocol(p);
    assert.deepEqual(await shares(), { state: "resolved", value: true }, p);
  }
});

test("an old, hidden or misleading protocol name doesn't count as shared", async () => {
  for (const p of ["http/1.1", "http/1.0", "h1", "xh2", "\nh2", "http/1.1, h2"]) {
    protocol(p);
    assert.deepEqual(await shares(), { state: "resolved", value: false }, String(p));
  }
  for (const p of ["", undefined, null, "unknown"]) {
    protocol(p);
    assert.deepEqual(await shares(), { state: "resolved", value: null }, String(p));
  }
});

test("a proxy's error page stops the check instead of passing for an answer", async () => {
  protocol("h2");
  put("fetch", async () => new Response("<h1>h2</h1>", { status: 503 }));
  const seen = await shares();
  assert.equal(seen.state, "rejected");
  assert.equal(seen.value.message, "Ping failed: HTTP 503");
});

test("sockets work if one opens, even if it is cut off at once", async () => {
  const seen = watch(socketsWork(T));
  const ws = FakeSocket.all[0]!;
  ws.open();
  ws.drop();
  await turn();
  assert.deepEqual(seen, { state: "resolved", value: true });
});

test("the trial connection is closed once, right after it opens", async () => {
  watch(socketsWork(T));
  const ws = FakeSocket.all[0]!;
  ws.open();
  assert.equal(ws.closes, 1);
  await pass(6000, 500);
  assert.equal(ws.closes, 1, "the time limit was called off");
});

test("a proxy that refuses sockets is noticed at once", async () => {
  const seen = watch(socketsWork(T));
  FakeSocket.all[0]!.drop();
  await turn();
  assert.deepEqual(seen, { state: "resolved", value: false });
  await pass(6000, 500);
  assert.equal(FakeSocket.all[0]!.closes, 0, "nothing left to close");
});

test("a proxy that swallows the request is given up on after 5 seconds", async () => {
  const seen = watch(socketsWork(T));
  mock.timers.tick(4999);
  await turn();
  assert.equal(seen.state, "pending");
  mock.timers.tick(1);
  await turn();
  assert.deepEqual(seen, { state: "resolved", value: false });
  assert.equal(FakeSocket.all[0]!.readyState, FakeSocket.CLOSED);
});

test("a browser that forbids sockets outright means they don't work", async () => {
  FakeSocket.made = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
  const seen = watch(socketsWork(T));
  await turn();
  assert.deepEqual(seen, { state: "resolved", value: false });
});

// ---- runSpeedTest: the page's side

const RESULT: Result = {
  ping: { median: 1, min: 1, max: 1, jitter: 0, spikes: 0, count: 1 },
  download: 1, upload: 1, downloadPing: null, uploadPing: null,
};
const last = () => FakeWorker.all.at(-1)!;
const say = (m: unknown) => last().onmessage!({ data: m });

test("zeros and an empty server are passed on, not swapped for the defaults", async () => {
  const odd = { server: "", duration: 0, warmup: 0, streams: 0, pings: 0 };
  watch(runSpeedTest(odd));
  assert.deepEqual(last().posted, [odd]);
});

test("the worker is sent only what can be copied to it, once", () => {
  const seen = watch(runSpeedTest({ onProgress: () => {}, signal: new AbortController().signal, pings: 3 }));
  assert.equal(seen.state, "pending");
  assert.deepEqual(last().posted, [{ server: "http://page.test", duration: 8, warmup: 2, streams: 5, pings: 3 }]);
});

test("a browser that forbids workers gives its reason and leaves nothing behind", async () => {
  const why = new DOMException("Blocked by policy", "SecurityError");
  put("Worker", class { constructor() { throw why; } });
  const { signal } = new AbortController();
  await assert.rejects(runSpeedTest({ signal }), (e) => e === why);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("a worker that breaks without saying why still gets a readable message", async () => {
  for (const [event, message] of [
    [{}, "The test worker failed to load"],
    [{ message: "" }, "The test worker failed to load"],
    [{ message: "Uncaught TypeError: <b>" }, "Uncaught TypeError: <b>"],
  ] as const) {
    const seen = watch(runSpeedTest());
    last().onerror!(event);
    await turn();
    assert.equal(seen.value?.message, message, JSON.stringify(event));
    assert.equal(last().ended, 1, JSON.stringify(event));
  }
});

test("a failure's message arrives letter for letter", async () => {
  for (const message of ["<img src=x onerror=alert(1)>", "\u202Eevil\u0000", "👩‍👩‍👧 \uD800", "", "x".repeat(1e6)]) {
    const seen = watch(runSpeedTest());
    say({ type: "error", message });
    await turn();
    assert.ok(seen.value instanceof Error && !(seen.value instanceof RefusedError), JSON.stringify(message.slice(0, 40)));
    assert.ok(seen.value.message === message, JSON.stringify(message.slice(0, 40)));
  }
});

test("a refusal with nothing useful in it is still a refusal", async () => {
  for (const refusal of [{ reason: "", retryAfter: 0 }, { reason: "constructor", retryAfter: -5 }, { reason: "busy", retryAfter: Infinity }]) {
    const seen = watch(runSpeedTest());
    say({ type: "error", message: "not this", refusal });
    await turn();
    assert.ok(seen.value instanceof RefusedError, refusal.reason);
    assert.deepEqual(seen.value.refusal, refusal);
    assert.equal(seen.value.message, `The server refused the test: ${refusal.reason}`);
  }
});

test("a page that fails to draw progress still gets its result", async () => {
  const seen = watch(runSpeedTest({ onProgress: () => { throw new Error("drawing failed"); } }));
  assert.throws(() => say({ type: "progress", progress: { phase: "ping", value: 1, t: 0 } }), /drawing failed/);
  say({ type: "done", result: RESULT });
  await turn();
  assert.deepEqual(seen, { state: "resolved", value: RESULT });
});

test("stopping with an odd reason ends the worker and gives that reason", async () => {
  for (const reason of [null, 0, "", { a: 1 }]) {
    const stop = new AbortController();
    const seen = watch(runSpeedTest({ signal: stop.signal }));
    stop.abort(reason);
    await turn();
    assert.equal(seen.state, "rejected", String(reason));
    assert.equal(seen.value, reason);
    assert.equal(last().ended, 1, String(reason));
  }
});

test("a test stopped before it began starts no worker", async () => {
  await assert.rejects(runSpeedTest({ signal: AbortSignal.abort("never") }), (e) => e === "never");
  assert.equal(FakeWorker.all.length, 0);
});

test("any run of messages: progress in order, then one ending that cleans up", async () => {
  const r = seeded(4);
  for (let i = 0; i < 200; i++) {
    const stop = new AbortController();
    const got: unknown[] = [];
    const seen = watch(runSpeedTest({ signal: stop.signal, onProgress: (p) => got.push(p) }));
    const sent = Array.from({ length: r.int(8) }, () => ({
      phase: r.pick(["ping", "download", "upload"]),
      value: r.pick([0, -1, NaN, Infinity, 1e308, r.next()]),
      t: r.pick([0, -1, 2 ** 53]),
    }));
    for (const progress of sent) say({ type: "progress", progress });
    await Promise.resolve();
    assert.equal(seen.state, "pending", `run ${i} ended early`);
    const end = r.pick(["done", "error", "break", "stop"]);
    if (end === "done") say({ type: "done", result: RESULT });
    if (end === "error") say({ type: "error", message: "no" });
    if (end === "break") last().onerror!({ message: "no" });
    if (end === "stop") stop.abort();
    await turn();
    assert.deepEqual(got, sent, `run ${i}`);
    assert.equal(seen.state, end === "done" ? "resolved" : "rejected", `run ${i}: ${end}`);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0, `run ${i}: ${end}`);
    stop.abort();
    assert.equal(last().ended, 1, `run ${i}: ${end}`);
  }
});

// ---- the worker, against servers and networks that misbehave

interface Net {
  /** Answers POST /api/test. */
  open?: () => Response;
  protocol?: string;
  /** What each socket does once made. Default: it is refused. */
  socket?: (ws: FakeSocket) => void;
  /** Answers the nth ping instead of the usual server. */
  ping?: (n: number) => Response | undefined;
  close?: () => Response;
  /** Answers each upload, which otherwise takes all that it gets. */
  upload?: () => Response;
}

put("self", {});
await import("../../engine/worker.ts");
const handler = g.self.onmessage as (e: { data: unknown }) => Promise<void>;
delete g.self;
const OPTIONS: Options = { server: "http://test", duration: 0.3, warmup: 0.1, streams: 2, pings: 2 };

/** Runs a whole test on the fake clock and returns what the worker did. */
async function runWorker(net: Net = {}, options: object = OPTIONS) {
  const posts: WorkerMessage[] = [];
  const calls: string[] = [];
  let pings = 0;
  let uploading = false;
  put("self", { postMessage: (m: WorkerMessage) => posts.push(structuredClone(m)) });
  (performance as any).now = () => clock;
  mock.method(performance, "getEntriesByName", () => [{ requestStart: 1, responseStart: 5, nextHopProtocol: net.protocol ?? "http/1.1" }] as any);
  FakeSocket.made = net.socket ?? ((ws) => queueMicrotask(() => ws.drop()));
  put("fetch", async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url);
    calls.push(`${init.method ?? "GET"} ${pathname}`);
    if (init.method === "DELETE") return net.close?.() ?? new Response(null, { status: 204 });
    if (pathname === "/api/test") return net.open?.() ?? Response.json({ id: "1" }, { status: 201 });
    if (pathname.endsWith("/download")) {
      let timer: ReturnType<typeof setInterval>;
      return new Response(new ReadableStream({
        start(c) {
          timer = setInterval(() => c.enqueue(new Uint8Array(1000)), 10);
          init.signal!.addEventListener("abort", () => (clearInterval(timer), c.error(init.signal!.reason)));
        },
      }));
    }
    if (init.method === "POST") {
      uploading = true;
      if (net.upload) return net.upload();
      return new Promise((_, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)));
    }
    const sockets = FakeSocket.all.some((ws) => ws.bytes > 0);
    return net.ping?.(++pings) ?? Response.json({ t: clock, bytes: uploading || sockets ? clock * 125 : 0 });
  });
  const seen = watch(handler({ data: options }));
  for (let i = 0; i < 1500 && seen.state === "pending"; i++) await pass(10, 10);
  assert.equal(seen.state, "resolved", `the worker never finished: ${calls.slice(-3)}`);
  return { calls, end: posts.at(-1) as any, progress: posts.slice(0, -1) as any[] };
}

/** A socket server that works: downloads flow, uploads are swallowed. */
const working = (ws: FakeSocket) => void setTimeout(() => {
  if (ws.readyState !== 0) return;
  ws.open();
  if (!ws.url.endsWith("/download")) return;
  const timer = setInterval(() => (ws.readyState === 1 ? ws.frame(1000) : clearInterval(timer)), 10);
}, 1);

test("with sockets blocked on HTTP/2, plain requests are used and the result says so", async () => {
  const { calls, end } = await runWorker({ protocol: "h2" });
  assert.equal(end.type, "done", end.message);
  assert.equal(end.result.shared, true);
  assert.deepEqual(FakeSocket.all.map((ws) => ws.url), ["ws://test/api/test/1/socket/upload"], "one trial, no more");
  assert.equal(calls.filter((c) => c === "GET /api/test/1/download").length, 2);
  assert.equal(calls.filter((c) => c === "POST /api/test/1/upload").length, 2);
});

test("with sockets working on HTTP/2, nothing is shared and every socket gets closed", async () => {
  const { calls, end } = await runWorker({ protocol: "h2", socket: working });
  assert.equal(end.type, "done", end.message);
  assert.equal(end.result.shared, false);
  assert.deepEqual(calls.filter((c) => /load$/.test(c)), []);
  assert.equal(FakeSocket.all.length, 1 + 2 + 2);
  assert.deepEqual(FakeSocket.all.filter((ws) => ws.readyState !== FakeSocket.CLOSED).map((ws) => ws.url), []);
});

test("options can't choose the test's address, or force sockets on over HTTP/1.1", async () => {
  const { calls, end } = await runWorker({}, { ...OPTIONS, test: "http://evil.test/x", sockets: true });
  assert.equal(end.type, "done", end.message);
  assert.equal(end.result.shared, false);
  assert.deepEqual(calls.filter((c) => !c.includes("/api/test")), []);
  assert.equal(FakeSocket.all.length, 0);
});

test("a refusal crosses over whole, markup and all", async () => {
  const reason = "<script>alert('é')</script>";
  const { end, calls, progress } = await runWorker({ open: () => Response.json({ reason, retryAfter: 90, extra: "x" }, { status: 429 }) });
  assert.deepEqual(end, { type: "error", message: `The server refused the test: ${reason}`, refusal: { reason, retryAfter: 90 } });
  assert.deepEqual(progress, []);
  assert.deepEqual(calls, ["POST /api/test"]);
});

test("a server answering nonsense is an error, not a refusal", async () => {
  for (const [body, status] of [["<h1>Bad gateway</h1>", 502], ["", 200], ["null", 200], ['{"id":7}', 201], ['{"id":"1"', 201], ['{"reason":{}}', 429]] as const) {
    const { end } = await runWorker({ open: () => new Response(body, { status }) });
    assert.deepEqual(end, { type: "error", message: `The server answered HTTP ${status}`, refusal: undefined, ...(status >= 400 && { failure: "site" }) }, body);
  }
});

test("something thrown that isn't an Error still reaches the page as words", async () => {
  for (const [thrown, message] of [["offline", "offline"], [null, "null"], [undefined, "undefined"], [0, "0"]] as const) {
    const { end } = await runWorker({ open: () => { throw thrown; } });
    assert.deepEqual(end, { type: "error", message, refusal: undefined }, message);
  }
});

test("a ping failing halfway ends the test there, with the reason", async () => {
  // 1 checks the protocol, 2 opens the connection, 3 is the first that counts.
  const { calls, end, progress } = await runWorker({ ping: (n) => (n === 4 ? new Response("gone", { status: 404 }) : undefined) });
  assert.deepEqual(end, { type: "error", message: "Ping failed: HTTP 404", refusal: undefined, failure: "site" });
  assert.deepEqual(progress, [{ type: "progress", progress: { phase: "ping", value: 4, t: 0 } }]);
  assert.deepEqual(calls.filter((c) => /load$/.test(c)), []);
});

test("when only the upload fails, the page still gets the ping and the download", async () => {
  const { end } = await runWorker({ upload: () => new Response("too large", { status: 413 }) });
  assert.equal(end.type, "error");
  assert.match(end.message, /HTTP 413/);
  assert.deepEqual(Object.keys(end.partial).sort(), ["download", "downloadPing", "ping", "shared"]);
  assert.ok(end.partial.download > 0 && end.partial.ping.count > 0, JSON.stringify(end.partial));
});

test("a socket cut off in the middle of a download is opened again, and the test goes on", async () => {
  let downloads = 0;
  const { end, progress } = await runWorker({
    protocol: "h2",
    socket: (ws) => {
      working(ws);
      if (ws.url.endsWith("/download") && ++downloads === 2) setTimeout(() => ws.drop(), 20);
    },
  });
  assert.equal(end.type, "done", end.message);
  assert.ok(progress.some((p) => p.progress.phase === "upload"), "the upload follows");
  assert.equal(downloads, 3);
  assert.ok(FakeSocket.all.every((ws) => ws.readyState === 3), "one was left open");
});

test("a server that can't be told goodbye doesn't cost the result", async () => {
  const { calls, end } = await runWorker({ close: () => { throw new TypeError("Failed to fetch"); } });
  assert.equal(end.type, "done", end.message);
  assert.equal(calls.at(-1), "DELETE /api/test/1");
  assert.ok(Math.abs(end.result.upload - 1) < 1e-9, `${end.result.upload}`);
});
