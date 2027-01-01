// The monitor's worker against a made-up network and clock: things that happen twice,
// late, at once, or while the device sleeps.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import type { FromMonitor, ToMonitor } from "../../web/monitor.worker.ts";

const T = Date.UTC(2026, 0, 15, 12);
const HOUR = 3_600_000;
/** Where a dropout begins if the line goes dead at 10 s: the last reply came at 8.27 s,
 * the first lost ping left at 10.25 s, and it broke halfway between. */
const BROKE = 9260;

interface Task { at: number; run: () => void }

/** One browser worker. Times are in ms since it started. */
class World {
  time = 0; // never jumps
  shift = 0; // how wrong the wall clock is
  tasks: Task[] = [];
  timer: { run: () => void; every: number; next: number } | undefined;
  sockets: Socket[] = [];
  posts: { at: number; m: FromMonitor }[] = [];
  asks: number[] = [];
  online = true;
  /** What happens to new connections. */
  door: "open" | "refuse" | "hang" = "open";
  /** Connections look fine, but nothing gets through. */
  lost = false;
  connect = 40;
  rtt = 20;

  later(ms: number, run: () => void): void {
    this.tasks.push({ at: this.time + ms, run });
  }
  private overdue(until: number): Task | undefined {
    let first: Task | undefined;
    for (const t of this.tasks) if (t.at <= until && (!first || t.at < first.at)) first = t;
    return first;
  }
  /** Runs `ms` of normal life; `each` is called after everything that happens. */
  run(ms: number, each?: () => void): void {
    const until = this.time + ms;
    for (;;) {
      const task = this.overdue(until);
      const tick = this.timer && this.timer.next <= until ? this.timer : undefined;
      if (tick && (!task || tick.next < task.at)) {
        this.time = Math.max(this.time, tick.next);
        tick.next = this.time + tick.every;
        tick.run();
      } else if (task) {
        this.tasks.splice(this.tasks.indexOf(task), 1);
        this.time = Math.max(this.time, task.at);
        task.run();
      } else break;
      each?.();
    }
    this.time = until;
  }
  /** The device sleeps. What is waiting afterwards runs in either order. */
  sleep(ms: number, first: "timer" | "network" | "neither" = "timer"): void {
    this.time += ms;
    if (first === "network") for (let t; (t = this.overdue(this.time)); ) {
      this.tasks.splice(this.tasks.indexOf(t), 1);
      t.run();
    }
    if (first !== "neither" && this.timer) {
      this.timer.next = this.time + this.timer.every;
      this.timer.run();
    }
  }
  tell(m: ToMonitor): void {
    (globalThis as unknown as { onmessage: (e: unknown) => void }).onmessage({ data: m });
  }
  /** The server or its proxy closes everything, with this code. */
  kill(code?: number): void {
    for (const s of this.live) s.die(code);
  }
  get live(): Socket[] {
    return this.sockets.filter((s) => s.readyState < 2);
  }
  get watch(): Watch {
    return this.posts.at(-1)!.m.watch;
  }
  /** Dropouts and spikes with times since the start. */
  get drops(): Drop[] {
    return this.watch.drops.map((d) => ({ ...d, start: d.start - T, end: d.end - T }));
  }
}

let world: World;

