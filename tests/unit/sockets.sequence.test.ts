// Order, time and failure: sockets, the worker and its caller when things
// happen twice, late, at once or halfway. All time here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { RefusedError, runSpeedTest } from "../../engine/index.ts";
import { sharesConnection, socketDownload, socketsWork, socketUpload } from "../../engine/sockets.ts";
import type { Options, Progress, Result, WorkerMessage } from "../../engine/types.ts";

const KB = 1024;
const MB = 1024 * KB;
const TEST = "https://speed.example/api/test/abc";

// ---- Stubs, put in place before each case and taken away after it ----

const saved = new Map<string, PropertyDescriptor | undefined>();
function stub(name: string, value: unknown) {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
function unstub() {
  for (const [name, was] of saved) {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  saved.clear();
}

const realImmediate = setImmediate;
/** Lets everything that is ready to run do so, without any time passing. */
const flush = async () => { for (let i = 0; i < 2; i++) await new Promise<void>((r) => realImmediate(r)); };

interface Timer { at: number; run: () => void; every?: number; deadline?: boolean }
class Clock {
  now = 1000;
  timers = new Map<number, Timer>();
  next = 1;
  add(ms: number, run: () => void, extra: Partial<Timer> = {}) {
    this.timers.set(this.next, { at: this.now + (ms || 0), run, ...extra });
    return this.next++;
  }
  /** Timers still set, leaving out AbortSignal.timeout, which nobody can clear. */
  get pending() { return [...this.timers.values()].filter((t) => !t.deadline).length; }
  async advance(ms: number) {
    const end = this.now + ms;
    await flush();
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      const [id, timer] = due;
      this.now = Math.max(this.now, timer.at);
      if (timer.every) timer.at += timer.every;
      else this.timers.delete(id);
      timer.run();
      await flush();
    }
    this.now = end;
  }
}

/** Like the browser's: events come later, and none but "close" after close(). */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  static created: (ws: FakeSocket) => void = () => {};
  url: string;
  binaryType = "blob";
  readyState = 0;
  bufferedAmount = 0;
  sends = 0;
  closeCalls = 0;
  /** The other side never answers our goodbye. */
  silent = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
    FakeSocket.created(this);
  }
  send(data: Uint8Array) {
    if (this.readyState === 0) throw new Error("sent before the socket opened");
    this.sends++;
    this.bufferedAmount += data.byteLength;
  }
  close() {
    this.closeCalls++;
    if (this.readyState >= 2) return;
    this.readyState = 2;
    if (!this.silent) realImmediate(() => this.drop());
  }
  open() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }
  receive(bytes: number) { if (this.readyState === 1) this.onmessage?.({ data: new ArrayBuffer(bytes) }); }
  /** The connection is gone, whoever ended it. */
  drop() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
}

let clock: Clock;
const sockets = FakeSocket.all;

beforeEach(() => {
  clock = new Clock();
  sockets.length = 0;
  FakeSocket.created = () => {};
  stub("WebSocket", FakeSocket);
  stub("setTimeout", (run: () => void, ms: number) => clock.add(ms, run));
  stub("setInterval", (run: () => void, ms: number) => clock.add(ms, run, { every: ms }));
  stub("clearTimeout", (id: number) => clock.timers.delete(id));
  stub("clearInterval", (id: number) => clock.timers.delete(id));
  stub("location", { origin: "https://speed.example", href: "https://speed.example/" });
});
afterEach(unstub);

/** Follows a promise without waiting for it. */
function follow<T>(p: Promise<T>) {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: T; error?: unknown } = { state: "pending" };
  p.then((value) => Object.assign(seen, { state: "resolved", value }), (error) => Object.assign(seen, { state: "rejected", error }));
  return seen;
}
const closedEarly = (seen: { state: string; error?: unknown }, who = "transfer") => {
  assert.equal(seen.state, "rejected", who);
  assert.equal((seen.error as Error).message, "The connection closed early", who);
};

// ---- One transfer over a socket ----

const transfers = {
  download: (signal: AbortSignal) => socketDownload(TEST, signal, () => {}),
  upload: (signal: AbortSignal) => socketUpload(TEST, signal),
};

