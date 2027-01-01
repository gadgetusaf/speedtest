// The rules of sockets.ts, index.ts and worker.ts: which connections a test
// uses, how it fills them, and what the page is told. Time is simulated.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runSpeedTest, RefusedError } from "../../engine/index.ts";
import { sharesConnection, socketDownload, socketsWork, socketUpload } from "../../engine/sockets.ts";

const KIB = 1024;
const TEST = "http://speed.test/api/test/1";

// ---- Stand-ins -------------------------------------------------------------

/** Replaces a property until the test ends. */
function stub(t: TestContext, target: object, name: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (old) Object.defineProperty(target, name, old);
    else delete (target as Record<string, unknown>)[name];
  });
}

const realImmediate = setImmediate;
/** Lets everything that is ready to run do so, without moving the clock. */
const flush = () => new Promise<void>((r) => realImmediate(r));

function fakeClock(t: TestContext) {
  let now = 1000;
  let ids = 0;
  const timers = new Map<number, { at: number; every?: number; call: () => void }>();
  stub(t, globalThis, "setTimeout", (call: () => void, ms = 0) => (timers.set(++ids, { at: now + ms, call }), ids));
  stub(t, globalThis, "setInterval", (call: () => void, ms: number) => (timers.set(++ids, { at: now + ms, every: ms, call }), ids));
  stub(t, globalThis, "clearTimeout", (id: number) => void timers.delete(id));
  stub(t, globalThis, "clearInterval", (id: number) => void timers.delete(id));
  stub(t, performance, "now", () => now);
  const next = () => Math.min(...[...timers.values()].map((x) => x.at));
  const step = async () => {
    now = next();
    for (const [id, timer] of [...timers]) {
      if (timer.at > now || !timers.has(id)) continue;
      if (timer.every) timer.at += timer.every;
      else timers.delete(id);
      timer.call();
    }
    await flush();
  };
  return {
    now: () => now,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      await flush();
      while (next() <= end) await step();
      now = end;
    },
    async until(done: () => boolean, what: string) {
      const limit = now + 120_000;
      await flush();
      while (!done()) {
        assert.ok(timers.size > 0 && now < limit, `never happened: ${what}`);
        await step();
      }
    },
  };
}

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  url: string;
  readyState = 0;
  binaryType = "blob"; // what browsers start with
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  closes = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  send(data: Uint8Array) {
    assert.equal(this.readyState, 1, "sent on a socket that isn't open");
    this.sent.push(data);
    this.bufferedAmount += data.byteLength;
  }
  /** As in a browser, the close event comes later, not during the call. */
  close() {
    this.closes++;
    if (this.readyState >= 2) return;
    this.readyState = 2;
    queueMicrotask(() => this.gone());
  }
  gone() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(size: number) {
    const buffer = new ArrayBuffer(size);
    this.onmessage?.({ data: this.binaryType === "arraybuffer" ? buffer : new Blob([buffer]) });
  }
}

function fakeSockets(t: TestContext) {
  const made: FakeSocket[] = [];
  stub(t, globalThis, "WebSocket", class extends FakeSocket {
    constructor(url: string) {
      super(url);
      made.push(this);
    }
  });
  return made;
}

/** Follows a promise without waiting for it. */
function watch<T>(promise: Promise<T>) {
  const seen: { state: "pending" | "resolved" | "rejected"; value?: T; error?: unknown } = { state: "pending" };
  promise.then(
    (value) => Object.assign(seen, { state: "resolved", value }),
    (error) => Object.assign(seen, { state: "rejected", error }),
  );
  return seen;
}

// ---- sockets.ts: addresses ---------------------------------------------------

const addresses = [
  ["http://speed.test:8080/api/test/1", "ws://speed.test:8080/api/test/1", "plain HTTP with a port"],
  ["https://http.test/api/test/http", "wss://http.test/api/test/http", "HTTPS, and only the scheme changes"],
] as const;

for (const [page, socket, name] of addresses) {
  test(`transfers and the check use the right socket address: ${name}`, (t) => {
    fakeClock(t);
    const made = fakeSockets(t);
    const { signal } = new AbortController();
    void socketDownload(page, signal, () => {});
    void socketUpload(page, signal);
    void socketsWork(page);
    assert.deepEqual(made.map((ws) => ws.url), [`${socket}/socket/download`, `${socket}/socket/upload`, `${socket}/socket/upload`]);
  });
}