class Socket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  url: string;
  made: number;
  closed = NaN;
  sent = 0;
  w: World;
  constructor(url: string | URL) {
    const w = (this.w = world);
    this.url = String(url);
    this.made = w.time;
    w.sockets.push(this);
    if (w.door === "open") w.later(w.connect, () => {
      if (this.readyState) return;
      this.readyState = 1;
      this.onopen?.();
    });
    else if (w.door === "refuse") w.later(w.connect, () => this.die());
  }
  send(): void {
    if (this.readyState === 0) throw new DOMException("Still connecting", "InvalidStateError");
    if (this.readyState !== 1) return;
    this.sent++;
    this.w.asks.push(this.w.time);
    if (!this.w.lost) this.w.later(this.w.rtt, () => this.reply());
  }
  reply(): void {
    if (this.readyState === 1) this.onmessage?.({ data: new ArrayBuffer(1) });
  }
  close(): void {
    if (this.readyState > 1) return;
    this.readyState = 2;
    this.closed = this.w.time;
    this.w.later(0, () => this.gone());
  }
  die(code?: number): void {
    if (this.readyState > 1) return;
    this.closed = this.w.time;
    this.gone(code);
  }
  gone(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

// Asking why a connection was refused. Nothing here may reach a real network.
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
let copies = 0;
async function start(t: TestContext, set: Partial<World> = {}): Promise<World> {
  const w = (world = Object.assign(new World(), set));
  const stubs: Record<string, unknown> = {
    WebSocket: Socket,
    location: { origin: "https://speed.example" },
    navigator: { get onLine() { return w.online; } },
    postMessage: (m: FromMonitor) => w.posts.push({ at: w.time, m: structuredClone(m) }),
    onmessage: null,
    setInterval: (run: () => void, every: number) => {
      assert.equal(w.timer, undefined, "a second timer was started");
      w.timer = { run, every, next: w.time + every };
      return 77;
    },
    clearInterval: (id: unknown) => {
      if (id === 77) w.timer = undefined;
    },
  };
  const before = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const { now } = Date;
  const monotonic = Object.getOwnPropertyDescriptor(performance, "now");
  t.after(() => {
    Date.now = now;
    if (monotonic) Object.defineProperty(performance, "now", monotonic);
    else delete (performance as { now?: unknown }).now;
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, writable: true, configurable: true });
  Date.now = () => T + w.time + w.shift;
  Object.defineProperty(performance, "now", { value: () => w.time, writable: true, configurable: true });
  await import(`../../web/monitor.worker.ts?sequence=${++copies}`);
  return w;
}
/** Ten good seconds: replies at 0.06, 0.27, 2.27, 4.27, 6.27 and 8.27 s. */
async function settled(t: TestContext): Promise<World> {
  const w = await start(t);
  w.run(10_000);
  assert.deepEqual([w.watch.pings, w.drops, w.live.length], [6, [], 1], "ten good seconds");
  return w;
}
function between(got: number, low: number, high: number, what: string): void {
  assert.ok(got >= low && got <= high, `${what}: ${got} is not within ${low} to ${high}`);
}

// Starting

test("asks once on opening, and then every 2 seconds", async (t) => {
  const w = await start(t);
  w.run(10_300);
  assert.equal(w.asks[0], 40, "first question, as soon as it opens");
  const gaps = w.asks.slice(2).map((at, i) => at - w.asks[i + 1]!);
  assert.deepEqual(gaps, [2000, 2000, 2000, 2000, 2000]);
});

test("a server that refuses three times is reported once, and then left alone", async (t) => {
  const w = await start(t, { door: "refuse" });
  w.run(60_000);
  const failed = w.posts.filter((p) => p.m.failed);
  assert.equal(failed.length, 1, "failures reported");
  assert.equal(w.posts.at(-1), failed[0], "the failure is the last word");
  assert.equal(w.sockets.length, 3, "connections tried");
  assert.equal(w.timer, undefined, "the timer is cleared");
  between(failed[0]!.at, 1500, 3000, "time of the report");
});

test("a server that never answers gets 5 seconds for each of three tries", async (t) => {
  const w = await start(t, { door: "hang" });
  w.run(60_000);
  assert.equal(w.sockets.length, 3, "connections tried");
  for (const [i, s] of w.sockets.entries()) between(s.closed - s.made, 5000, 5250, `patience with try ${i + 1}`);
  assert.equal(w.posts.filter((p) => p.m.failed).length, 1, "failures reported");
  assert.equal(w.live.length, 0, "connections left behind");
});

test("a link that needs 4.5 seconds to connect gets there on the first try", async (t) => {
  const w = await start(t, { connect: 4500 });
  w.run(9000);
  assert.equal(w.sockets.length, 1, "connections tried");
  assert.equal(w.live.length, 1, "connections open");
  between(w.watch.pings, 2, 4, "answers");
});

test("once connected, ten minutes without the server is a dropout and never a failure", async (t) => {
  const w = await settled(t);
  w.kill();
  w.door = "refuse";
  w.run(600_000);
  assert.deepEqual(w.posts.filter((p) => p.m.failed), []);
  assert.equal(w.watch.since, T + BROKE);
  w.door = "open";
  w.run(5000);
  assert.equal(w.drops.length, 1);
  assert.equal(w.drops[0]!.start, BROKE);
  between(w.drops[0]!.end, 610_000, 612_000, "end of the dropout");
});

test("a server that says it stops and is back soon isn't a dropout", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  w.kill(1001);
  assert.equal(w.posts.at(-1)!.m.restarting, true, "said at once");
  w.run(20_000);
  assert.equal(w.watch.since, undefined);
  w.door = "open";
  w.run(5000);
  assert.deepEqual([w.drops, w.posts.at(-1)!.m.restarting], [[], undefined]);
  between(w.watch.paused, 20_000, 22_000, "time not watched");
  assert.equal(w.live.length, 1, "connections open");
});

