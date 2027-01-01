import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanWatches, cutOff, packWatches, type Watch } from "../../web/drops.ts";
import type { FromMonitor, ToMonitor } from "../../web/monitor.worker.ts";

// The real worker in a made-up world: its clock, timers, network and page are all
// stubs, and time only moves when a test says so.

const T = 1_800_000_000_000;
const HOUR = 3_600_000;

interface Net {
  /** ms until connection number i (from 0) opens; "refuse", or null for no answer at all. */
  handshake: (i: number, at: number) => number | "refuse" | null;
  /** ms until each reply to question number n (from 0) arrives; empty means it is lost. */
  replies: (n: number, at: number, s: Sock) => number[];
  payload: unknown;
  /** Runs right after a reply was delivered. */
  after?: (s: Sock) => void;
}
interface Options extends Partial<Net> { origin?: string; now?: number; grain?: number }
interface Sock {
  i: number; url: string; made: number; state: number; sent: { at: number; data: unknown }[]; closedAt: number;
  /** The other end hangs up. */
  drop: () => void;
}
interface Said { at: number; m: FromMonitor }

// Asking why a connection was refused. Nothing here may reach a real network.
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
let copies = 0;

class World {
  t = 0; // real time that has passed
  shift = 0; // how far the device's clock was moved
  online = true;
  net: Net;
  socks: Sock[] = [];
  said: Said[] = [];
  asked = 0;
  delivered = 0;
  timers = new Map<number, { every: number; at: number; f: () => void }>();
  watchers: (() => void)[] = [];
  private queue: { at: number; f: () => void }[] = [];
  private undo: (() => void)[] = [];
  private from: number;

  constructor(o: Options) {
    this.from = o.now ?? T;
    this.net = { handshake: o.handshake ?? (() => 20), replies: o.replies ?? (() => [20]), payload: "payload" in o ? o.payload : new ArrayBuffer(1), after: o.after };
    const world = this;
    const grain = o.grain ?? 1;
    const RealDate = Date;
    class FakeDate extends RealDate {
      static override now = () => Math.floor((world.from + world.t + world.shift) / grain) * grain;
    }
    class FakeSocket {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      s: Sock;
      constructor(url: string | URL) {
        const i = world.socks.length;
        this.s = { i, url: String(url), made: world.t, state: 0, sent: [], closedAt: -1, drop: () => this.over() };
        world.socks.push(this.s);
        const wait = world.net.handshake(i, world.t);
        if (wait === "refuse") world.later(5, () => this.over());
        else if (wait !== null) world.later(wait, () => {
          if (this.s.state !== 0) return;
          this.s.state = 1;
          this.onopen?.();
        });
      }
      over() {
        if (this.s.state === 3) return;
        this.s.state = 3;
        if (this.s.closedAt < 0) this.s.closedAt = world.t;
        this.onclose?.({ code: 1006 });
      }
      send(data: unknown) {
        // As browsers do: an error before it opens, and nothing at all after it closes.
        if (this.s.state === 0) throw new Error(`InvalidStateError: connection ${this.s.i} isn't open yet`);
        if (this.s.state !== 1) return;
        this.s.sent.push({ at: world.t, data });
        for (const wait of world.net.replies(world.asked++, world.t, this.s)) world.later(wait, () => {
          if (this.s.state !== 1) return;
          world.delivered++;
          this.onmessage?.({ data: world.net.payload });
          world.net.after?.(this.s);
        });
      }
      close() {
        if (this.s.state >= 2) return;
        this.s.state = 2;
        this.s.closedAt = world.t;
        world.later(5, () => this.over());
      }
    }
    let ids = 0;
    this.stub("Date", FakeDate);
    this.stub("WebSocket", FakeSocket);
    this.stub("location", { origin: o.origin ?? "https://speed.example" });
    this.stub("navigator", { get onLine() { return world.online; } });
    this.stub("performance", { now: () => Math.floor(world.t / grain) * grain, timeOrigin: this.from });
    this.stub("onmessage", null);
    // Copied like the browser does, so what can't be copied is an error here too.
    this.stub("postMessage", (m: FromMonitor) => void world.said.push({ at: world.t, m: structuredClone(m) }));
    this.stub("setInterval", (f: () => void, every: number) => (world.timers.set(++ids, { every, at: world.t + every, f }), ids));
    this.stub("clearInterval", (id: number) => void world.timers.delete(id));
  }
  private stub(name: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    this.undo.push(() => (old ? Object.defineProperty(globalThis, name, old) : delete (globalThis as Record<string, unknown>)[name]));
  }
  restore() {
    for (const f of this.undo.reverse()) f();
  }
  later(ms: number, f: () => void) {
    this.queue.push({ at: this.t + ms, f });
  }
  /** Lets time pass, with everything happening at its moment. */
  run(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const event = this.queue.reduce<{ at: number; f: () => void } | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined);
      const timer = [...this.timers.values()].reduce<{ every: number; at: number; f: () => void } | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined);
      const at = Math.min(event?.at ?? Infinity, timer?.at ?? Infinity);
      if (at > end) break;
      this.t = Math.max(this.t, at);
      if (event && event.at === at) {
        this.queue.splice(this.queue.indexOf(event), 1);
        event.f();
      } else {
        timer!.at = this.t + timer!.every;
        timer!.f();
      }
      for (const w of this.watchers) w();
    }
    this.t = end;
  }
  /** The device sleeps: time passes and nothing runs. */
  sleep(ms: number) {
    this.t += ms;
  }
  tell(m: ToMonitor) {
    (globalThis as unknown as { onmessage: (e: { data: unknown }) => void }).onmessage({ data: m });
    for (const w of this.watchers) w();
  }
  get watch(): Watch {
    return this.said.at(-1)!.m.watch;
  }
  get live(): Sock[] {
    return this.socks.filter((s) => s.state <= 1);
  }
  /** Drops with times since the start. */
  get drops() {
    return this.watch.drops.map((d) => ({ ...d, start: d.start - this.from, end: d.end - this.from }));
  }
}