// ---- sockets.ts: download ----------------------------------------------------

test("a socket download reports the size of each message, not a running total", (t) => {
  const made = fakeSockets(t);
  const sizes: number[] = [];
  void socketDownload(TEST, new AbortController().signal, (n) => sizes.push(n));
  made[0]!.open();
  for (const size of [4096, 1, 262_144, 4096]) made[0]!.message(size);
  assert.deepEqual(sizes, [4096, 1, 262_144, 4096]);
});

for (const [name, start] of [
  ["download", (s: AbortSignal) => socketDownload(TEST, s, () => {})],
  ["upload", (s: AbortSignal) => socketUpload(TEST, s)],
] as const) {
  test(`a socket ${name} runs until the connection drops, then says so`, async (t) => {
    const clock = fakeClock(t);
    const made = fakeSockets(t);
    const seen = watch(start(new AbortController().signal));
    made[0]!.open();
    await clock.advance(1000);
    assert.equal(seen.state, "pending");
    made[0]!.gone();
    await clock.advance(0);
    assert.equal(seen.state, "rejected");
    assert.equal((seen.error as Error).message, "The connection closed early");
  });

  test(`stopping a socket ${name} hangs up and passes on the reason`, async (t) => {
    const clock = fakeClock(t);
    const made = fakeSockets(t);
    const stop = new AbortController();
    const seen = watch(start(stop.signal));
    made[0]!.open();
    await clock.advance(20);
    assert.equal(made[0]!.closes, 0);
    const reason = new Error("visitor pressed stop");
    stop.abort(reason);
    assert.equal(made[0]!.readyState, FakeSocket.CLOSING);
    await clock.advance(0);
    assert.equal(seen.error, reason);
  });

  test(`a socket ${name} that was stopped beforehand never connects`, async (t) => {
    const made = fakeSockets(t);
    const reason = new Error("stopped earlier");
    const seen = watch(start(AbortSignal.abort(reason)));
    await flush();
    assert.equal(made.length, 0);
    assert.equal(seen.error, reason);
  });
}

// ---- sockets.ts: upload ------------------------------------------------------

function upload(t: TestContext) {
  const clock = fakeClock(t);
  const made = fakeSockets(t);
  const stop = new AbortController();
  const seen = watch(socketUpload(TEST, stop.signal));
  return { clock, stop, seen, ws: made[0]! };
}

test("an upload sends nothing before the socket opens, then starts at once", async (t) => {
  const { clock, ws } = upload(t);
  await clock.advance(100);
  assert.equal(ws.sent.length, 0);
  ws.open();
  assert.ok(ws.sent.length > 0);
});

test("an upload sends 64 KiB pieces of random data that can't be compressed", (t) => {
  const { ws } = upload(t);
  ws.open();
  assert.deepEqual([...new Set(ws.sent.map((x) => x.byteLength))], [64 * KIB]);
  // All 256 byte values turn up in 64 KiB of random data, about 256 times each.
  const counts = new Array<number>(256).fill(0);
  for (const byte of ws.sent[0]!) counts[byte]!++;
  assert.ok(Math.min(...counts) > 100 && Math.max(...counts) < 500, `${Math.min(...counts)} to ${Math.max(...counts)}`);
});

test("an upload tops the queue up to the same level while it never runs dry", async (t) => {
  const { clock, ws } = upload(t);
  ws.open();
  const level = ws.bufferedAmount;
  assert.ok(level >= 4 * 64 * KIB, `starts with ${level} bytes waiting`);
  for (const left of [64 * KIB, 1]) {
    ws.bufferedAmount = left;
    await clock.advance(5);
    assert.ok(ws.bufferedAmount >= level && ws.bufferedAmount < level + 64 * KIB, `${left} left: filled to ${ws.bufferedAmount}, not ${level}`);
  }
});

test("an upload adds nothing while enough is waiting, and one piece once a byte has gone", async (t) => {
  const { clock, ws } = upload(t);
  ws.open();
  const pieces = ws.sent.length;
  await clock.advance(50);
  assert.equal(ws.sent.length, pieces);
  ws.bufferedAmount--;
  await clock.advance(5);
  assert.equal(ws.sent.length, pieces + 1);
});

