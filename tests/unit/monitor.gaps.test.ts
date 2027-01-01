// The drop monitor's worker after it hung up by itself, against a made-up network and clock.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { cutOff, DropLog, type Watch } from "../../web/drops.ts";

const T = 1_800_000_000_000;
// Asking why a connection was refused. Nothing here may reach a real network.
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
let copies = 0;

interface Sock { made: number; opened: boolean; closed: boolean; onopen?: () => void; onmessage?: () => void; onclose?: (e: { code: number }) => void }

/** A worker whose clock, timer and network do only what a test says. Times are in ms since it started. */
async function start(t: TestContext) {
  let now = 0;
  let timer: (() => void) | undefined;
  const socks: Sock[] = [];
  const said: { watch: Watch; failed?: true; waking?: true }[] = [];
  class Socket implements Sock {
    made = now;
    opened = false;
    closed = false;
    onclose?: (e: { code: number }) => void;
    constructor() { socks.push(this); }
    send() { assert.ok(this.opened && !this.closed); }
    close() { this.closed = true; queueMicrotask(() => this.onclose?.({ code: 1006 })); }
  }
  const stubs: Record<string, unknown> = {
    WebSocket: Socket, location: { origin: "http://localhost" }, navigator: { onLine: true }, onmessage: null,
    postMessage: (m: (typeof said)[number]) => said.push(structuredClone(m)),
    setInterval: (f: () => void) => ((timer = f), 1),
    clearInterval: () => (timer = undefined),
  };
  for (const [k, value] of Object.entries(stubs)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    t.after(() => (old ? Object.defineProperty(globalThis, k, old) : Reflect.deleteProperty(globalThis, k)));
  }
  t.mock.method(Date, "now", () => T + now);
  await import(`../../web/monitor.worker.ts?gaps=${++copies}`);
  return {
    socks, said,
    get last() { return socks.at(-1)!; },
    get failed() { return said.some((m) => m.failed); },
    get drops() { return said.at(-1)!.watch.drops.map((d) => [d.kind, d.start - T, d.end - T]); },
    /** Jumps to a moment; only then the timer fires. */
    async tick(at: number) { now = at; timer?.(); await null; },
    async run(until: number) { while (now < until) await this.tick(Math.min(until, now + 250)); },
    open(at: number) { now = at; this.last.opened = true; this.last.onopen!(); },
    answer(at: number) { now = at; this.last.onmessage!(); },
    async refuse(at: number) { now = at; this.last.close(); await null; },
    async tell(data: string, at: number) { now = at; (globalThis as unknown as { onmessage: (e: object) => void }).onmessage({ data }); await null; },
  };
}
/** Watched for a second, then paused until 31 s; the new connection is begun at 31.25 s. */
async function resumed(t: TestContext) {
  const w = await start(t);
  w.open(10);
  w.answer(50);
  await w.tell("pause", 1000);
  await w.tell("resume", 31_000);
  await w.tick(31_250);
  assert.deepEqual([w.socks.length, w.last.made], [2, 31_250]);
  return w;
}

test("the first connection after a speed test gets 5 seconds, as the very first one does", async (t) => {
  const w = await resumed(t);
  await w.run(36_250);
  assert.equal(w.last.closed, false);
  w.open(36_250);
  w.answer(36_850);
  assert.deepEqual(w.drops, []);
});

test("an internet that went away during a speed test is a dropout from the first try after it", async (t) => {
  for (const how of ["refused", "silent"]) {
    const w = await resumed(t);
    if (how === "refused") await w.refuse(31_300);
    await w.run(40_000);
    assert.equal(w.last.closed, false, how);
    w.open(40_300);
    w.answer(40_340);
    assert.deepEqual(w.drops, [["dropout", 31_250, 40_340]], how);
  }
});

test("a try that sleep cut short doesn't count as a refusal", async (t) => {
  const w = await start(t);
  await w.refuse(5);
  await w.tick(1000);
  await w.refuse(1005);
  await w.tick(2000);
  assert.equal(w.socks.length, 3);
  await w.tick(3_600_000);
  assert.equal(w.failed, false);
  assert.equal(w.socks.length, 4);
  w.open(3_600_040);
  w.answer(3_600_060);
  assert.deepEqual(w.drops, []);
});