async function inWorld<R>(o: Options, f: (w: World) => R): Promise<R> {
  const w = new World(o);
  try {
    await import(`../../web/monitor.worker.ts?hostile=${++copies}`);
    return f(w);
  } finally {
    w.restore();
  }
}
const hostile = (name: string, o: Options, f: (w: World) => void) => test(name, () => inWorld(o, f));

/** Always the same numbers for the same seed (mulberry32). */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- What the server sends ---

test("whatever an answer contains, it counts once and none of it reaches the page", async () => {
  const evil = "<img src=x onerror=alert(1)>\u202e\ud800";
  for (const [name, payload] of Object.entries({
    html: evil, json: '{"watch":{"pings":999,"drops":[]},"failed":true}', huge: "x".repeat(5_000_000),
    empty: "", nothing: null, NaN: NaN, "a throwing object": { get watch() { throw new Error("read it"); } }, "a command": "stop",
  })) {
    await inWorld({ payload }, (w) => {
      w.run(20_100);
      assert.ok(w.asked >= 10, name);
      assert.equal(w.watch.pings, w.asked, name);
      assert.equal(w.watch.usual, 20, name);
      assert.deepEqual([...new Set(w.said.flatMap(({ m }) => Object.keys(m)))], ["watch"], name);
      assert.deepEqual(Object.keys(w.watch).sort(), ["drops", "end", "paused", "pings", "start", "usual"], name);
    });
  }
});

hostile("a hundred answers to one question count as one", { replies: () => Array(100).fill(20) }, (w) => {
  w.run(9000);
  assert.ok(w.asked >= 4);
  assert.equal(w.watch.pings, w.asked);
  assert.equal(w.watch.usual, 20);
  assert.deepEqual(w.drops, []);
});

hostile("extra answers between questions don't bring the next question forward or put it off", { replies: () => [20, 400, 900, 1700] }, (w) => {
  w.run(30_000);
  const at = w.socks[0]!.sent.map((s) => s.at).slice(1);
  assert.deepEqual(at.slice(1).map((t, i) => t - at[i]!), Array(at.length - 1).fill(2000));
  assert.ok(at.length >= 14, `${at.length} questions`);
});

hostile("an answer that was still on its way when a pause began isn't counted", {}, (w) => {
  w.run(4268); // asked at 4250, answer due at 4270
  const before = w.watch.pings;
  // Some browsers may still hand over what had arrived before the close.
  const line = w.socks[0]!;
  w.tell("pause");
  line.state = 1;
  w.run(1000);
  assert.equal(w.delivered, before + 1, "the late answer arrived");
  assert.equal(w.watch.pings, before);
  assert.deepEqual(w.said.filter((s) => s.at > 4268), []);
});