test("an upload doubles what it queues each time it runs dry, up to 8 MiB", async (t) => {
  const { clock, ws } = upload(t);
  ws.open();
  let level = ws.bufferedAmount;
  for (let i = 0; i < 8; i++) {
    ws.bufferedAmount = 0;
    await clock.advance(5);
    const want = Math.min(level * 2, 8192 * KIB);
    assert.equal(ws.bufferedAmount, want, `dry ${i + 1} times after the start`);
    level = want;
  }
  assert.equal(level, 8192 * KIB);
});

test("an upload looks at its queue every 5 ms, not sooner", async (t) => {
  const { clock, ws } = upload(t);
  ws.open();
  const pieces = ws.sent.length;
  ws.bufferedAmount = 0;
  await clock.advance(4);
  assert.equal(ws.sent.length, pieces);
  await clock.advance(1);
  assert.ok(ws.sent.length > pieces);
});

for (const [name, end] of [
  ["the test stops", (u: ReturnType<typeof upload>) => u.stop.abort()],
  ["the server starts closing", (u: ReturnType<typeof upload>) => void (u.ws.readyState = FakeSocket.CLOSING)],
] as const) {
  test(`an upload stops filling the queue when ${name}`, async (t) => {
    const u = upload(t);
    u.ws.open();
    const pieces = u.ws.sent.length;
    end(u);
    u.ws.bufferedAmount = 0;
    await u.clock.advance(100);
    assert.equal(u.ws.sent.length, pieces);
    assert.equal(u.clock.pending(), 0, "still checking the queue");
  });
}

// ---- sockets.ts: when sockets are needed -------------------------------------

function fakeProtocol(t: TestContext, protocol: string) {
  const asked: string[] = [];
  stub(t, globalThis, "location", { href: "http://speed.test/", origin: "http://speed.test" });
  stub(t, globalThis, "fetch", async (url: string) => (asked.push(url), { ok: true, status: 200, text: async () => "{}" }));
  stub(t, performance, "getEntriesByName", () => [{ nextHopProtocol: protocol, requestStart: 1, responseStart: 2 }]);
  return asked;
}

for (const [protocol, shares] of [
  ["h2", true],
  ["h3", true],
  ["http/1.1", false],
  ["", null], // the browser keeps it secret
] as const) {
  test(`requests ${shares ? "share a" : shares === null ? "may share a" : "each get their own"} connection over ${JSON.stringify(protocol)}`, async (t) => {
    const clock = fakeClock(t);
    const asked = fakeProtocol(t, protocol);
    const seen = watch(sharesConnection(TEST));
    await clock.until(() => seen.state !== "pending", "an answer");
    assert.equal(seen.value, shares);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.split("?")[0], TEST);
  });
}

test("sockets work once one opens, and the trial socket is hung up", async (t) => {
  const clock = fakeClock(t);
  const made = fakeSockets(t);
  const seen = watch(socketsWork(TEST));
  await clock.advance(4999);
  assert.equal(seen.state, "pending");
  made[0]!.open();
  await clock.advance(0);
  assert.equal(seen.value, true);
  assert.equal(made[0]!.readyState, FakeSocket.CLOSED);
  assert.equal(made[0]!.sent.length, 0);
  assert.equal(clock.pending(), 0, "the time limit is still running");
});

test("sockets don't work if the proxy turns one down, which is known at once", async (t) => {
  const clock = fakeClock(t);
  const made = fakeSockets(t);
  const seen = watch(socketsWork(TEST));
  made[0]!.gone();
  await clock.advance(0);
  assert.equal(seen.value, false);
  assert.equal(clock.pending(), 0, "the time limit is still running");
});

test("a proxy that never answers is given 5 seconds", async (t) => {
  const clock = fakeClock(t);
  const made = fakeSockets(t);
  const seen = watch(socketsWork(TEST));
  await clock.advance(4999);
  assert.deepEqual([seen.state, made[0]!.closes], ["pending", 0]);
  await clock.advance(1);
  assert.deepEqual([seen.value, made[0]!.closes], [false, 1]);
});

