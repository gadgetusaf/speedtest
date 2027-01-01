import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Watch } from "../../web/drops.ts";
import type { FromMonitor, ToMonitor } from "../../web/monitor.worker.ts";

// The worker runs here with a fake clock, network and page. All times are ms since it started.

const T0 = 1_800_000_000_000;
// Asking why a connection was refused. Nothing here may reach a real network.
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
let copies = 0;

/** Events come later, never from inside close(), as in browsers. */
class Socket {
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  url: string;
  made: number;
  sent: { at: number; data: Uint8Array }[] = [];
  opened = false;
  closed = false;
  private world: World;
  constructor(url: string | URL, world: World) {
    this.url = String(url);
    this.world = world;
    this.made = world.now;
  }
  send(data: Uint8Array) {
    assert.ok(this.opened, "sent before the connection was open");
    this.sent.push({ at: this.world.now, data });
    this.world.onsend?.(this);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.world.later(0, () => this.onclose?.({ code: 1006 }));
  }
  // What the network does:
  open() {
    if (this.closed) return;
    this.opened = true;
    this.onopen?.();
  }
  reply() {
    if (!this.closed) this.onmessage?.({ data: new ArrayBuffer(1) });
  }
}

class World {
  now = 0;
  sockets: Socket[] = [];
  told: (FromMonitor & { at: number })[] = [];
  every = 0;
  ticker: (() => void) | null = null;
  onLine = true;
  onsend?: (s: Socket) => void;
  onconnect?: (s: Socket) => void;
  private events: { at: number; run: () => void }[] = [];

  later(ms: number, run: () => void) {
    this.events.push({ at: this.now + ms, run });
  }
  private due(until: number) {
    for (;;) {
      const e = this.events.filter((x) => x.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!e) break;
      this.events.splice(this.events.indexOf(e), 1);
      this.now = e.at;
      e.run();
    }
    this.now = until;
  }
  /** Moves the clock without the worker's timer firing. */
  to(at: number) {
    assert.ok(at >= this.now, `the clock can't go back from ${this.now} to ${at}`);
    this.due(at);
  }
  /** The timer fires at this moment, and not before. */
  tick(at: number) {
    this.to(at);
    this.ticker?.();
  }
  /** The timer fires as often as the worker asked. */
  run(until: number) {
    for (let at = this.now + this.every; at <= until; at += this.every) this.tick(at);
    this.to(until);
  }
  say(m: ToMonitor) {
    (globalThis as unknown as { onmessage: (e: { data: ToMonitor }) => void }).onmessage({ data: m });
    this.to(this.now);
  }
  get last(): Socket {
    return this.sockets.at(-1)!;
  }
  get live(): Socket[] {
    return this.sockets.filter((s) => !s.closed);
  }
  get watch(): Watch {
    return this.told.at(-1)!.watch;
  }
  /** Dropouts and spikes with times since the start. */
  get drops() {
    return this.watch.drops.map((d) => ({ ...d, start: d.start - T0, end: d.end - T0 }));
  }
}

async function start(t: TestContext, origin = "https://speed.example", prepare?: (w: World) => void): Promise<World> {
  const w = new World();
  prepare?.(w);
  const stubs: Record<string, unknown> = {
    postMessage: (m: FromMonitor) => w.told.push({ ...structuredClone(m), at: w.now }),
    location: { origin },
    navigator: { get onLine() { return w.onLine; } },
    onmessage: null,
    WebSocket: function (url: string | URL) {
      const s = new Socket(url, w);
      w.sockets.push(s);
      w.onconnect?.(s);
      return s;
    },
    setInterval: (f: () => void, ms: number) => {
      w.ticker = f;
      w.every = ms;
      return 77;
    },
    clearInterval: (id: unknown) => {
      if (id === 77) w.ticker = null;
    },
  };
  const before = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const realNow = Date.now;
  t.after(() => {
    Date.now = realNow;
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, writable: true, configurable: true, enumerable: true });
  Date.now = () => T0 + w.now;
  await import(`../../web/monitor.worker.ts?rules=${++copies}`);
  return w;
}