// --- The edges of late ---

const slowOnce = (ms: number, usual = 20): Options => ({ replies: (n) => [n === 8 ? ms : usual] });
hostile("100 ms above the usual ping is not yet a lag spike", slowOnce(120), (w) => {
  w.run(30_000);
  assert.deepEqual(w.drops, []);
});
hostile("101 ms above the usual ping is a lag spike, timed from question to answer", slowOnce(121), (w) => {
  w.run(30_000);
  const at = w.socks[0]!.sent[8]!.at;
  assert.deepEqual(w.drops, [{ kind: "spike", start: at, end: at + 121, worst: 121 }]);
});
hostile("an answer after 999 ms is lag, not a dropout", slowOnce(999), (w) => {
  w.run(30_000);
  const at = w.socks[0]!.sent[8]!.at;
  assert.deepEqual(w.drops, [{ kind: "spike", start: at, end: at + 999, worst: 999 }]);
  assert.equal(w.socks.length, 1, "no second connection was needed");
});
hostile("an answer after exactly a second is a dropout, and doesn't change the usual ping", slowOnce(1000), (w) => {
  w.run(30_000);
  const [heard, at] = [w.socks[0]!.sent[7]!.at + 20, w.socks[0]!.sent[8]!.at];
  assert.deepEqual(w.drops, [{ kind: "dropout", start: Math.round((heard + at) / 2), end: at + 1000 }]);
  assert.equal(w.watch.usual, 20);
});
hostile("a very slow first answer isn't called a spike, as nothing is usual yet", { replies: (n) => [n === 0 ? 900 : 20] }, (w) => {
  w.run(20_000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.usual, 20);
});
hostile("a clock that only shows tenths of a second makes no trouble up", { grain: 100, replies: (n) => [(n * 37) % 90] }, (w) => {
  w.run(120_000);
  assert.deepEqual(w.drops, []);
  assert.ok(w.watch.pings >= 58, `${w.watch.pings} pings`);
  assert.ok([0, 50, 100].includes(w.watch.usual), `usual ${w.watch.usual}`);
});

// --- Connections that misbehave ---