test("an answer that waited through sleep is no answer: the connection is replaced", async (t) => {
  const w = await start(t);
  w.open(10);
  w.answer(3_600_000);
  await w.tick(3_600_001);
  assert.deepEqual(w.socks.map((s) => s.closed), [true, false]);
  w.open(3_600_020);
  w.answer(3_600_040);
  const { pings, paused, usual } = w.said.at(-1)!.watch;
  assert.deepEqual([pings, usual, paused, w.drops], [0, 0, 3_600_040, []]);
});

test("after waking, a slow connection is given its time", async (t) => {
  const w = await start(t);
  w.open(10);
  w.answer(50);
  await w.tick(3_600_000);
  await w.run(3_604_000);
  assert.deepEqual(w.socks.map((s) => s.closed), [true, false]);
  w.open(3_604_100);
  w.answer(3_604_700);
  assert.deepEqual(w.drops, []);
});

test("only an answer that waited through sleep says so", () => {
  const log = new DropLog(T);
  assert.equal(log.reply(T + 5, 5), false, "never asked");
  log.ping(T + 10);
  assert.equal(log.reply(T + 30, 20), false);
  log.ping(T + 2000);
  assert.equal(log.reply(T + 3_600_000, 3_598_000), true);
  log.ping(T + 3_600_100);
  assert.equal(log.reply(T + 3_600_120, 20), false, "the first after waking");
});

// Held up: everything here stood still for some seconds, but not long enough to be sleep.

/** Two answers in 40 ms, the last at 290, then a question at 2290. */
async function asked(t: TestContext) {
  const w = await start(t);
  w.open(10);
  w.answer(50);
  await w.tick(250);
  w.answer(290);
  await w.run(2290);
  return w;
}

test("an answer that waited while everything stood still is neither a dropout nor lag", async (t) => {
  for (const first of ["the answer", "the timer"]) {
    const w = await asked(t);
    if (first === "the timer") await w.tick(7290);
    w.answer(7300);
    const { pings, usual, since } = w.said.at(-1)!.watch;
    assert.deepEqual([w.drops, pings, usual, since, w.socks.length], [[], 3, 40, undefined, 1], first);
  }
});

test("a silence that began before everything stood still is a dropout", async (t) => {
  const w = await asked(t);
  await w.run(3600);
  await w.tick(8600);
  await w.tick(8700);
  w.socks[0]!.onmessage!();
  assert.deepEqual(w.drops, [["dropout", 1290, 8700]]);
});

test("a silence that goes on after everything stood still is a dropout too", async (t) => {
  const w = await asked(t);
  await w.tick(7290);
  await w.run(9600);
  assert.equal(w.said.at(-1)!.watch.since, T + 3790);
});

test("a timer that is always late doesn't hide a dropout", async (t) => {
  const w = await asked(t);
  for (const at of [5290, 8290, 11_290]) await w.tick(at);
  assert.notEqual(w.said.at(-1)!.watch.since, undefined);
  assert.ok(w.socks.length > 1, "a fresh connection is tried");
});

test("the page hears that nothing has answered yet after waking", async (t) => {
  const w = await asked(t);
  assert.equal(w.said.at(-1)!.waking, undefined);
  await w.tick(3_600_000);
  assert.equal(w.said.at(-1)!.waking, true);
  w.open(3_600_020);
  w.answer(3_600_040);
  assert.equal(w.said.at(-1)!.waking, undefined);
});

test("a watch that is cut off keeps the dropout it was in", () => {
  const w: Watch = { start: 0, end: 9000, pings: 3, usual: 40, paused: 0, drops: [] };
  assert.deepEqual(cutOff(w), w);
  assert.deepEqual(cutOff({ ...w, since: 2000 }), { ...w, drops: [{ kind: "dropout", start: 2000, end: 9000 }] });
});