/** Connected, two pings answered in 40 ms (the last at 290), the next one due at 2250. */
async function watching(t: TestContext): Promise<World> {
  const w = await start(t);
  w.to(10);
  w.last.open();
  w.to(50);
  w.last.reply();
  w.tick(250);
  w.to(290);
  w.last.reply();
  assert.deepEqual([w.sockets.length, w.watch.pings, w.watch.usual], [1, 2, 40], "the usual beginning");
  return w;
}
/** As above, then the ping of 2250 gets no answer. */
async function silent(t: TestContext): Promise<World> {
  const w = await watching(t);
  w.tick(2250);
  assert.equal(w.last.sent.at(-1)!.at, 2250);
  return w;
}
/** As above, but the server closes the connection at 1000. New ones hang. The first is made at 1250. */
async function lost(t: TestContext): Promise<World> {
  const w = await watching(t);
  w.to(1000);
  w.last.close();
  w.tick(1250);
  assert.equal(w.sockets.length, 2, "a second connection at 1250");
  return w;
}

// Where it connects

for (const [origin, url] of [
  ["http://localhost:8080", "ws://localhost:8080/api/monitor"],
  ["https://speed.example", "wss://speed.example/api/monitor"],
  ["https://http.example:8443", "wss://http.example:8443/api/monitor"],
]) {
  test(`a page at ${origin} watches over ${url}`, async (t) => {
    const w = await start(t, origin);
    assert.deepEqual(w.sockets.map((s) => s.url), [url]);
  });
}

// Pings

test("it connects and reports an empty watch at once, without waiting for the timer", async (t) => {
  const w = await start(t);
  assert.equal(w.sockets.length, 1);
  assert.deepEqual(w.told, [{ at: 0, watch: { start: T0, end: T0, pings: 0, usual: 0, paused: 0, drops: [] } }]);
});

test("a new connection is asked at once, with one byte", async (t) => {
  const w = await start(t);
  w.to(120);
  w.last.open();
  assert.deepEqual(w.last.sent, [{ at: 120, data: new Uint8Array([0]) }]);
});

test("an answer is reported the moment it comes, timed from its own ping", async (t) => {
  const w = await start(t);
  w.to(120);
  w.last.open();
  w.to(157);
  w.last.reply();
  assert.equal(w.told.length, 2);
  const { at, watch, failed } = w.told[1];
  assert.deepEqual([at, watch.pings, watch.usual, watch.drops, failed], [157, 1, 37, [], undefined]);
});

test("the next ping leaves 2000 ms after the last one, not at 1999", async (t) => {
  const w = await watching(t);
  w.tick(2249);
  assert.deepEqual(w.last.sent.map((s) => s.at), [10, 250], "at 1999 ms");
  w.tick(2250);
  assert.deepEqual(w.last.sent.map((s) => s.at), [10, 250, 2250], "at 2000 ms");
});

test("a connection that owes an answer isn't asked again", async (t) => {
  const w = await silent(t);
  const [first] = w.sockets;
  w.run(9000);
  assert.deepEqual(first.sent.map((s) => s.at), [10, 250, 2250]);
});

test("a message nobody asked for isn't an answer", async (t) => {
  const w = await watching(t);
  const before = w.told.length;
  w.to(600);
  w.last.reply();
  assert.equal(w.told.length, before, "nothing to report");
  w.tick(2250);
  w.to(2290);
  w.last.reply();
  assert.equal(w.watch.pings, 3);
});

test("while nothing answers, news goes out after more than 2000 ms, not at 2000", async (t) => {
  const w = await start(t);
  w.tick(2000);
  assert.deepEqual(w.told.map((m) => m.at), [0]);
  w.tick(2001);
  assert.deepEqual(w.told.map((m) => m.at), [0, 2001]);
  assert.equal(w.watch.end, T0 + 2001);
});

// Never connected

test("three refused connections are a failure, and then it stops", async (t) => {
  const w = await start(t, undefined, (x) => (x.onconnect = (s) => s.close()));
  w.run(60_000);
  assert.equal(w.sockets.length, 3);
  assert.deepEqual(w.told.filter((m) => m.failed).length, 1, "said once");
  const end = w.told.at(-1)!;
  assert.deepEqual([end.failed, end.watch.pings, end.watch.drops], [true, 0, []]);
  assert.equal(w.ticker, null, "the timer is off");
});