test("a server that says it stops and stays away for longer than a minute is a dropout from then on", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  w.kill(1001);
  w.run(100_000);
  w.door = "open";
  w.run(5000);
  assert.equal(w.drops.length, 1);
  between(w.drops[0]!.start, 69_000, 72_000, "start of the dropout");
  between(w.drops[0]!.end, 110_000, 112_000, "end of the dropout");
  between(w.watch.paused, 59_000, 61_000, "time not watched");
});

test("an outage soon after a restart of the site counts", async (t) => {
  const w = await settled(t);
  w.kill(1001);
  w.run(5000);
  assert.deepEqual(w.drops, []);
  w.lost = true;
  w.run(10_000);
  w.lost = false;
  w.run(5000);
  assert.equal(w.drops.length, 1);
  between(w.drops[0]!.end - w.drops[0]!.start, 8000, 13_000, "length of the dropout");
});

test("a goodbye while it is paused changes nothing", async (t) => {
  const w = await settled(t);
  w.tell("pause");
  w.kill(1001);
  w.run(10_000);
  w.tell("resume");
  w.run(5000);
  assert.deepEqual(w.drops, []);
  between(w.watch.paused, 9900, 10_100, "time not watched");
});

test("one report for each ping", async (t) => {
  const w = await settled(t);
  const before = w.posts.length;
  w.run(60_000);
  between(w.posts.length - before, 28, 31, "reports in a minute");
});

test("a server that opens and closes at once isn't hammered", async (t) => {
  const w = await start(t, { lost: true });
  w.run(20_000, () => {
    for (const s of w.live) if (s.readyState === 1) s.die();
  });
  between(w.sockets.length, 15, 21, "connections in 20 seconds");
  for (const [i, s] of w.sockets.slice(1).entries()) between(s.made - w.sockets[i]!.made, 751, 1500, `wait before connection ${i + 2}`);
});

// Answers

test("a second answer to the same question counts for nothing", async (t) => {
  const w = await settled(t);
  const posts = w.posts.length;
  w.live[0]!.reply();
  w.live[0]!.reply();
  assert.equal(w.posts.length, posts, "reports sent");
  w.run(2000); // time for one more question, at 10.25 s
  assert.equal(w.watch.pings, 7);
});

test("a steady 900 ms is slow, but no dropout and no reason for a second connection", async (t) => {
  const w = await start(t, { rtt: 900 });
  w.run(30_000);
  assert.deepEqual([w.drops, w.watch.usual, w.sockets.length], [[], 900, 1]);
});

test("one slow answer is a spike as long as that answer took", async (t) => {
  const w = await settled(t);
  w.rtt = 400;
  w.run(1000);
  w.rtt = 20;
  w.run(5000);
  assert.deepEqual(w.drops, [{ kind: "spike", start: 10_250, end: 10_650, worst: 400 }]);
  assert.equal(w.sockets.length, 1);
});