describe("socket transfers", () => {
  for (const [name, start] of Object.entries(transfers)) {
    test(`${name}: stopped before it starts, it opens no socket and gives the stop's reason`, async () => {
      const reason = new Error("stopped by visitor");
      const seen = follow(start(AbortSignal.abort(reason)));
      await flush();
      assert.equal(seen.error, reason);
      assert.equal(sockets.length, 0);
    });

    test(`${name}: stopped while still connecting, it closes the socket and gives the stop's reason`, async () => {
      const stop = new AbortController();
      const reason = new Error("stopped while connecting");
      const seen = follow(start(stop.signal));
      stop.abort(reason);
      await flush();
      assert.equal(seen.error, reason);
      assert.equal(sockets[0]!.readyState, 3);
      assert.equal(sockets[0]!.sends, 0);
    });
  }

  test("upload: a stop settles at once even if the server never answers the goodbye", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    const seen = follow(socketUpload(TEST, stop.signal));
    sockets[0]!.silent = true;
    sockets[0]!.open();
    stop.abort(reason);
    await flush();
    assert.equal(sockets[0]!.readyState, 2, "still closing");
    assert.equal(seen.error, reason);
  });

  test("upload: a socket refused before it opened counts as closed early", async () => {
    const seen = follow(socketUpload(TEST, new AbortController().signal));
    sockets[0]!.onerror?.();
    sockets[0]!.drop();
    await flush();
    closedEarly(seen);
    assert.equal(sockets[0]!.sends, 0);
  });

  test("upload: a connection lost first is still the reason after a later stop", async () => {
    const stop = new AbortController();
    const seen = follow(socketUpload(TEST, stop.signal));
    sockets[0]!.open();
    sockets[0]!.drop();
    stop.abort(new Error("too late"));
    await flush();
    closedEarly(seen);
  });

  test("upload: an open socket never finishes by itself, even after an hour", async () => {
    const stop = new AbortController();
    const seen = follow(socketUpload(TEST, stop.signal));
    sockets[0]!.open();
    // One wake-up after an hour, as when a laptop sleeps.
    clock.now += 3_600_000;
    await clock.advance(5);
    assert.equal(seen.state, "pending");
    assert.equal(sockets[0]!.closeCalls, 0);
    stop.abort();
    await clock.advance(5);
    assert.equal(seen.state, "rejected");
  });

  test("download: each message is counted when it arrives, and none after the stop", async () => {
    const stop = new AbortController();
    const got: number[] = [];
    const seen = follow(socketDownload(TEST, stop.signal, (n) => got.push(n)));
    const ws = sockets[0]!;
    ws.open();
    assert.equal(ws.binaryType, "arraybuffer", "blobs have no byteLength");
    ws.receive(4096);
    assert.deepEqual(got, [4096]);
    ws.receive(0);
    ws.receive(262144);
    stop.abort();
    ws.receive(999);
    await flush();
    assert.deepEqual(got, [4096, 0, 262144]);
    assert.equal(seen.state, "rejected");
  });

  test("download: one of three connections dying leaves the other two counting until the shared stop", async () => {
    const stop = new AbortController();
    const got = [0, 0, 0];
    const seen = got.map((_, i) => follow(socketDownload(TEST, stop.signal, (n) => (got[i]! += n))));
    for (const ws of sockets) ws.open();
    sockets[1]!.drop();
    sockets.forEach((ws, i) => ws.receive(100 * (i + 1)));
    await flush();
    assert.deepEqual(got, [100, 0, 300]);
    assert.deepEqual(seen.map((s) => s.state), ["pending", "rejected", "pending"]);
    stop.abort();
    await flush();
    assert.deepEqual(sockets.map((ws) => ws.readyState), [3, 3, 3]);
    assert.deepEqual(seen.map((s) => s.state), ["rejected", "rejected", "rejected"]);
  });

  test("upload: sends nothing until the socket opens, however late that is", async () => {
    const stop = new AbortController();
    follow(socketUpload(TEST, stop.signal));
    await clock.advance(30_000);
    assert.equal(sockets[0]!.sends, 0);
    sockets[0]!.open();
    assert.ok(sockets[0]!.bufferedAmount > 0, "data is queued as soon as it opens");
    stop.abort();
    await clock.advance(5);
  });

  test("upload: a queue that runs dry is refilled deeper each time, but never past 8 MB", async () => {
    const stop = new AbortController();
    follow(socketUpload(TEST, stop.signal));
    const ws = sockets[0]!;
    ws.open();
    const depths = [ws.bufferedAmount];
    for (let i = 0; i < 7; i++) {
      ws.bufferedAmount = 0;
      await clock.advance(5);
      depths.push(ws.bufferedAmount);
    }
    for (let i = 1; i < depths.length; i++)
      assert.equal(depths[i], Math.min(depths[i - 1]! * 2, 8 * MB), `refill ${i} of ${depths}`);
    assert.equal(depths.at(-1), 8 * MB);
    stop.abort();
    await clock.advance(5);
  });

  test("upload: a slow link's queue is topped up by what left it, not deepened", async () => {
    const stop = new AbortController();
    follow(socketUpload(TEST, stop.signal));
    const ws = sockets[0]!;
    ws.open();
    const depth = ws.bufferedAmount;
    for (let i = 0; i < 10; i++) {
      ws.bufferedAmount -= 128 * KB;
      const before = ws.sends;
      await clock.advance(5);
      assert.equal(ws.bufferedAmount, depth, `round ${i}`);
      assert.equal(ws.sends - before, 2, `64 KB pieces sent in round ${i}`);
    }
    stop.abort();
    await clock.advance(5);
  });

  test("upload: a full queue on a stuck link gets no more data", async () => {
    const stop = new AbortController();
    follow(socketUpload(TEST, stop.signal));
    const ws = sockets[0]!;
    ws.open();
    const { sends } = ws;
    await clock.advance(2_000);
    assert.equal(ws.sends, sends);
    stop.abort();
    await clock.advance(5);
  });

  for (const [how, end] of [
    ["the visitor stops", (_: FakeSocket, stop: AbortController) => stop.abort()],
    ["the server starts closing", (ws: FakeSocket) => { ws.readyState = 2; }],
    ["the connection drops", (ws: FakeSocket) => ws.drop()],
  ] as [string, (ws: FakeSocket, stop: AbortController) => void][]) {
    test(`upload: when ${how} between two rounds, sending ends and no timer is left`, async () => {
      const stop = new AbortController();
      follow(socketUpload(TEST, stop.signal));
      const ws = sockets[0]!;
      ws.open();
      await clock.advance(12);
      const { sends } = ws;
      assert.equal(clock.pending, 1, "it is between rounds");
      end(ws, stop);
      ws.bufferedAmount = 0;
      await clock.advance(1_000);
      assert.equal(ws.sends, sends);
      assert.equal(clock.pending, 0);
    });
  }

  test("upload: one of two connections dying leaves the other sending", async () => {
    const stop = new AbortController();
    const seen = [follow(socketUpload(TEST, stop.signal)), follow(socketUpload(TEST, stop.signal))];
    const [a, b] = sockets as [FakeSocket, FakeSocket];
    a.open();
    b.open();
    a.drop();
    b.bufferedAmount = 0;
    const before = b.sends;
    await clock.advance(5);
    closedEarly(seen[0]!, "the dead one");
    assert.equal(seen[1]!.state, "pending");
    assert.ok(b.sends > before, "the live one refilled");
    stop.abort();
    await clock.advance(5);
  });
});