// ---- index.ts ----------------------------------------------------------------

class FakeWorker {
  url: URL;
  options: WorkerOptions;
  posted: unknown[] = [];
  terminated = 0;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  constructor(url: URL, options: WorkerOptions) {
    this.url = url;
    this.options = options;
  }
  postMessage(m: unknown) {
    this.posted.push(structuredClone(m)); // throws on what a real worker can't be sent
  }
  terminate() {
    this.terminated++;
  }
}

function fakeWorkers(t: TestContext) {
  const made: FakeWorker[] = [];
  stub(t, globalThis, "location", { href: "https://speed.test/page", origin: "https://speed.test" });
  stub(t, globalThis, "Worker", class extends FakeWorker {
    constructor(url: URL, options: WorkerOptions) {
      super(url, options);
      made.push(this);
    }
  });
  return made;
}

const DEFAULTS = { server: "https://speed.test", duration: 8, warmup: 2, streams: 5, pings: 50 };

test("a test runs as documented by default: 5 connections, 2 s warm-up, 8 s, 50 pings", (t) => {
  const made = fakeWorkers(t);
  void runSpeedTest();
  assert.equal(made.length, 1);
  assert.deepEqual(made[0]!.posted, [DEFAULTS]);
  assert.match(made[0]!.url.href, /\/engine\/worker\.ts$/);
  assert.equal(made[0]!.options.type, "module");
});

test("each option replaces only its own default, also when it is 0", (t) => {
  const made = fakeWorkers(t);
  for (const [name, value] of Object.entries({ server: "http://other.test:81", duration: 1, warmup: 0, streams: 1, pings: 3 })) {
    void runSpeedTest({ [name]: value });
    assert.deepEqual(made.at(-1)!.posted, [{ ...DEFAULTS, [name]: value }], name);
  }
});

test("progress reaches the page as it is, and the worker goes on until the result", async (t) => {
  const made = fakeWorkers(t);
  const got: unknown[] = [];
  const seen = watch(runSpeedTest({ onProgress: (p) => got.push(p) }));
  const steps = [{ phase: "ping", value: 12.5, t: 0 }, { phase: "upload", value: 0, t: 300 }];
  for (const progress of steps) made[0]!.onmessage!({ data: { type: "progress", progress } });
  await flush();
  assert.deepEqual(got, steps);
  assert.deepEqual([seen.state, made[0]!.terminated], ["pending", 0]);
  const result = { download: 94.1, upload: 11.2 };
  made[0]!.onmessage!({ data: { type: "done", result } });
  await flush();
  assert.deepEqual(seen.value, result);
  assert.equal(made[0]!.terminated, 1);
});

test("a refusal reaches the page with its reason and wait", async (t) => {
  const made = fakeWorkers(t);
  const seen = watch(runSpeedTest());
  const refusal = { reason: "busy", retryAfter: 30 };
  made[0]!.onmessage!({ data: { type: "error", message: "not this text", refusal } });
  await flush();
  assert.ok(seen.error instanceof RefusedError);
  assert.deepEqual(seen.error.refusal, refusal);
  assert.equal(seen.error.message, "The server refused the test: busy");
  assert.equal(made[0]!.terminated, 1);
});

test("any other failure reaches the page as a plain error, not a refusal", async (t) => {
  const made = fakeWorkers(t);
  const seen = watch(runSpeedTest());
  made[0]!.onmessage!({ data: { type: "error", message: "Download stalled", refusal: undefined } });
  await flush();
  assert.equal(seen.error instanceof RefusedError, false);
  assert.equal((seen.error as Error).message, "Download stalled");
  assert.equal(made[0]!.terminated, 1);
});

for (const [given, shown] of [
  ["Uncaught TypeError", "Uncaught TypeError"],
  ["", "The test worker failed to load"],
] as const) {
  test(`a worker that breaks with ${JSON.stringify(given)} says ${JSON.stringify(shown)}`, async (t) => {
    const made = fakeWorkers(t);
    const seen = watch(runSpeedTest());
    made[0]!.onerror!({ message: given });
    await flush();
    assert.equal((seen.error as Error).message, shown);
    assert.equal(made[0]!.terminated, 1);
  });
}