test("a silent connection isn't asked again until it answers", async (t) => {
  const w = await settled(t);
  const [old] = w.live;
  const sent = old!.sent;
  w.lost = true;
  w.run(20_000);
  assert.equal(old!.sent, sent + 1);
});

// Dropouts

test("tries a second connection after one second of silence, and keeps the first", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(1250); // silent for exactly 1 s
  assert.equal(w.sockets.length, 1, "connections after 1 s");
  w.run(250);
  assert.equal(w.sockets.length, 2, "connections after 1.25 s");
  assert.equal(w.sockets[0]!.readyState, 1, "the first is still open");
});

test("if the old connection answers first, its replacement is dropped before it opens", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.connect = 1000;
  w.run(2000);
  const [old, spare] = w.sockets;
  assert.equal(spare!.readyState, 0, "the replacement is still connecting");
  w.lost = false;
  old!.reply();
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 12_000 }]);
  assert.deepEqual(w.live, [old]);
  w.run(10_000);
  assert.equal(w.sockets.length, 2, "connections made in all");
  assert.equal(spare!.sent, 0, "questions on the replacement");
});

test("if the replacement answers first, the old connection is closed and the pings move over", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(1500);
  w.lost = false;
  const [old] = w.sockets;
  const asked = old!.sent;
  w.run(10_000);
  assert.deepEqual(w.live, [w.sockets[1]]);
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 11_560 }]);
  assert.equal(old!.sent, asked);
  assert.equal(w.sockets.length, 2);
});

test("a minute of silence never piles up connections, and the oldest stays", async (t) => {
  const w = await settled(t);
  const [old] = w.live;
  w.lost = true;
  let most = 0;
  w.run(60_000, () => (most = Math.max(most, w.live.length)));
  assert.equal(most, 2);
  assert.equal(old!.readyState, 1);
  old!.reply(); // the answer to a question from a minute ago
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 70_000 }]);
  assert.deepEqual(w.live, [old]);
});

test("a connection that closes and is back within a second isn't a dropout", async (t) => {
  const w = await settled(t);
  w.kill();
  w.run(5000);
  assert.deepEqual([w.drops, w.watch.since, w.sockets.length], [[], undefined, 2]);
  between(w.watch.pings, 8, 10, "answers");
});

test("gives new connections 1.5 seconds four times, and then 5", async (t) => {
  const w = await settled(t);
  w.kill();
  w.door = "hang";
  w.run(25_000);
  const waits = w.sockets.slice(1, 6).map((s) => s.closed - s.made);
  assert.equal(waits.length, 5);
  for (const [i, ms] of waits.entries()) between(ms, i < 4 ? 1500 : 5000, i < 4 ? 1750 : 5250, `patience with try ${i + 1}`);
});

test("is quick again in the next dropout after a long one", async (t) => {
  const w = await settled(t);
  w.kill();
  w.door = "hang";
  w.run(60_000);
  w.door = "open";
  w.run(10_000);
  assert.equal(w.drops.length, 1, "dropouts so far");
  w.kill();
  w.door = "hang";
  const before = w.sockets.length;
  w.run(3000);
  const s = w.sockets[before]!;
  between(s.closed - s.made, 1500, 1750, "patience with the first try");
});

test("only the dropout during which the device was offline says so", async (t) => {
  const w = await settled(t);
  for (const online of [false, true]) {
    w.lost = true;
    w.online = online;
    w.run(6000);
    w.lost = false;
    w.online = true;
    w.run(10_000);
  }
  assert.deepEqual(w.drops.map((d) => [d.kind, d.offline]), [["dropout", true], ["dropout", undefined]]);
});

test("keeps reporting through a silence, always with the same beginning", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(1250);
  const from = w.posts.length;
  w.run(20_000);
  const posts = w.posts.slice(from);
  between(posts.length, 8, 10, "reports in 20 seconds");
  assert.deepEqual([...new Set(posts.map((p) => p.m.watch.since))], [T + BROKE]);
  for (const p of posts) assert.equal(p.m.watch.end, T + p.at, "a report is up to date");
});