hostile("a server that refuses is tried three times, then reported once", { handshake: () => "refuse" }, (w) => {
  w.run(10 * 60_000);
  assert.equal(w.socks.length, 3);
  assert.deepEqual(w.said.filter((s) => s.m.failed).map((s) => s.m.failed), [true]);
  assert.equal(w.said.at(-1)!.m.failed, true, "nothing is said after it");
  assert.equal(w.watch.pings, 0);
  assert.deepEqual(w.watch.drops, []);
  assert.equal(w.timers.size, 0);
});
hostile("a server that never answers gets five seconds each time, then it is reported", { handshake: () => null }, (w) => {
  w.run(10 * 60_000);
  assert.equal(w.socks.length, 3);
  for (const s of w.socks) assert.ok(s.closedAt - s.made > 5000 && s.closedAt - s.made <= 5250, `connection ${s.i} got ${s.closedAt - s.made} ms`);
  assert.equal(w.said.at(-1)!.m.failed, true);
  assert.ok(w.said.at(-1)!.at <= 17_000, `reported after ${w.said.at(-1)!.at} ms`);
  assert.equal(w.live.length, 0);
});
hostile("a third try that works is not a failure", { handshake: (i) => (i < 2 ? "refuse" : 20) }, (w) => {
  w.run(30_000);
  assert.ok(w.said.every((s) => !s.m.failed));
  assert.equal(w.socks.length, 3);
  assert.equal(w.watch.pings, w.asked);
});
hostile("once it has worked, no outage however long is called a failure to connect", { handshake: (_, at) => (at > 5000 ? "refuse" : 20) }, (w) => {
  w.run(6000);
  w.socks[0]!.drop();
  w.run(HOUR);
  assert.ok(w.said.every((s) => !s.m.failed));
  assert.equal(w.timers.size, 1);
  assert.ok(w.watch.since! >= T + 4000 && w.watch.since! <= T + 6250, `since ${w.watch.since! - T}`);
  w.net.handshake = () => 20;
  w.run(5000);
  assert.equal(w.drops.length, 1);
  assert.ok(w.drops[0]!.end - w.t <= 0 && w.drops[0]!.end > 6000 + HOUR, `ended at ${w.drops[0]!.end}`);
  assert.equal(w.watch.since, undefined);
});
hostile("a server that accepts and hangs up at once is one dropout, not hundreds", {
  replies: (_, at) => (at > 10_000 && at < 70_000 ? [] : [20]),
}, (w) => {
  w.run(10_100);
  w.watchers.push(() => { if (w.t < 70_000) for (const s of w.live) if (s.state === 1) s.drop(); });
  w.run(80_000);
  assert.equal(w.drops.length, 1);
  const [d] = w.drops;
  assert.ok(d!.start >= 8000 && d!.start <= 12_300, `started ${d!.start}`);
  assert.ok(d!.end >= 70_000 && d!.end <= 72_000, `ended ${d!.end}`);
  assert.ok(w.socks.length <= 85, `${w.socks.length} connections in a minute`);
});
hostile("a server that hangs up after every answer looks like no dropout", { after: (s) => s.drop() }, (w) => {
  w.run(120_000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.usual, 20);
  assert.ok(w.watch.pings >= 55, `${w.watch.pings} pings`);
});
hostile("a connection cut in the middle of a question is replaced within a second, without a dropout", {
  replies: (n) => (n === 5 ? [] : [20]),
}, (w) => {
  w.run(8250);
  assert.equal(w.asked, 6);
  w.socks[0]!.drop();
  w.run(20_000);
  assert.equal(w.socks.length, 2);
  assert.ok(w.socks[1]!.made - 8250 <= 500, `after ${w.socks[1]!.made - 8250} ms`);
  assert.deepEqual(w.drops, []);
});
hostile("connections that open and then say nothing never pile up", { replies: () => [] }, (w) => {
  let most = 0;
  w.watchers.push(() => (most = Math.max(most, w.live.length)));
  w.run(10 * 60_000);
  assert.ok(most <= 3, `${most} at once`); // the server allows a household 16
  assert.ok(w.socks.length > 100, "it keeps trying");
  assert.equal(w.watch.pings, 0);
  assert.ok(w.said.every((s) => !s.m.failed), "it did connect");
});
hostile("when an old silent connection answers first, the newer ones are closed", {
  replies: (n) => (n === 5 ? [3000] : n > 5 && n < 9 ? [] : [20]),
}, (w) => {
  w.run(8250 + 3010);
  assert.ok(w.socks.length >= 2);
  assert.deepEqual(w.live.map((s) => s.i), [0]);
  assert.equal(w.drops.length, 1);
  assert.equal(w.drops[0]!.end, 8250 + 3000);
});
const oldLineDies = (handshake: number, rtt: number): Options => ({
  // The first connection goes dead for good at its sixth question, as when Wi-Fi changes to mobile data.
  handshake: (i) => (i === 0 ? 20 : handshake), replies: (_, __, s) => (s.i === 0 && s.sent.length > 5 ? [] : [rtt]),
});
hostile("after a dropout, a link whose handshake takes 4 seconds still gets through", oldLineDies(4100, 20), (w) => {
  w.run(60_000);
  assert.equal(w.drops.length, 1);
  assert.equal(w.watch.since, undefined);
  assert.ok(w.drops[0]!.end < 25_000, `ended ${w.drops[0]!.end}`);
});
hostile("after a dropout, a link with a ping of 300 ms gets through too", oldLineDies(900, 300), (w) => {
  w.run(10 * 60_000);
  assert.equal(w.watch.since, undefined, `still no answer after ${w.socks.length} connections, of which ${w.socks.filter((s) => s.sent.length).length} opened`);
  assert.equal(w.drops.length, 1);
  assert.ok(w.drops[0]!.end < 15_000, `ended ${w.drops[0]!.end}`);
});

test("only the scheme of the address changes, whatever the host is called", async () => {
  for (const [origin, want] of [
    ["https://http.example", "wss://http.example/api/monitor"],
    ["http://https-http.example:8080", "ws://https-http.example:8080/api/monitor"],
    ["http://[::1]:3000", "ws://[::1]:3000/api/monitor"],
    ["https://xn--bcher-kva.example", "wss://xn--bcher-kva.example/api/monitor"],
  ]) await inWorld({ origin }, (w) => assert.equal(w.socks[0]!.url, want, origin));
});
hostile("every question is one byte, all the server needs and well under what it cuts off", {}, (w) => {
  w.run(10_000);
  for (const s of w.socks[0]!.sent) assert.deepEqual(s.data, new Uint8Array([0]), `at ${s.at}`);
});