// ---- Do sockets get through? ----

describe("socketsWork", () => {
  test("a socket that opens at the last moment counts, and is closed again with its timer", async () => {
    const seen = follow(socketsWork(TEST));
    await clock.advance(4_999);
    assert.equal(seen.state, "pending");
    sockets[0]!.open();
    await flush();
    assert.equal(seen.value, true);
    assert.equal(sockets[0]!.readyState, 3);
    assert.equal(clock.pending, 0);
  });

  test("the answer doesn't wait for the goodbye", async () => {
    const seen = follow(socketsWork(TEST));
    sockets[0]!.silent = true;
    sockets[0]!.open();
    await flush();
    assert.equal(sockets[0]!.readyState, 2, "still closing");
    assert.equal(seen.value, true);
  });

  test("a proxy that never answers is given up on after 5 seconds, not before", async () => {
    const seen = follow(socketsWork(TEST));
    await clock.advance(4_999);
    assert.deepEqual([seen.state, sockets[0]!.closeCalls], ["pending", 0]);
    await clock.advance(1);
    assert.deepEqual([seen.value, sockets[0]!.readyState], [false, 3]);
  });

  test("a proxy that refuses is known at once and leaves no timer", async () => {
    const seen = follow(socketsWork(TEST));
    sockets[0]!.onerror?.();
    sockets[0]!.drop();
    await flush();
    assert.equal(seen.value, false);
    assert.equal(clock.pending, 0);
  });

  test("two checks at once each get their own answer", async () => {
    const first = follow(socketsWork(TEST));
    const second = follow(socketsWork(TEST));
    sockets[1]!.open();
    sockets[0]!.drop();
    await flush();
    assert.deepEqual([first.value, second.value], [false, true]);
  });
});