// Sleep

test("an hour asleep is time not watched, on a connection that is replaced", async (t) => {
  const w = await settled(t);
  const [old] = w.live;
  w.sleep(HOUR);
  assert.notEqual(old!.readyState, 1, "the old connection is hung up");
  w.run(5000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.paused, HOUR + 60); // and the moment it took to connect
  assert.equal(w.live.length, 1);
});

test("falling asleep with a question on its way, the answer waking first, isn't a dropout", async (t) => {
  const w = await settled(t);
  w.run(255);
  assert.equal(w.asks.at(-1), 10_250);
  w.sleep(HOUR, "network");
  w.run(5000);
  assert.deepEqual(w.drops, []);
});

test("a dropout ends where the device fell asleep", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(5000);
  w.sleep(HOUR);
  w.lost = false;
  w.run(5000);
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 15_000 }]);
  assert.equal(w.watch.since, undefined);
});

test("Wi-Fi that needs 30 seconds after waking isn't a dropout", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  w.sleep(HOUR);
  w.run(30_000);
  assert.equal(w.watch.since, undefined);
  w.door = "open";
  w.run(5000);
  assert.deepEqual(w.drops, []);
  between(w.watch.paused, HOUR + 30_000, HOUR + 32_000, "time not watched");
});

test("still nothing a minute after waking is a dropout from then on", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  w.sleep(HOUR);
  const woke = w.time;
  w.run(59_750);
  assert.equal(w.watch.since, undefined, "within the minute");
  w.run(10_000);
  assert.equal(w.watch.since, T + woke + 60_000);
  assert.equal(w.watch.paused, HOUR + 60_000);
});

for (const [ms, asleep] of [[10_000, false], [10_001, true]] as const) {
  test(`a timer that is ${ms} ms late ${asleep ? "means sleep" : "keeps its connection"}`, async (t) => {
    const w = await settled(t);
    w.sleep(ms);
    w.run(3000);
    assert.equal(w.sockets.length, asleep ? 2 : 1, "connections");
    assert.equal(w.watch.paused, asleep ? ms + 60 : 0, "time not watched");
    assert.deepEqual(w.drops, []);
  });
}

// A clock that is set back

test("keeps asking after the clock is set back an hour", async (t) => {
  const w = await settled(t);
  const before = w.asks.length;
  w.shift = -HOUR;
  w.run(10_000);
  between(w.asks.length - before, 4, 6, "questions in 10 seconds");
});

test("reconnects after the clock is set back an hour", async (t) => {
  const w = await settled(t);
  w.shift = -HOUR;
  w.kill();
  w.run(10_000);
  assert.equal(w.live.length, 1);
});

test("a clock set back during a question doesn't make a ping negative", async (t) => {
  const w = await start(t);
  w.run(45);
  assert.deepEqual(w.asks, [40]);
  w.shift = -HOUR;
  w.run(5000);
  for (const { at, m } of w.posts) between(m.watch.usual, 0, 20, `usual ping reported at ${at} ms`);
});

// Pausing and resuming

test("paused for five minutes: no connection, no question, no report", async (t) => {
  const w = await settled(t);
  w.tell("pause");
  const before = [w.sockets.length, w.asks.length, w.posts.length];
  assert.equal(w.live.length, 0);
  w.run(300_000);
  assert.deepEqual([w.sockets.length, w.asks.length, w.posts.length], before);
});

test("pausing twice is pausing once", async (t) => {
  const w = await settled(t);
  w.tell("pause");
  const first = w.watch;
  w.run(20_000);
  w.tell("pause");
  assert.deepEqual(w.watch, first);
  w.run(20_000);
  w.tell("resume");
  assert.equal(w.watch.paused, 40_000);
});

test("resuming what isn't paused changes nothing", async (t) => {
  const w = await settled(t);
  const posts = w.posts.length;
  w.tell("resume");
  assert.equal(w.posts.length, posts, "reports");
  w.run(5000);
  assert.deepEqual([w.sockets.length, w.watch.paused, w.watch.pings], [1, 0, 9]); // three more, at 10.25, 12.25 and 14.25 s
});