test("stopping a test ends its worker and gives the reason", async (t) => {
  const made = fakeWorkers(t);
  const stop = new AbortController();
  const stopped = watch(runSpeedTest({ signal: stop.signal }));
  const other = watch(runSpeedTest());
  const reason = new Error("visitor pressed stop");
  stop.abort(reason);
  await flush();
  assert.equal(stopped.error, reason);
  assert.equal(other.state, "pending");
  assert.deepEqual(made.map((w) => w.terminated), [1, 0]);
});

test("a test that was stopped beforehand never starts a worker", async (t) => {
  const made = fakeWorkers(t);
  const reason = new Error("stopped earlier");
  const seen = watch(runSpeedTest({ signal: AbortSignal.abort(reason) }));
  await flush();
  assert.equal(seen.error, reason);
  assert.equal(made.length, 0);
});

test("a finished test lets go of the stop signal, which repeated tests may share", async (t) => {
  const made = fakeWorkers(t);
  const stop = new AbortController();
  const seen = watch(runSpeedTest({ signal: stop.signal }));
  made[0]!.onmessage!({ data: { type: "done", result: {} } });
  await flush();
  stop.abort();
  assert.equal(seen.state, "resolved");
  assert.equal(made[0]!.terminated, 1);
});

// ---- worker.ts ---------------------------------------------------------------

interface World {
  /** A list is for one request after another; the last one stays. */
  protocol?: string | string[];
  server?: string;
  log?: boolean;
  /** Whether the proxy lets sockets through. */
  sockets?: boolean;
  crowded?: boolean;
  open?: () => unknown;
  closeFails?: boolean;
}
type Message = { type: string; progress?: { phase: string; value: number; t: number }; result?: Record<string, any>; message?: string; refusal?: unknown };

/**
 * Runs the whole worker against a pretend server. Each connection carries
 * 10 Mbps down and 4 Mbps up; ping is 10 ms idle, 40 ms and 70 ms when busy.
 */
async function runWorker(t: TestContext, { protocol = "http/1.1", sockets = true, crowded = false, open, closeFails, server = "http://speed.test", log: keeps }: World = {}) {
  const protocols = [protocol].flat();
  const clock = fakeClock(t);
  const posted: Message[] = [];
  const log: { what: string; at: number }[] = [];
  const note = (what: string) => log.push({ what, at: clock.now() });
  const busy = { down: 0, up: 0 };
  let received = 0;
  /** Runs a transfer until `end` is called. */
  const transfer = (kind: "down" | "up", tick: () => void) => {
    busy[kind]++;
    const timer = setInterval(tick, 10);
    return () => {
      clearInterval(timer);
      busy[kind]--;
      note(`${kind} ends`);
    };
  };

  stub(t, globalThis, "WebSocket", class extends FakeSocket {
    end = () => {};
    constructor(url: string) {
      super(url);
      note(`socket ${url}`);
      setTimeout(() => {
        if (!sockets) return this.gone();
        if (this.readyState !== 0) return;
        this.open();
        if (this.readyState !== 1) return; // only a trial
        this.end = url.endsWith("/download")
          ? transfer("down", () => this.message(12_500))
          : transfer("up", () => {
              const n = Math.min(5000, this.bufferedAmount);
              this.bufferedAmount -= n;
              received += n;
            });
      }, 1);
    }
    override close() {
      this.end();
      this.end = () => {};
      super.close();
    }
  });
  stub(t, globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.replace(server, "").replace(/\?.*/, "");
    const method = init.method ?? "GET";
    if (method !== "GET" || path.endsWith("/download")) note(`${method} ${path}`);
    const signal = init.signal!;
    if (path === "/api/test") return open ? open() : { ok: true, status: 201, json: async () => ({ id: "1" }) };
    if (method === "DELETE") {
      if (closeFails) throw new TypeError("Failed to fetch");
      return { ok: true, status: 204 };
    }
    if (path.endsWith("/download")) {
      let give: ((v: { done: boolean; value: Uint8Array }) => void) | undefined;
      const end = transfer("down", () => give?.({ done: false, value: new Uint8Array(12_500) }));
      const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => (end(), reject(signal.reason))));
      stopped.catch(() => {});
      return { ok: true, status: 200, body: { getReader: () => ({ read: () => Promise.race([stopped, new Promise((r) => (give = r))]) }) } };
    }
    if (path.endsWith("/upload")) {
      const end = transfer("up", () => (received += 5000));
      return new Promise((_, reject) => signal.addEventListener("abort", () => (end(), reject(signal.reason))));
    }
    const report = JSON.stringify({ t: clock.now(), bytes: received, crowded });
    return { ok: true, status: 200, text: async () => report };
  });
  stub(t, performance, "getEntriesByName", () => [
    { nextHopProtocol: protocols.length > 1 ? protocols.shift() : protocols[0], requestStart: 1, responseStart: 1 + (busy.down ? 40 : busy.up ? 70 : 10) },
  ]);
  stub(t, globalThis, "location", { href: `${server}/`, origin: server });
  stub(t, globalThis, "self", { postMessage: (m: Message) => (note(`post ${m.type}`), posted.push(structuredClone(m))) });

  // The module sets its handler once, when first loaded.
  handler ??= await import("../../engine/worker.ts").then(() => (self as unknown as { onmessage: Handler }).onmessage);
  void handler!({ data: { server, duration: 0.5, warmup: 0.2, streams: 3, pings: 4, ...(keeps && { log: true }) } });
  await clock.until(() => posted.some((m) => !["progress", "opened"].includes(m.type)), "a result or an error");
  const count = (what: string) => log.filter((x) => x.what === what).length;
  return { posted, log, last: posted.at(-1)!, count };
}
type Handler = (e: { data: unknown }) => Promise<void>;
let handler: Handler | undefined;