// --- Commands at bad moments ---

hostile("resume without a pause does nothing, however often", {}, (w) => {
  w.run(4260);
  const said = w.said.length;
  for (let i = 0; i < 100; i++) w.tell("resume");
  assert.equal(w.said.length, said);
  w.run(10_000);
  assert.equal(w.watch.paused, 0);
  assert.equal(w.socks.length, 1);
});
hostile("a second pause doesn't change how long the pause was", {}, (w) => {
  w.run(10_000);
  w.tell("pause");
  w.run(7000);
  w.tell("pause");
  w.run(5000);
  w.tell("resume");
  assert.equal(w.watch.paused, 12_000);
  assert.equal(w.watch.end, T + 22_000);
});
hostile("switching pause on and off a thousand times doesn't flood the server or invent anything", {}, (w) => {
  w.run(5000);
  for (let i = 0; i < 1000; i++) {
    w.tell("pause");
    w.tell("resume");
    w.run(10);
  }
  assert.ok(w.socks.length <= 15, `${w.socks.length} connections in 10 s`);
  w.run(10_000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.paused, 0);
  assert.equal(w.live.length, 1);
});
hostile("a pause before the first connection opens is neither a failure nor a dropout", { handshake: () => 300 }, (w) => {
  w.run(100);
  w.tell("pause");
  w.run(60_000);
  assert.equal(w.live.length, 0);
  w.tell("resume");
  w.run(20_000);
  assert.ok(w.said.every((s) => !s.m.failed));
  assert.equal(w.watch.paused, 60_000);
  assert.deepEqual(w.drops, []);
  assert.ok(w.watch.pings >= 9, `${w.watch.pings} pings`);
});
hostile("a pause during a dropout ends it there", { replies: (n) => (n < 5 ? [20] : []) }, (w) => {
  w.run(14_100);
  const { since } = w.watch;
  w.tell("pause");
  assert.deepEqual(w.watch.drops, [{ kind: "dropout", start: since, end: T + 14_100 }]);
  assert.equal(w.watch.since, undefined);
  w.net.replies = () => [20];
  w.run(30_000);
  w.tell("resume");
  w.run(20_000);
  assert.equal(w.drops.length, 1);
});
hostile("the last words after stop include the dropout under way, and then it is silent for good", { replies: (n) => (n < 5 ? [20] : []) }, (w) => {
  w.run(20_100);
  w.tell("stop");
  const said = w.said.length;
  const made = w.socks.length;
  assert.equal(w.watch.end, T + 20_100);
  assert.deepEqual(w.drops.map((d) => [d.kind, d.end]), [["dropout", 20_100]]);
  w.run(HOUR);
  assert.equal(w.said.length, said);
  assert.equal(w.socks.length, made);
  assert.equal(w.live.length, 0);
  assert.equal(w.timers.size, 0);
});
hostile("stopping during a pause doesn't count the pause as watched", {}, (w) => {
  w.run(10_000);
  w.tell("pause");
  w.run(60_000);
  w.tell("stop");
  assert.equal(w.watch.end - w.watch.start - w.watch.paused, 10_000);
});

// --- Clocks and sleep ---