test("pausing half a second into a silence leaves no trace of it", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(750);
  assert.equal(w.asks.at(-1), 10_250);
  w.tell("pause");
  w.lost = false;
  w.run(30_000);
  w.tell("resume");
  w.run(5000);
  assert.deepEqual(w.drops, []);
});

test("a dropout with a pause in the middle becomes two, without the pause", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(5000);
  w.tell("pause");
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 15_000 }]);
  assert.equal(w.watch.since, undefined, "nothing goes on during the pause");
  w.run(60_000);
  w.tell("resume");
  w.run(10_000);
  w.lost = false;
  w.run(5000);
  assert.equal(w.drops.length, 2);
  between(w.drops[1]!.start, 75_000, 75_500, "start of the second");
  between(w.drops[1]!.end, 85_000, 87_000, "end of the second");
});

test("pausing hangs up the silent connection and the one meant to replace it", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.connect = 1000;
  w.run(2000);
  assert.deepEqual(w.live.map((s) => s.readyState), [1, 0]);
  w.tell("pause");
  assert.deepEqual(w.live, []);
  w.run(5000);
  assert.equal(w.sockets.length, 2);
});

test("pausing before the first connection opens, then resuming, still starts", async (t) => {
  const w = await start(t);
  w.run(10);
  w.tell("pause");
  w.run(30_000);
  assert.deepEqual([w.live.length, w.asks.length], [0, 0]);
  w.tell("resume");
  w.run(5000);
  assert.equal(w.live.length, 1);
  between(w.watch.pings, 3, 4, "answers");
  assert.equal(w.watch.paused, 30_000);
});

test("a try that a pause cut short doesn't count as a refusal", async (t) => {
  const w = await start(t, { door: "refuse" });
  w.run(1500);
  w.connect = 1000;
  w.door = "open";
  w.run(600);
  assert.deepEqual(w.live.map((s) => s.readyState), [0], "the third try is under way");
  w.tell("pause");
  w.run(20_000);
  w.tell("resume");
  w.run(5000);
  assert.deepEqual(w.posts.filter((p) => p.m.failed).length, 0, "failures reported");
  assert.equal(w.live.length, 1);
});

test("twenty quick pauses leave one connection and no dropouts", async (t) => {
  const w = await settled(t);
  let most = 0;
  const count = () => (most = Math.max(most, w.live.length));
  for (let i = 0; i < 20; i++) {
    w.tell("pause");
    w.run(100, count);
    w.tell("resume");
    w.run(100, count);
  }
  w.run(5000, count);
  assert.deepEqual([most, w.live.length, w.watch.paused, w.drops], [1, 1, 2000, []]);
});

test("an hour asleep during a pause is counted once", async (t) => {
  const w = await settled(t);
  w.tell("pause");
  w.run(1000);
  w.sleep(HOUR);
  w.tell("resume");
  w.run(5000);
  // And the moment until the first answer, as after any sleep.
  assert.deepEqual([w.watch.paused, w.drops, w.sockets.length], [HOUR + 1310, [], 2]);
});

test("pausing while Wi-Fi is still waking up counts that wait as not watched", async (t) => {
  const w = await settled(t);
  w.door = "hang";
  w.sleep(HOUR);
  w.run(5000);
  w.tell("pause");
  assert.deepEqual([w.watch.paused, w.drops], [HOUR + 5000, []]);
});

// Stopping

test("stopping hangs up, says a last word and is silent for good", async (t) => {
  const w = await settled(t);
  const posts = w.posts.length;
  w.run(100);
  w.tell("stop");
  assert.equal(w.posts.length, posts + 1, "last words");
  assert.equal(w.watch.end, T + 10_100);
  assert.deepEqual([w.timer, w.live], [undefined, []]);
  w.run(60_000);
  assert.deepEqual([w.posts.length, w.sockets.length], [posts + 1, 1]);
});

