// The monitor's worker when something is on its way back: the site after a restart, the Wi-Fi
// after sleep, or a browser that holds new connections back.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { FromMonitor, ToMonitor } from "../../web/monitor.worker.ts";
import { answer, enter, NEW_WALK, type Walk, walkVerdict } from "../../web/walk.ts";

const T = 1_800_000_000_000;
const HOUR = 3_600_000;
let copies = 0;
let w: World;

/** One browser worker with a made-up clock and network. Times are in ms since it started. */
class World {
  now = 0;
  /** Does the site let connections in, and what does it say to a plain request? */
  up = true;
  plain: () => Promise<Response> = () => Promise.reject(new TypeError("no network"));
  /** Firefox: after a refusal, nothing new connects until the delay is over. It grows by half each time. */
  firefox = false;
  delay = 200;
  held = 0;
  sockets: Socket[] = [];
  said: FromMonitor[] = [];
  timer: (() => void) | undefined;
  tasks: { at: number; run: () => void }[] = [];
  later(at: number, run: () => void) { this.tasks.push({ at, run }); }
  /** In small steps, as the answer to a plain request comes between them. */
  async run(until: number) {
    while (this.now < until) {
      this.now += 10;
      for (const t of this.tasks.filter((t) => t.at <= this.now)) {
        this.tasks.splice(this.tasks.indexOf(t), 1);
        t.run();
      }
      if (this.now % 250 === 0) {
        this.timer?.();
        for (let i = 0; i < 5; i++) await null;
        await new Promise((r) => setImmediate(r));
      }
    }
  }
  sleep(ms: number) { this.now += ms; this.timer?.(); }
  tell(data: ToMonitor) { (globalThis as unknown as { onmessage: (e: object) => void }).onmessage({ data }); }
  kill(code: number) { for (const s of this.sockets) if (s.state < 2) s.gone(code); }
  get last() { return this.said.at(-1)!; }
  get drops() { return this.last.watch.drops.map((d) => [d.start - T, d.end - T]); }
}
class Socket {
  state = 0;
  onopen?: () => void;
  onmessage?: () => void;
  onclose?: (e: { code: number }) => void;
  constructor() {
    w.sockets.push(this);
    w.later(Math.max(w.now, w.firefox ? w.held : 0) + 40, () => {
      if (this.state) return;
      if (w.up) {
        this.state = 1;
        this.onopen?.();
      } else {
        w.delay = Math.min(60_000, w.delay * 1.5);
        w.held = w.now + w.delay;
        this.gone(1006);
      }
    });
  }
  send() { w.later(w.now + 20, () => this.state === 1 && w.up && this.onmessage?.()); }
  close() { if (this.state < 2) w.later(w.now, () => this.gone(1006)); this.state = 2; }
  gone(code: number) { this.state = 3; this.onclose?.({ code }); }
}
const WORKS = () => Promise.resolve(new Response("", { status: 426 }));
const PROXY = () => Promise.resolve(new Response("", { status: 502 }));