// ---- The caller of the worker ----

class FakeWorker {
  static all: FakeWorker[] = [];
  sent: unknown[] = [];
  terminated = 0;
  onmessage: ((e: { data: WorkerMessage }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  constructor() { FakeWorker.all.push(this); }
  // As the browser does it: a copy, and an error for what can't be copied.
  postMessage(m: unknown) { this.sent.push(structuredClone(m)); }
  terminate() { this.terminated++; }
  say(data: WorkerMessage) { this.onmessage!({ data }); }
}
const result = (download: number): Result => ({
  ping: { median: 10, min: 9, max: 12, jitter: 1, spikes: 0, count: 20 },
  download, upload: 5, downloadPing: null, uploadPing: null, shared: false, crowded: false,
});
/** A signal that knows how many are listening to it. */
function counted() {
  const stop = new AbortController();
  let listening = 0;
  const { signal } = stop;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  const seen = new Set<unknown>();
  signal.addEventListener = ((type: string, f: () => void, o?: AddEventListenerOptions) => { seen.add(f); listening = seen.size; add(type, f, o); }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, f: () => void) => { seen.delete(f); listening = seen.size; remove(type, f); }) as typeof signal.removeEventListener;
  return { stop, signal, listening: () => listening };
}

describe("runSpeedTest", () => {
  const workers = FakeWorker.all;
  beforeEach(() => { workers.length = 0; stub("Worker", FakeWorker); });

  test("stopped before it starts, it makes no worker and gives the stop's reason", async () => {
    const reason = new Error("never mind");
    const seen = follow(runSpeedTest({ signal: AbortSignal.abort(reason) }));
    await flush();
    assert.equal(seen.error, reason);
    assert.equal(workers.length, 0);
  });

  test("a stop halfway ends the worker at once and gives the stop's reason", async () => {
    const { stop, signal, listening } = counted();
    const reason = new Error("stopped by visitor");
    const seen = follow(runSpeedTest({ signal }));
    workers[0]!.say({ type: "progress", progress: { phase: "ping", value: 9, t: 0 } });
    stop.abort(reason);
    assert.equal(workers[0]!.terminated, 1);
    await flush();
    assert.equal(seen.error, reason);
    assert.equal(listening(), 0);
  });

  test("a stop from inside a progress report works", async () => {
    const stop = new AbortController();
    const seen = follow(runSpeedTest({ signal: stop.signal, onProgress: () => stop.abort(new Error("enough")) }));
    workers[0]!.say({ type: "progress", progress: { phase: "download", value: 1, t: 1 } });
    await flush();
    assert.equal((seen.error as Error).message, "enough");
    assert.equal(workers[0]!.terminated, 1);
  });

  const endings: [string, (w: FakeWorker) => void, (s: ReturnType<typeof follow<Result>>) => void][] = [
    ["finishing", (w) => w.say({ type: "done", result: result(50) }), (s) => assert.deepEqual(s.value, result(50))],
    ["a failure", (w) => w.say({ type: "error", message: "Download stalled" }), (s) => assert.equal((s.error as Error).message, "Download stalled")],
    ["a refusal", (w) => w.say({ type: "error", message: "no", refusal: { reason: "hourly", retryAfter: 90 } }), (s) => {
      assert.ok(s.error instanceof RefusedError);
      assert.deepEqual(s.error.refusal, { reason: "hourly", retryAfter: 90 });
    }],
    ["a crash", (w) => w.onerror!({ message: "out of memory" }), (s) => assert.equal((s.error as Error).message, "out of memory")],
  ];
  for (const [name, end, check] of endings) {
    test(`${name} frees the worker and the signal, and a later stop changes nothing`, async () => {
      const { stop, signal, listening } = counted();
      const seen = follow(runSpeedTest({ signal }));
      end(workers[0]!);
      assert.equal(workers[0]!.terminated, 1);
      assert.equal(listening(), 0, "still listening for a stop");
      stop.abort(new Error("too late"));
      await flush();
      check(seen);
      assert.equal(workers[0]!.terminated, 1);
    });
  }

  test("progress alone never ends a run, and arrives in order", async () => {
    const got: Progress[] = [];
    const seen = follow(runSpeedTest({ onProgress: (p) => got.push(p) }));
    const sent: Progress[] = [{ phase: "ping", value: 9, t: 0 }, { phase: "download", value: 80, t: 100 }, { phase: "upload", value: 7, t: 50 }];
    for (const progress of sent) workers[0]!.say({ type: "progress", progress });
    await flush();
    assert.deepEqual(got, sent);
    assert.deepEqual([seen.state, workers[0]!.terminated], ["pending", 0]);
  });

  test("two runs at once keep their own progress, stop and result", async () => {
    const stop = new AbortController();
    const got: string[] = [];
    const a = follow(runSpeedTest({ signal: stop.signal, onProgress: (p) => got.push(`a${p.value}`) }));
    const b = follow(runSpeedTest({ onProgress: (p) => got.push(`b${p.value}`) }));
    workers[1]!.say({ type: "progress", progress: { phase: "ping", value: 2, t: 0 } });
    workers[0]!.say({ type: "progress", progress: { phase: "ping", value: 1, t: 0 } });
    stop.abort(new Error("only a"));
    workers[1]!.say({ type: "done", result: result(22) });
    await flush();
    assert.deepEqual(got, ["b2", "a1"]);
    assert.equal((a.error as Error).message, "only a");
    assert.equal(b.value?.download, 22);
  });

  test("a second run doesn't inherit the first one's options, and reads the page's address again", async () => {
    follow(runSpeedTest({ duration: 1, streams: 1, server: "https://other.example" }));
    stub("location", { origin: "https://moved.example" });
    follow(runSpeedTest({ signal: new AbortController().signal, onProgress: () => {} }));
    assert.deepEqual(workers.map((w) => w.sent), [
      [{ server: "https://other.example", duration: 1, warmup: 2, streams: 1, pings: 50 }],
      [{ server: "https://moved.example", duration: 8, warmup: 2, streams: 5, pings: 50 }],
    ]);
  });
});

// ---- The whole test, as the worker runs it ----

stub("self", {});
await import("../../engine/worker.ts");
const handler = (globalThis.self as unknown as { onmessage: (e: { data: Options }) => Promise<void> }).onmessage;
unstub();

type Answer = { status?: number; body?: unknown; delay?: number; hang?: boolean };
/** A server 10 ms away. `answer` can change what it says to a request. */
function serve({ protocol = "h2", socketsOpen = true, answer = () => undefined }: {
  protocol?: string; socketsOpen?: boolean; answer?: (request: string, nth: number) => Answer | undefined;
} = {}) {
  const log: { at: number; what: string }[] = [];
  const messages: { at: number; m: WorkerMessage }[] = [];
  const note = (what: string) => log.push({ at: clock.now, what });
  const counts = new Map<string, number>();
  const entries = new Map<string, unknown>();
  let uploading = 0;
  stub("self", { postMessage: (m: WorkerMessage) => { messages.push({ at: clock.now, m }); note(`post ${m.type}`); } });
  stub("performance", {
    now: () => clock.now,
    clearResourceTimings: () => entries.clear(),
    getEntriesByName: (url: string) => (entries.has(url) ? [entries.get(url)] : []),
  });
  stub("AbortSignal", {
    any: AbortSignal.any.bind(AbortSignal),
    timeout: (ms: number) => {
      const c = new AbortController();
      clock.add(ms, () => c.abort(new DOMException("The operation timed out", "TimeoutError")), { deadline: true });
      return c.signal;
    },
  });
  stub("fetch", (url: string, init: RequestInit = {}) => {
    const what = `${init.method ?? "GET"} ${new URL(url).pathname}`;
    const nth = (counts.get(what) ?? 0) + 1;
    counts.set(what, nth);
    note(what);
    const a = answer(what, nth) ?? {};
    const { signal } = init;
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
      if (signal?.aborted) return reject(signal.reason);
      if (a.hang) return;
      clock.add(a.delay ?? 10, () => {
        const usual = what === "POST /api/test" ? { id: "abc" } : { t: clock.now, bytes: uploading ? (clock.now - uploading) * 125 : 0 };
        const status = a.status ?? 200;
        const text = JSON.stringify(a.body ?? usual);
        // Browsers record the timing a little after the answer.
        clock.add(20, () => entries.set(url, { nextHopProtocol: protocol, requestStart: 1, responseStart: 11 }));
        let sent = false;
        const read = async () => {
          if (sent) await new Promise((_, no) => { if (signal!.aborted) no(signal!.reason); signal!.addEventListener("abort", () => no(signal!.reason)); });
          sent = true;
          return { done: false, value: new Uint8Array(1000) };
        };
        if (what.endsWith("/upload")) uploading ||= clock.now;
        resolve({ ok: status < 300, status, text: async () => text, json: async () => JSON.parse(text), body: { getReader: () => ({ read }) } });
      });
    });
  });
  FakeSocket.created = (ws) => {
    const kind = ws.url.split("/").at(-1);
    const checking = !sockets.some((s) => s !== ws);
    note(`${checking ? "check" : "socket"} ${kind}`);
    if (!socketsOpen) return;
    clock.add(10, () => {
      ws.open();
      if (kind === "upload" && !checking) uploading ||= clock.now;
      const timer = kind === "download" && clock.add(10, () => (ws.readyState === 1 ? ws.receive(1250) : clock.timers.delete(timer as number)), { every: 10 });
    });
  };
  const options: Options = { server: "https://speed.example", duration: 0.4, warmup: 0.2, streams: 2, pings: 3 };
  const run = follow(handler({ data: options }));
  return {
    log, messages, run,
    whats: () => log.map((l) => l.what),
    phases: () => [...new Set(messages.flatMap(({ m }) => (m.type === "progress" ? [m.progress.phase] : [])))],
    ends: () => messages.map(({ m }) => m).filter((m) => m.type !== "progress"),
  };
}
const failed = (s: ReturnType<typeof serve>, message: string, failure: string) =>
  assert.deepEqual(s.ends(), [{ type: "error", message, refusal: undefined, failure }]);