const near = (actual: number, want: number, what: string) =>
  assert.ok(Math.abs(actual - want) <= want * 0.05, `${what}: ${actual}, expected about ${want}`);
const DOWN = "ws://speed.test/api/test/1/socket/download";
const UP = "ws://speed.test/api/test/1/socket/upload";

test("over HTTP/1.1 a test uses plain requests and never tries a socket", async (t) => {
  const { last, log, count } = await runWorker(t);
  assert.equal(last.type, "done", last.message);
  assert.deepEqual(log.filter((x) => x.what.startsWith("socket")), []);
  assert.equal(count("GET /api/test/1/download"), 3);
  assert.equal(count("POST /api/test/1/upload"), 3);
  assert.equal(last.result!.shared, false);
});

test("over HTTP/2 the data goes over sockets, one per stream, so nothing is shared", async (t) => {
  const { last, count } = await runWorker(t, { protocol: "h2" });
  assert.equal(last.type, "done", last.message);
  assert.equal(count(`socket ${DOWN}`), 3);
  assert.equal(count(`socket ${UP}`), 3 + 1, "one per stream and the trial");
  assert.equal(count("GET /api/test/1/download") + count("POST /api/test/1/upload"), 0);
  assert.equal(last.result!.shared, false);
  near(last.result!.download, 30, "download");
  near(last.result!.upload, 12, "upload");
});

test("over HTTP/2 with sockets blocked it falls back to requests and says they shared", async (t) => {
  const { last, count } = await runWorker(t, { protocol: "h2", sockets: false });
  assert.equal(last.type, "done", last.message);
  assert.equal(count(`socket ${DOWN}`), 0);
  assert.equal(count(`socket ${UP}`), 1, "only the trial");
  assert.equal(count("GET /api/test/1/download"), 3);
  assert.equal(count("POST /api/test/1/upload"), 3);
  assert.equal(last.result!.shared, true);
});