test("it doesn't give up while the third connection is still trying", async (t) => {
  const w = await start(t, undefined, (x) => (x.onconnect = (s) => x.sockets.length < 3 && s.close()));
  w.run(5000);
  assert.equal(w.sockets.length, 3);
  assert.equal(w.last.closed, false);
  assert.deepEqual(w.told.filter((m) => m.failed), []);
});

test("a third connection that works is as good as a first", async (t) => {
  const w = await start(t, undefined, (x) => (x.onconnect = (s) => x.sockets.length < 3 && s.close()));
  w.run(2000);
  assert.equal(w.sockets.length, 3);
  w.last.open();
  w.to(2030);
  w.last.reply();
  w.tick(2250);
  const { watch, failed } = w.told.at(-1)!;
  assert.deepEqual([failed, watch.pings, watch.usual, watch.drops], [undefined, 1, 30, []], "the wait to connect isn't a dropout");
  assert.notEqual(w.ticker, null);
});

test("losing a connection that took three tries to make isn't a failure to connect", async (t) => {
  const w = await start(t, undefined, (x) => (x.onconnect = (s) => x.sockets.length < 3 && s.close()));
  w.run(2000);
  w.last.open();
  w.to(2030);
  w.last.reply();
  w.last.close();
  w.tick(2250);
  w.tick(2751);
  assert.deepEqual(w.told.filter((m) => m.failed), []);
  assert.equal(w.sockets.length, 4, "it tries again");
});

test("once it has connected, no number of refusals is a failure", async (t) => {
  const w = await watching(t);
  w.onconnect = (s) => s.close();
  w.last.close();
  w.run(30_000);
  assert.ok(w.sockets.length > 10, `${w.sockets.length} connections`);
  assert.deepEqual(w.told.filter((m) => m.failed), []);
  assert.notEqual(w.ticker, null);
});

test("a refused connection is tried again after more than 750 ms, not at 750", async (t) => {
  const w = await start(t, undefined, (x) => (x.onconnect = (s) => s.close()));
  w.tick(750);
  assert.equal(w.sockets.length, 1, "at 750 ms");
  w.tick(751);
  assert.equal(w.sockets.length, 2, "at 751 ms");
});

test("the very first connection gets 5000 ms, for slow links", async (t) => {
  const w = await start(t);
  w.tick(5000);
  assert.equal(w.last.closed, false, "at 5000 ms");
  w.tick(5001);
  assert.equal(w.sockets[0].closed, true, "at 5001 ms");
});

// A lost connection

for (const [attempt, limit] of [[1, 1500], [4, 1500], [5, 5000]]) {
  test(`in a dropout, new connection ${attempt} gets ${limit} ms`, async (t) => {
    const w = await lost(t);
    while (w.sockets.length < attempt + 1) w.run(w.now + 250);
    const s = w.last;
    // Small steps, as a long gap would look like sleep.
    w.tick(s.made + limit);
    assert.equal(s.closed, false, `at ${limit} ms`);
    w.tick(s.made + limit + 1);
    assert.equal(s.closed, true, `at ${limit + 1} ms`);
  });
}

test("after an answer, the next dropout starts with short waits again", async (t) => {
  const w = await lost(t);
  while (w.sockets.length < 7) w.run(w.now + 250); // the sixth attempt
  w.last.open();
  w.to(w.now + 40);
  w.last.reply();
  w.last.close();
  while (w.sockets.length < 8) w.run(w.now + 250);
  const s = w.last;
  w.tick(s.made + 1501);
  assert.equal(s.closed, true);
});

test("a connection lost and back within a second is no dropout", async (t) => {
  const w = await lost(t);
  w.to(1500);
  w.last.open();
  w.to(1540);
  w.last.reply();
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.pings, 3);
});

test("a lost connection that stays away is a dropout, even though no ping was lost", async (t) => {
  const w = await lost(t);
  w.to(2700);
  w.last.open();
  w.to(2740);
  w.last.reply();
  // From halfway between the last answer (290) and the first sign of trouble (1250).
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 770, end: 2740 }]);
});

test("a dropout with the device offline says so, and the next one doesn't", async (t) => {
  const w = await lost(t);
  w.onLine = false;
  w.tick(1500);
  w.onLine = true;
  w.tick(2500);
  w.last.open();
  w.to(2540);
  w.last.reply();
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 770, end: 2540, offline: true }]);
  w.last.close();
  w.tick(3000);
  w.tick(4100);
  w.last.open();
  w.to(4140);
  w.last.reply();
  assert.deepEqual(w.drops[1], { kind: "dropout", start: 2770, end: 4140 });
});