test("stopping during a dropout keeps it, up to that moment", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(5100);
  w.tell("stop");
  assert.deepEqual(w.drops, [{ kind: "dropout", start: BROKE, end: 15_100 }]);
  assert.equal(w.watch.since, undefined);
});

test("stopping during a speed test doesn't count the pause as watched", async (t) => {
  const w = await settled(t);
  w.tell("pause");
  w.run(60_000);
  w.tell("stop");
  assert.equal(w.watch.end - w.watch.start - w.watch.paused, 10_000, "time watched");
});

test("stopping right after sleep, before any tick, doesn't count the sleep or the lost question", async (t) => {
  const w = await settled(t);
  w.run(255);
  w.sleep(HOUR, "neither");
  w.tell("stop");
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.end - w.watch.start - w.watch.paused, 10_250, "time watched");
});

test("through dropouts, sleep and pauses it stays one watch that only grows", async (t) => {
  const w = await settled(t);
  w.lost = true;
  w.run(5000);
  w.lost = false;
  w.run(5000);
  w.sleep(HOUR);
  w.run(5000);
  w.tell("pause");
  w.run(5000);
  w.tell("resume");
  w.run(5000);
  w.tell("stop");
  // The page replaces the watch that has the same start.
  assert.deepEqual([...new Set(w.posts.map((p) => p.m.watch.start))], [T]);
  for (const key of ["end", "pings", "paused"] as const) {
    const values = w.posts.map((p) => p.m.watch[key]);
    assert.deepEqual(values, values.toSorted((a, b) => a - b), key);
  }
  assert.equal(w.drops.length, 1);
});

test("a site that blocks this network ends the watch, without a dropout or another try", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  const tries = w.sockets.length;
  w.kill(1008);
  assert.equal(w.posts.at(-1)!.m.blocked, true, "said at once");
  const said = w.posts.length;
  w.run(60_000);
  assert.deepEqual([w.posts.length, w.sockets.length, w.live.length, w.drops, w.watch.since], [said, tries, 0, [], undefined]);
});

const BLOCK = () => Promise.resolve(Response.json({ reason: "blocked", retryAfter: 60 }, { status: 403 }));
/** Life in small steps, as the answer to a plain request comes between them. */
async function live(w: World, ms: number): Promise<void> {
  for (let i = 0; i < ms; i += 50) {
    w.run(50);
    await new Promise((r) => setImmediate(r));
  }
}
for (const [how, away] of [["a pause", (w: World) => { w.tell("pause"); w.run(30_000); w.tell("resume"); }], ["sleep", (w: World) => w.sleep(HOUR)]] as const)
  test(`a block that came during ${how} ends the watch without a dropout`, async (t) => {
    const w = await settled(t);
    t.mock.method(globalThis, "fetch", BLOCK);
    w.door = "refuse";
    w.kill();
    away(w);
    await live(w, 10_000);
    assert.equal(w.posts.at(-1)!.m.blocked, true);
    const tries = w.sockets.length;
    assert.ok(tries < 8, `${tries} tries`);
    await live(w, 20_000);
    assert.deepEqual([w.sockets.length, w.drops, w.watch.since], [tries, [], undefined]);
  });
test("an outage that ends in a block is still a dropout", async (t) => {
  const w = await settled(t);
  w.door = "refuse";
  w.kill();
  await live(w, 20_000);
  assert.ok(w.watch.since, "nothing answers");
  t.mock.method(globalThis, "fetch", BLOCK);
  await live(w, 5000);
  assert.equal(w.posts.at(-1)!.m.blocked, true);
  assert.deepEqual(w.drops.map((d) => d.kind), ["dropout"]);
});
test("a server that is only full or restarting isn't taken for a block", async (t) => {
  const w = await settled(t);
  t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response("", { status: 426 })));
  w.door = "refuse";
  w.kill();
  await live(w, 10_000);
  w.door = "open";
  await live(w, 5000);
  assert.ok(!w.posts.some((p) => p.m.blocked));
  assert.deepEqual(w.drops.map((d) => d.kind), ["dropout"]);
});