/** Ten good seconds. */
async function start(t: TestContext, set: Partial<World> = {}) {
  w = Object.assign(new World(), set);
  const stubs: Record<string, unknown> = {
    WebSocket: Socket, location: { origin: "http://localhost" }, navigator: { onLine: true }, onmessage: null,
    postMessage: (m: FromMonitor) => w.said.push(structuredClone(m)),
    fetch: () => w.plain(),
    setInterval: (f: () => void) => ((w.timer = f), 1),
    clearInterval: () => (w.timer = undefined),
  };
  for (const [k, value] of Object.entries(stubs)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    t.after(() => (old ? Object.defineProperty(globalThis, k, old) : Reflect.deleteProperty(globalThis, k)));
  }
  t.mock.method(Date, "now", () => T + w.now);
  await import(`../../web/monitor.worker.ts?solid=${++copies}`);
  await w.run(10_000);
  assert.deepEqual(w.drops, []);
  return w;
}
function near(got: number, want: number, by: number, what: string) {
  assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not about ${want}`);
}
/** A speed test that fails at once, as the site is away. */
async function quickTest() {
  w.tell("pause");
  await w.run(w.now + 300);
  w.tell("resume");
}

test("a speed test during a restart of the site doesn't turn the restart into a dropout", async (t) => {
  await start(t);
  w.up = false;
  w.kill(1001);
  await w.run(14_000);
  await quickTest();
  await w.run(20_000);
  assert.deepEqual([w.last.restarting, w.last.watch.since], [true, undefined]);
  await quickTest(); // and a second one
  await w.run(36_000);
  w.up = true;
  await w.run(45_000);
  assert.deepEqual(w.drops, []);
  near(w.last.watch.paused, 26_000, 1500, "time not watched, each moment once");
});

test("a speed test doesn't give a restart of the site more than its minute", async (t) => {
  await start(t);
  w.up = false;
  w.kill(1001);
  await w.run(40_000);
  await quickTest();
  await w.run(100_000);
  w.up = true;
  await w.run(105_000);
  assert.equal(w.drops.length, 1);
  near(w.drops[0]![0]!, 70_000, 500, "start of the dropout");
});

test("a speed test right after sleep doesn't turn the wait for Wi-Fi into a dropout", async (t) => {
  await start(t);
  w.up = false;
  w.sleep(HOUR);
  await w.run(HOUR + 15_000);
  await quickTest();
  await w.run(HOUR + 40_000);
  assert.equal(w.last.waking, true);
  w.up = true;
  await w.run(HOUR + 50_000);
  assert.deepEqual(w.drops, []);
});

test("Wi-Fi gets a minute after sleep that came during a speed test, too", async (t) => {
  await start(t);
  w.tell("pause");
  await w.run(12_000);
  w.up = false;
  w.sleep(HOUR);
  await w.run(HOUR + 13_000);
  w.tell("resume");
  await w.run(HOUR + 40_000);
  w.up = true;
  await w.run(HOUR + 50_000);
  assert.deepEqual(w.drops, []);
  near(w.last.watch.paused, HOUR + 30_000, 1500, "time not watched");
});

test("a dropout ends when the site answers again, not when Firefox lets a connection through", async (t) => {
  await start(t, { firefox: true, plain: PROXY });
  w.up = false;
  w.kill(1006);
  await w.run(130_000);
  const late = w.held;
  w.up = true;
  w.plain = WORKS;
  await w.run(142_000);
  assert.ok(late > 150_000, `${late}: the browser still holds connections back`);
  assert.deepEqual([w.last.back, w.last.watch.since], [true, undefined]);
  await w.run(late + 10_000);
  assert.equal(w.last.back, undefined);
  assert.equal(w.drops.length, 1);
  near(w.drops[0]![1]!, 134_000, 5000, "end of the dropout");
});

test("a restart of 55 seconds isn't a dropout because Firefox waits longer", async (t) => {
  await start(t, { firefox: true, plain: PROXY });
  w.up = false;
  w.kill(1001);
  await w.run(65_000);
  w.up = true;
  w.plain = WORKS;
  w.held = 90_000;
  await w.run(100_000);
  assert.deepEqual(w.drops, []);
});

test("a site that answers once and is gone again is two dropouts", async (t) => {
  await start(t, { plain: PROXY });
  w.up = false;
  w.kill(1006);
  await w.run(30_000);
  w.plain = WORKS;
  await w.run(34_000);
  w.plain = PROXY;
  await w.run(60_000);
  w.up = true;
  await w.run(65_000);
  assert.equal(w.drops.length, 2);
  near(w.drops[0]![1]!, 32_000, 2000, "end of the first");
  near(w.drops[1]![0]!, 36_000, 2500, "start of the second");
});

test("a network that lets plain requests through but no connections is still noticed", async (t) => {
  await start(t, { plain: WORKS });
  w.up = false;
  w.kill(1006);
  await w.run(200_000);
  assert.ok(w.last.watch.since, "no connection for three minutes");
  near(w.last.watch.since! - T, 75_000, 5000, "counted again after a minute");
});

test("the advice after one bad visit can be followed: both visits belong in one walk", () => {
  const stay = (v: Walk, room: string, from: number, ms: number) => {
    v = enter(v, room, from);
    for (let at = from; at < from + 25_000; at += Math.max(500, ms)) v = answer(v, at, at + ms);
    return v;
  };
  const once = stay(stay(NEW_WALK, "By the router", 0, 10), "Attic", 25_000, 900);
  const note = walkVerdict(once).notes.join(" ");
  assert.match(note, /walk again and visit “Attic” twice in that walk, with another room in between\./);
  // Just that, in a new walk.
  const again = stay(stay(once, "By the router", 50_000, 10), "Attic", 75_000, 900);
  assert.equal(walkVerdict(again).headline, "The Wi-Fi is bad in “Attic”.");
  const two = walkVerdict(stay(once, "Den", 50_000, 900)).notes.join(" ");
  assert.match(two, /visit “Attic” and “Den” twice each in that walk/);
});