hostile("timers that come only every 10 seconds aren't sleep", {}, (w) => {
  w.run(5000);
  for (const t of w.timers.values()) t.every = 10_000;
  w.run(100_000);
  assert.equal(w.watch.paused, 0);
  assert.deepEqual(w.drops, []);
  assert.equal(w.socks.length, 1);
});
hostile("a night asleep is time not watched, and gets a new connection", {}, (w) => {
  w.run(10_100);
  w.sleep(8 * HOUR);
  w.run(10_000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.socks.length, 2);
  assert.ok(w.socks[0]!.closedAt >= 8 * HOUR);
  assert.ok(Math.abs(w.watch.paused - 8 * HOUR) <= 1000, `paused ${w.watch.paused}`);
});
hostile("an answer that waited through the device's sleep isn't an hour's dropout", {}, (w) => {
  w.run(8260); // asked at 8250, answer due at 8270
  assert.equal(w.asked, 6);
  w.sleep(HOUR);
  w.run(10_000); // on waking, the answer comes before the timer
  assert.deepEqual(w.drops, []);
});
hostile("setting the clock back an hour doesn't stop the watching", {}, (w) => {
  w.run(30_100);
  const asked = w.asked;
  w.shift = -HOUR;
  w.run(60_000);
  assert.ok(w.asked - asked >= 28, `${w.asked - asked} questions in the next minute`);
});
hostile("setting the clock back doesn't make a watch that is thrown away when saved", {}, (w) => {
  w.run(30_100);
  w.shift = -HOUR;
  w.run(5000);
  w.tell("stop");
  assert.ok(w.watch.end >= w.watch.start, `ends ${w.watch.start - w.watch.end} ms before it starts`);
  assert.equal(cleanWatches(packWatches([w.watch])).length, 1);
});
test("a clock that is decades wrong works like any other", async () => {
  for (const now of [86_400_000, 253_402_300_800_000]) await inWorld({ now }, (w) => { // 2 January 1970, and the year 10000
    w.run(20_100);
    w.tell("stop");
    assert.deepEqual({ ...w.watch }, { start: now, end: now + 20_100, pings: w.asked, usual: 20, paused: 0, drops: [] }, String(now));
  });
});

// --- "Online" can lie ---

hostile("only the dropout during which the device was offline is marked so", {
  replies: (_, at) => ((at > 10_000 && at < 20_000) || (at > 40_000 && at < 50_000) ? [] : [20]),
}, (w) => {
  w.run(12_000);
  w.online = false;
  w.run(1000);
  w.online = true;
  w.run(60_000);
  assert.deepEqual(w.drops.map((d) => [d.kind, d.offline]), [["dropout", true], ["dropout", undefined]]);
});

// --- Things that hold in any weather ---

interface Trip { seed: number; said: Said[]; socks: Sock[]; most: number; noise: string[]; paused: number; stopped: number; saidAtStop: number; delivered: number }
let trips: Promise<Trip[]> | undefined;
/** Two minutes each of random delays, losses, refusals, hang-ups, sleeps and commands. */
const weather = () => (trips ??= (async () => {
  const all: Trip[] = [];
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed);
    const bad = r() * 0.6;
    const o: Options = {
      handshake: (i) => (i > 0 && r() < bad ? (r() < 0.5 ? "refuse" : null) : Math.floor(r() * 2000)),
      replies: () => (r() < bad ? [] : Array.from({ length: 1 + Math.floor(r() * 3) }, () => Math.floor(r() ** 4 * 4000))),
    };
    all.push(await inWorld(o, (w) => {
      const trip: Trip = { seed, said: w.said, socks: w.socks, most: 0, noise: [], paused: 0, stopped: 0, saidAtStop: 0, delivered: 0 };
      let quiet = false;
      w.watchers.push(() => {
        trip.most = Math.max(trip.most, w.live.length);
        if (quiet && w.live.length) trip.noise.push(`seed ${seed}: ${w.live.length} connections at ${w.t}`);
      });
      while (w.t < 120_000) {
        const from = w.t;
        const what = r();
        if (what < 0.15) {
          quiet = true;
          w.tell("pause");
          w.run(Math.floor(r() * 9000));
          quiet = false;
          w.tell("resume");
          trip.paused += w.t - from;
        } else if (what < 0.25) w.live[0]?.drop();
        else if (what < 0.3) w.online = !w.online;
        else if (what < 0.33) {
          // Without a connection, as an answer under way has a test of its own above.
          for (const s of w.live) s.drop();
          w.sleep(11_000 + Math.floor(r() * 50_000));
        }
        w.run(Math.floor(r() * 8000));
      }
      w.tell("stop");
      trip.stopped = w.t;
      trip.saidAtStop = w.said.length;
      trip.delivered = w.delivered;
      w.run(20_000);
      return trip;
    }));
  }
  return all;
})());