describe("the worker", () => {
  test("a whole test runs ping, download, upload in that order and says done once, last", async () => {
    const s = serve();
    await clock.advance(5_000);
    assert.deepEqual(s.phases(), ["ping", "download", "upload"]);
    const order = s.messages.map(({ m }) => (m.type === "progress" ? m.progress.phase : m.type));
    assert.deepEqual(order, [...order].sort((a, b) => ["ping", "download", "upload", "done"].indexOf(a) - ["ping", "download", "upload", "done"].indexOf(b)));
    assert.equal(s.ends().length, 1);
    const done = s.ends()[0]!;
    assert.ok(done.type === "done", JSON.stringify(done));
    assert.equal(done.result.ping.count, 3);
    assert.equal(done.result.ping.median, 10);
    assert.ok(Math.abs(done.result.download - 2) < 0.001, `2 connections of 1 Mbps, got ${done.result.download}`);
    assert.ok(Math.abs(done.result.upload - 1) < 0.001, `the server got 1 Mbps, page says ${done.result.upload}`);
    assert.equal(done.result.shared, false);
  });

  test("a finished test leaves no socket open, no timer set and no request to come", async () => {
    const s = serve();
    await clock.advance(5_000);
    assert.equal(s.ends()[0]?.type, "done");
    assert.deepEqual(sockets.map((ws) => ws.readyState), [3, 3, 3, 3, 3]);
    assert.equal(clock.pending, 0);
    assert.equal(s.whats().at(-1), "post done");
  });

  test("upload waits half a second after the last download connection closes", async () => {
    let closed = 0;
    const s = serve();
    const drop = FakeSocket.prototype.drop;
    FakeSocket.prototype.drop = function (this: FakeSocket) { if (this.url.endsWith("/download")) closed = clock.now; drop.call(this); };
    try { await clock.advance(5_000); } finally { FakeSocket.prototype.drop = drop; }
    assert.ok(closed > 0, "download connections closed");
    const after = s.log.filter((l) => l.at > closed);
    assert.equal(after[0]?.what, "GET /api/test/abc");
    assert.equal(after[0]!.at - closed, 500);
  });

  test("the place on the server is given back before the page hears it is done", async () => {
    const s = serve({ answer: (what) => (what.startsWith("DELETE") ? { delay: 300 } : undefined) });
    await clock.advance(5_000);
    const freed = s.log.filter((l) => l.what === "DELETE /api/test/abc");
    assert.equal(freed.length, 1);
    assert.equal(s.messages.at(-1)!.m.type, "done");
    assert.equal(s.messages.at(-1)!.at - freed[0]!.at, 300);
  });

  test("a server that never answers the goodbye costs 2 seconds, not the result", async () => {
    const s = serve({ answer: (what) => (what.startsWith("DELETE") ? { hang: true } : undefined) });
    await clock.advance(8_000);
    const goodbye = s.log.find((l) => l.what.startsWith("DELETE"))!;
    assert.equal(s.messages.at(-1)!.m.type, "done");
    assert.equal(s.messages.at(-1)!.at - goodbye.at, 2_000);
  });

  test("a server that never answers the first request fails the test after 10 seconds", async () => {
    const s = serve({ answer: () => ({ hang: true }) });
    await clock.advance(9_999);
    assert.deepEqual(s.messages, []);
    await clock.advance(1);
    failed(s, "The operation timed out", "reach");
    assert.deepEqual(s.whats(), ["POST /api/test", "post error"]);
  });

  test("a refused test asks for nothing else and passes on the reason and the wait", async () => {
    const s = serve({ answer: () => ({ status: 429, body: { reason: "client_busy", retryAfter: 7 } }) });
    await clock.advance(5_000);
    assert.deepEqual(s.whats(), ["POST /api/test", "post error"]);
    const [end] = s.ends();
    assert.deepEqual(end?.type === "error" && end.refusal, { reason: "client_busy", retryAfter: 7 });
  });

  test("a ping failing halfway ends the test before any download", async () => {
    // 1 finds the protocol, 2 opens the connection, 3 is the first that counts.
    const s = serve({ answer: (what, nth) => (what === "GET /api/test/abc" && nth === 4 ? { status: 502 } : undefined) });
    await clock.advance(5_000);
    failed(s, "Ping failed: HTTP 502", "site");
    assert.equal(s.messages.length, 2, "one ping, then the error");
    assert.deepEqual(s.whats().filter((w) => w.startsWith("socket")), []);
  });

  for (const phase of ["download", "upload"] as const) {
    test(`one ${phase} connection lost halfway is opened again, and the test ends as usual`, async () => {
      const s = serve();
      while (s.phases().at(-1) !== phase && clock.now < 10_000) await clock.advance(10);
      const live = sockets.filter((ws) => ws.url.endsWith(`/${phase}`) && ws.readyState === 1);
      assert.equal(live.length, 2);
      live[0]!.drop();
      await clock.advance(10_000);
      assert.deepEqual(s.ends().map((e) => e.type), ["done"]);
      assert.equal(sockets.filter((ws) => ws.url.endsWith(`/${phase}`)).length, phase === "upload" ? 4 : 3, "one more, and for upload the check");
      assert.ok(sockets.every((ws) => ws.readyState === 3), "one was left open");
      assert.equal(clock.pending, 0);
    });
  }

  test("blocked sockets cost 5 seconds, then plain requests carry the test and it is marked shared", async () => {
    const s = serve({ socketsOpen: false });
    await clock.advance(12_000);
    const check = s.log.find((l) => l.what === "check upload")!;
    const next = s.log[s.log.indexOf(check) + 1]!;
    assert.deepEqual([next.what, next.at - check.at], ["GET /api/test/abc", 5_000]);
    assert.equal(sockets.length, 1);
    assert.equal(s.whats().filter((w) => w === "GET /api/test/abc/download").length, 2);
    const [end] = s.ends();
    assert.equal(end?.type === "done" && end.result.shared, true, JSON.stringify(end));
  });

  test("the protocol is asked anew for each test, not remembered", async () => {
    serve({ protocol: "h3" });
    const first = follow(sharesConnection(TEST));
    await clock.advance(100);
    serve({ protocol: "http/1.1" });
    const second = follow(sharesConnection(TEST));
    await clock.advance(100);
    assert.deepEqual([first.value, second.value], [true, false]);
  });
});