test("the page hears of a dropout while it lasts, and that it is over", async (t) => {
  const w = await lost(t);
  w.run(4000);
  assert.equal(w.watch.since, T0 + 770);
  assert.deepEqual(w.drops, [], "not over yet");
  w.last.open();
  w.to(4040);
  w.last.reply();
  assert.equal("since" in w.watch, false);
  assert.equal(w.drops.length, 1);
});

// Silence

test("silence of more than 1000 ms gets a second connection, 1000 doesn't, and the first is kept", async (t) => {
  const w = await silent(t);
  w.tick(3250);
  assert.equal(w.sockets.length, 1, "at 1000 ms");
  w.tick(3251);
  assert.equal(w.sockets.length, 2, "at 1001 ms");
  assert.equal(w.sockets[0].closed, false);
});

test("while one new connection is being made, no other is", async (t) => {
  const w = await silent(t);
  w.tick(3251);
  w.tick(4400); // well past the 750 ms between tries
  assert.equal(w.sockets.length, 2);
});

test("the new connection answers: it takes over, and the silent one is closed", async (t) => {
  const w = await silent(t);
  w.tick(3500);
  const [old, fresh] = w.sockets;
  w.to(3600);
  fresh.open();
  assert.deepEqual(fresh.sent.map((s) => s.at), [3600], "asked at once");
  w.to(3640);
  fresh.reply();
  assert.deepEqual([old.closed, fresh.closed], [true, false]);
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 1270, end: 3640 }]);
  w.tick(4250);
  assert.deepEqual([old.sent.length, fresh.sent.map((s) => s.at)], [3, [3600, 4250]], "the next ping");
});

test("the silent connection answers after all: it stays, and the new one is closed", async (t) => {
  const w = await silent(t);
  w.tick(3500);
  const [old, fresh] = w.sockets;
  w.to(3600);
  old.reply();
  assert.deepEqual([old.closed, fresh.closed], [false, true]);
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 1270, end: 3600 }]);
  w.tick(4250);
  assert.deepEqual([w.sockets.length, old.sent.at(-1)!.at], [2, 4250]);
});

test("of the connections that open but stay silent, the oldest and the newest are kept", async (t) => {
  const w = await silent(t);
  w.onconnect = (s) => w.later(20, () => s.open());
  w.run(8000);
  assert.ok(w.sockets.length >= 4, `${w.sockets.length} connections`);
  assert.deepEqual(w.live, [w.sockets[0], w.last]);
});

// Whole sessions on a simulated link

/** Everything sent during the cut is lost. Connections being made try again each second; open ones don't recover. */
function link(w: World, cut: [number, number]) {
  const up = () => w.now < cut[0] || w.now >= cut[1];
  w.onconnect = (s) => {
    const knock = () => {
      if (s.closed) return;
      if (up()) w.later(60, () => s.open());
      else w.later(1000, knock);
    };
    knock();
  };
  w.onsend = (s) => up() && w.later(40, () => up() && s.reply());
}

for (const seconds of [3, 10, 60]) {
  test(`a cut of ${seconds} s is found once, to within 2 s`, async (t) => {
    const from = 60_900;
    const w = await start(t, undefined, (x) => link(x, [from, from + seconds * 1000]));
    w.run(180_000);
    assert.equal(w.drops.length, 1, JSON.stringify(w.drops));
    const [d] = w.drops;
    assert.equal(d.kind, "dropout");
    const off = d.end - d.start - seconds * 1000;
    assert.ok(Math.abs(off) <= 2000, `${off} ms off: ${JSON.stringify(d)}`);
  });
}

test("an hour without cuts shows none, on one connection, with a ping every 2 s", async (t) => {
  const w = await start(t, undefined, (x) => link(x, [Infinity, Infinity]));
  w.run(3_600_000);
  assert.deepEqual(w.drops, []);
  assert.equal(w.sockets.length, 1);
  // One on opening, then at 250, 2250, ... 3,598,250.
  assert.equal(w.watch.pings, 1801);
  assert.equal(w.watch.paused, 0);
});

// Sleep

