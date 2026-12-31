// Uploads to a distant server: over WebSockets if those really work, all starting together.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { steadySpeed } from "../../engine/stats.ts";

const was = { fetch: globalThis.fetch, location: globalThis.location };

interface Site {
  /** Ms, as the browser's own timing gives it. */
  rtt: number;
  /** How a socket ends after its goodbye. */
  clean?: boolean;
  protocol?: string;
  /** This many upload sockets open, one after another. The rest never do. */
  opening?: number;
  /** Ms after which the nth upload socket is cut off, if it is. */
  cut?: (n: number) => number | undefined;
}

/** Runs the real worker on a clock that only moves when everything is waiting. */
async function run(t: TestContext, { rtt, clean = true, protocol = "http/1.1", opening = 5, cut }: Site) {
  let now = 0;
  let sentAt = -1; // when the first upload data came
  const pieces: number[] = [];
  const pieceTimes: number[] = [];
  const made: { openedAt: number; firstAt: number }[] = [];
  const said: any[] = [];
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "getEntriesByName", () => [{ requestStart: 1, responseStart: 1 + rtt, nextHopProtocol: protocol }]);
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const arrived = () => { if (sentAt < 0) sentAt = now; };

  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = "";
    onopen?: () => void;
    onclose?: (e: { wasClean: boolean }) => void;
    at = { openedAt: -1, firstAt: -1 };
    constructor() {
      made.push(this.at);
      const end = made.length > 1 ? cut?.(made.length - 2) : undefined;
      if (end !== undefined) setTimeout(() => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.({ wasClean: false });
      }, end);
      // The first is the trial.
      if (made.length > 1 + opening) return;
      setTimeout(() => {
        if (this.readyState) return;
        this.readyState = 1;
        this.at.openedAt = now;
        this.onopen?.();
      }, made.length === 1 ? 100 : (made.length - 1) * 500);
    }
    send(data: Uint8Array) {
      if (this.at.firstAt < 0) this.at.firstAt = now;
      this.bufferedAmount += data.byteLength;
      arrived();
    }
    close() {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      setTimeout(() => { this.readyState = 3; this.onclose?.({ wasClean: clean }); }, 100);
    }
  }
  const socket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FakeSocket });
  t.after(() => {
    Object.assign(globalThis, was);
    if (socket) Object.defineProperty(globalThis, "WebSocket", socket);
  });
  globalThis.location = { href: "http://x/" } as Location;
  globalThis.fetch = (async (url: string, o: RequestInit = {}) => {
    if (o.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/upload")) {
      pieces.push((o.body as Blob).size);
      pieceTimes.push(now);
      arrived();
      await new Promise((r) => setTimeout(r, 100));
      return new Response(null, { status: 204 });
    }
    if (o.method === "POST") return Response.json({ id: "1" }, { status: 201 });
    if (!url.includes("/download")) return Response.json({ t: now, bytes: sentAt < 0 ? 0 : (now - sentAt) * 1000 });
    return new Response(new ReadableStream({
      start(c) {
        const timer = setInterval(() => c.enqueue(new Uint8Array(10_000)), 100);
        o.signal!.addEventListener("abort", () => { clearInterval(timer); c.error(o.signal!.reason); });
      },
    }));
  }) as typeof fetch;
  const self = { postMessage: (m: unknown) => said.push(m), onmessage: null as null | ((e: object) => Promise<void>) };
  Object.assign(globalThis, { self });
  await import(`../../engine/worker.ts?distant${Math.random()}`);
  let done = false;
  void self.onmessage!({ data: { server: "http://x", duration: 1, warmup: 0.5, streams: 5, pings: 2 } }).finally(() => (done = true));
  for (; !done; now += 50) {
    assert.ok(now < 60_000, "still running after a minute");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(50);
  }
  const last = said.at(-1);
  assert.equal(last.type, "done", JSON.stringify(last));
  return { pieces, pieceTimes, trial: made[0], sockets: made.slice(1), result: last.result };
}

test("a near server gets plain uploads, and no socket is even tried", async (t) => {
  const r = await run(t, { rtt: 79 });
  assert.ok(r.pieces.length > 0);
  assert.deepEqual([r.trial, r.sockets], [undefined, []]);
});

test("a distant one gets sockets, which all start when the last has opened", async (t) => {
  const r = await run(t, { rtt: 80 });
  assert.equal(r.trial!.firstAt, -1, "the trial sent data, which would count as upload");
  assert.deepEqual([r.pieces.length, r.sockets.length], [0, 5]);
  const last = Math.max(...r.sockets.map((s) => s.openedAt));
  assert.ok(r.sockets.every((s) => s.firstAt >= last && s.firstAt <= last + 100), JSON.stringify(r.sockets));
  assert.ok(r.result.upload > 7 && r.result.upload < 9, `${r.result.upload}`);
  assert.equal(r.result.shared, false);
});

test("sockets that open but don't answer aren't used", async (t) => {
  const r = await run(t, { rtt: 250, clean: false });
  assert.ok(r.pieces.length > 0);
  assert.equal(r.sockets.length, 0);
});

test("those that are open don't wait for one that never opens", async (t) => {
  const r = await run(t, { rtt: 250, opening: 4 });
  assert.equal(r.sockets.filter((s) => s.firstAt >= 0).length, 4);
  assert.ok(r.result.upload > 0);
});

test("where several sockets at once are refused, plain uploads take over", async (t) => {
  const r = await run(t, { rtt: 250, cut: () => 50 });
  assert.equal(r.sockets.length, 5, "each is tried once");
  assert.ok(r.pieces.length >= 5);
  assert.ok(r.result.upload > 7 && r.result.upload < 9, `${r.result.upload}`);
});

test("sockets cut off once data flows are replaced by plain uploads", async (t) => {
  const r = await run(t, { rtt: 250, cut: () => 2_700 });
  assert.ok(r.sockets.every((s) => s.firstAt >= 0), JSON.stringify(r.sockets));
  assert.equal(r.sockets.length, 5);
  assert.ok(r.pieces.length >= 5);
  assert.ok(r.result.upload > 0);
});

test("a stream that lost its socket early waits for the others, and counts once", async (t) => {
  const r = await run(t, { rtt: 250, cut: (n) => (n === 0 ? 50 : undefined) });
  const last = Math.max(...r.sockets.map((s) => s.openedAt));
  assert.ok(r.pieceTimes[0]! >= last, `a piece at ${r.pieceTimes[0]}, the last socket at ${last}`);
  assert.ok(r.sockets.slice(1).every((s) => s.firstAt >= last), JSON.stringify(r.sockets));
});

test("if no socket opens after all, plain uploads begin before that counts as a stall", async (t) => {
  const r = await run(t, { rtt: 250, opening: 0 });
  assert.ok(r.pieces.length >= 5);
  assert.ok(r.result.upload > 0);
});

test("a steady speed is seen as steady whatever the clock's fractions", () => {
  for (let k = 0; k < 200; k++) {
    const from = k * 0.1 + 1 / 3;
    const samples = Array.from({ length: 61 }, (_, i) => ({ t: from + i * 100.1, bytes: i * 1_251_250 }));
    assert.equal(steadySpeed(samples, 2000), true, `from ${from}`);
  }
});