test("random networks: events lie between the start and now, in order, and don't overlap", async () => {
  let events = 0;
  for (const { seed, said } of await weather()) for (const { at, m: { watch: w } } of said) {
    let last = w.start;
    for (const d of w.drops) {
      events++;
      assert.ok(last <= d.start && d.start <= d.end && d.end <= T + at, `seed ${seed} at ${at}: ${JSON.stringify(d)} after ${last}`);
      last = d.end;
    }
  }
  assert.ok(events > 1000, `only ${events} events were checked`);
});
test("random networks: from report to report the watch only grows, and never counts more than was answered", async () => {
  for (const { seed, said, delivered } of await weather()) {
    for (const [i, { at, m: { watch: b } }] of said.entries()) {
      const a = said[Math.max(0, i - 1)]!.m.watch;
      assert.ok(b.start === T && b.end >= a.end && b.pings >= a.pings && b.paused >= a.paused && b.drops.length >= a.drops.length, `seed ${seed} at ${at}`);
      assert.ok(b.paused <= b.end - b.start, `seed ${seed} at ${at}: paused ${b.paused} of ${b.end - b.start}`);
    }
    assert.ok(said.at(-1)!.m.watch.pings <= delivered, `seed ${seed}`);
  }
});
test("random networks: every report survives being saved and read back unchanged", async () => {
  for (const { seed, said } of await weather()) for (const { at, m: { watch } } of said) {
    assert.deepEqual(cleanWatches(JSON.parse(JSON.stringify(packWatches([watch])))), [cutOff(watch)], `seed ${seed} at ${at}`);
  }
});
test("random networks: the server never sees more than its limits allow", async () => {
  for (const { seed, socks, most } of await weather()) {
    assert.ok(most <= 3, `seed ${seed}: ${most} connections at once`);
    for (const s of socks) {
      const next = socks[s.i + 1];
      if (next) assert.ok(next.made - s.made > 750, `seed ${seed}: connections ${s.i} and ${s.i + 1} came ${next.made - s.made} ms apart`);
      // The server hangs up above 20 and 2 more each second (server/watch.go).
      for (const [n, q] of s.sent.entries()) assert.ok(n + 1 <= 20 + (2 * (q.at - s.made)) / 1000, `seed ${seed}: question ${n + 1} after ${q.at - s.made} ms`);
    }
  }
});
test("random networks: no connection is open during a pause, or any sign of life after stop", async () => {
  for (const { seed, said, socks, noise, stopped, saidAtStop } of await weather()) {
    assert.deepEqual(noise, [], `seed ${seed}`);
    assert.equal(said.length, saidAtStop, `seed ${seed}: spoke after stop`);
    assert.ok(socks.every((s) => s.made <= stopped && s.closedAt >= 0 && s.closedAt <= stopped), `seed ${seed}: a connection outlived the stop`);
  }
});
test("random pauses without sleep add up to the millisecond", async () => {
  for (let seed = 1; seed <= 30; seed++) await inWorld({}, (w) => {
    const r = random(seed);
    let paused = 0;
    for (let i = 0; i < 12; i++) {
      w.run(Math.floor(r() * 6000));
      w.tell("pause");
      const ms = Math.floor(r() ** 3 * HOUR); // also longer than what counts as sleep
      w.run(ms);
      paused += ms;
      w.tell("resume");
    }
    w.tell("stop");
    assert.equal(w.watch.paused, paused, `seed ${seed}`);
    assert.equal(w.watch.end, T + w.t, `seed ${seed}`);
    assert.deepEqual(w.drops, [], `seed ${seed}`);
  });
});
test("random outages: each is found once, on time, and nothing else is", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = random(seed);
    const cuts: [number, number][] = [];
    for (let t = 5000; cuts.length < 5;) {
      const from = t + 12_000 + Math.floor(r() * 10_000);
      t = from + 3500 + Math.floor(r() * 2500);
      cuts.push([from, t]);
    }
    const dead = (at: number) => cuts.some(([a, b]) => at >= a && at < b);
    const o: Options = { handshake: (_, at) => (dead(at) ? null : 10 + Math.floor(r() * 80)), replies: (_, at) => (dead(at) ? [] : [5 + Math.floor(r() * 90)]) };
    await inWorld(o, (w) => {
      w.run(cuts.at(-1)![1] + 15_000);
      const about = `seed ${seed}: cuts ${JSON.stringify(cuts)}, found ${JSON.stringify(w.drops)}`;
      assert.deepEqual(w.drops.map((d) => d.kind), cuts.map(() => "dropout"), about);
      for (const [i, [a, b]] of cuts.entries()) {
        const d = w.drops[i]!;
        assert.ok(Math.abs(d.start - a) <= 2000, `start of cut ${i}, ${about}`);
        // A try from just before the end gets 1.5 s, and the next needs a moment.
        assert.ok(d.end >= b && d.end - b <= 2500, `end of cut ${i}, ${about}`);
      }
    });
  }
});