test("if only a later ping tells of HTTP/2, the data still goes over sockets", async (t) => {
  const { last, count } = await runWorker(t, { protocol: ["", "", "h2"] });
  assert.equal(count(`socket ${DOWN}`), 3);
  assert.equal(last.result!.shared, false);
});
test("a late HTTP/2 with sockets blocked is said to have shared", async (t) => {
  assert.equal((await runWorker(t, { protocol: ["", "", "h2"], sockets: false })).last.result!.shared, true);
});
test("a later HTTP/1.1 needs no sockets", async (t) => {
  const { log } = await runWorker(t, { protocol: ["", "http/1.1"], server: "https://speed.test" });
  assert.deepEqual(log.filter((x) => x.what.startsWith("socket")), []);
});
test("a protocol that stays unknown: sockets over HTTPS if they work, and nothing is claimed", async (t) => {
  const { last, count } = await runWorker(t, { protocol: "", server: "https://speed.test" });
  assert.equal(count(`socket ${DOWN.replace("ws:", "wss:")}`), 3);
  assert.equal(last.result!.shared, false);
});
test("unknown over HTTPS with sockets blocked, and unknown over plain HTTP, use plain requests", async (t) => {
  const blocked = await runWorker(t, { protocol: "", server: "https://speed.test", sockets: false });
  assert.deepEqual([blocked.last.type, blocked.count("GET /api/test/1/download"), blocked.last.result!.shared], ["done", 3, false]);
});
test("unknown over plain HTTP never tries a socket", async (t) => {
  assert.deepEqual((await runWorker(t, { protocol: "" })).log.filter((x) => x.what.startsWith("socket")), []);
});
test("with a log, the worker leaves it to the page, and the result waits for nothing", async (t) => {
  const { last, log } = await runWorker(t, { log: true });
  assert.equal(last.type, "done");
  assert.ok((last as any).curves.down.points.length > 0);
  assert.deepEqual(log.filter((x) => x.what.startsWith("DELETE") || x.what.endsWith("/result")), []);
});

test("each number in the result comes from its own phase", async (t) => {
  const { last } = await runWorker(t);
  const r = last.result!;
  near(r.download, 30, "download");
  near(r.upload, 12, "upload");
  assert.deepEqual([r.ping.median, r.downloadPing.median, r.uploadPing.median], [10, 40, 70]);
  assert.equal(r.ping.count, 4);
  assert.equal(r.crowded, false);
});

test("the result says so when others' tests got in the way", async (t) => {
  const { last } = await runWorker(t, { crowded: true });
  assert.equal(last.result!.crowded, true);
});

test("progress goes ping, download, upload, with one ping each and no time for them", async (t) => {
  const { posted } = await runWorker(t);
  const steps = posted.flatMap((m) => m.progress ?? []);
  assert.deepEqual(steps.map((p) => p.phase).filter((p, i, all) => p !== all[i - 1]), ["ping", "download", "upload"]);
  assert.deepEqual(steps.filter((p) => p.phase === "ping"), Array(4).fill({ phase: "ping", value: 10, t: 0 }));
  for (const phase of ["download", "upload"]) {
    const end = steps.findLast((p) => p.phase === phase)!;
    assert.ok(end.t >= 700 && end.t < 900, `${phase} ended at ${end.t} ms, expected warm-up plus duration, 700`);
  }
});

test("queued downloads get half a second to drain before the upload", async (t) => {
  const { log } = await runWorker(t);
  const ended = log.findLast((x) => x.what === "down ends")!.at;
  const began = log.find((x) => x.what === "POST /api/test/1/upload")!.at;
  assert.ok(began - ended >= 500 && began - ended < 600, `${began - ended} ms`);
});

test("the test's place is freed before the result, which comes even if that fails", async (t) => {
  const { log, last } = await runWorker(t, { closeFails: true });
  assert.equal(last.type, "done", last.message);
  assert.deepEqual(log.slice(-2).map((x) => x.what), ["DELETE /api/test/1", "post done"]);
});

for (const [name, open, want] of [
  [
    "a refusal, with its reason and wait",
    () => ({ ok: false, status: 429, json: async () => ({ reason: "daily", retryAfter: 900 }) }),
    { type: "error", message: "The server refused the test: daily", refusal: { reason: "daily", retryAfter: 900 } },
  ],
  [
    "a server error, which isn't a refusal",
    () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("not JSON"); } }),
    { type: "error", message: "The server answered HTTP 502", refusal: undefined, failure: "site" },
  ],
  [
    "something thrown that isn't an Error",
    () => { throw "offline"; },
    { type: "error", message: "offline", refusal: undefined },
  ],
] as const) {
  test(`the worker passes on ${name}, and measures nothing`, async (t) => {
    const { posted, log } = await runWorker(t, { open });
    assert.deepEqual(posted, [want]);
    assert.deepEqual(log.map((x) => x.what), ["POST /api/test", "post error"]);
  });
}