test("a gap of 10,000 ms keeps the connection; a longer one is sleep, and starts afresh at once", async (t) => {
  const w = await watching(t);
  w.tick(10_250);
  assert.deepEqual([w.sockets.length, w.last.closed], [1, false], "10,000 ms");
  w.to(10_290);
  w.last.reply();
  w.tick(20_251);
  assert.deepEqual([w.sockets.length, w.sockets[0].closed, w.last.closed], [2, true, false], "10,001 ms");
});

test("sleep and slow Wi-Fi after it are time not watched, not a dropout", async (t) => {
  const w = await watching(t);
  w.tick(3_600_250); // slept for an hour
  w.run(3_620_250); // 20 s without network
  w.last.open();
  w.to(3_620_290);
  w.last.reply();
  assert.deepEqual(w.drops, []);
  assert.equal(w.watch.paused, 3_600_000 + 20_040);
});

// Pause, resume and stop

test("a pause hangs up and reports at once, then nothing happens until it ends", async (t) => {
  const w = await silent(t);
  w.tick(3500);
  w.to(3600);
  w.last.open(); // two open connections
  const before = w.told.length;
  w.say("pause");
  assert.deepEqual(w.live, []);
  assert.deepEqual(w.told.slice(before).map((m) => m.at), [3600]);
  w.run(33_600);
  assert.equal(w.sockets.length, 2, "no new connections");
  assert.equal(w.told.length, before + 1, "no messages");
});

test("a pause doesn't count as watched, and watching goes on after it", async (t) => {
  const w = await watching(t);
  w.to(1000);
  w.say("pause");
  w.to(31_000);
  w.say("resume");
  assert.deepEqual([w.told.at(-1)!.at, w.watch.paused, w.watch.end], [31_000, 30_000, T0 + 31_000]);
  w.tick(31_250);
  assert.equal(w.sockets.length, 2);
  w.last.open();
  w.to(31_290);
  w.last.reply();
  assert.deepEqual([w.watch.pings, w.watch.paused, w.drops], [3, 30_000, []]);
});

test("a second pause doesn't shorten the first", async (t) => {
  const w = await watching(t);
  w.to(1000);
  w.say("pause");
  w.to(6000);
  w.say("pause");
  w.to(11_000);
  w.say("resume");
  assert.equal(w.watch.paused, 10_000);
});

test("resume without a pause changes nothing", async (t) => {
  // The page says this as soon as it starts.
  const w = await silent(t);
  const before = w.told.length;
  w.to(2600);
  w.say("resume");
  assert.equal(w.told.length, before);
  assert.equal(w.last.closed, false);
  w.to(4250);
  w.last.reply();
  assert.deepEqual([w.watch.paused, w.drops], [0, [{ kind: "dropout", start: 1270, end: 4250 }]], "the ping under way still counts");
});

test("a dropout under way ends where a pause begins", async (t) => {
  const w = await silent(t);
  w.tick(3500);
  w.to(5000);
  w.say("pause");
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 1270, end: 5000 }]);
  assert.equal("since" in w.watch, false);
});

test("stop hangs up, ends the timer and sends the watch up to now", async (t) => {
  const w = await silent(t);
  w.tick(3500);
  w.to(4100);
  w.say("stop");
  assert.deepEqual(w.live, []);
  assert.equal(w.ticker, null);
  const { at, watch } = w.told.at(-1)!;
  assert.deepEqual([at, watch.end, watch.paused, "since" in watch], [4100, T0 + 4100, 0, false]);
  assert.deepEqual(w.drops, [{ kind: "dropout", start: 1270, end: 4100 }]);
});

test("stopping during a speed test doesn't count the test as watched", async (t) => {
  const w = await watching(t);
  w.to(1000);
  w.say("pause");
  w.to(31_000);
  w.say("stop");
  const { start, end, paused } = w.watch;
  assert.equal(end - start - paused, 1000, "ms watched");
});

test("a slow reconnection after a speed test isn't a dropout", async (t) => {
  const w = await watching(t);
  w.to(1000);
  w.say("pause");
  w.to(31_000);
  w.say("resume");
  w.tick(31_250);
  w.tick(32_250);
  w.to(32_300); // 1050 ms to connect, as over a satellite
  w.last.open();
  w.to(32_600);
  w.last.reply();
  assert.deepEqual(w.drops, []);
});
