// Rules and edges of web/drops.ts: both sides of every limit, and what a visitor reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addWatches, cleanWatches, type Drop, DropLog, dropouts, lasted, loadWatches, packWatches, saveWatches, type Watch, watchText,
} from "../../web/drops.ts";

const T = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const watch = (start: number, more: Partial<Watch> = {}): Watch => ({ start, end: start + 100, pings: 5, usual: 9, paused: 0, drops: [], ...more });
const dropout = (start: number, end: number, more: Partial<Drop> = {}): Drop => ({ kind: "dropout", start, end, ...more });
const spike = (start: number, end: number, worst: number): Drop => ({ kind: "spike", start, end, worst });
const starts = (xs: { start: number }[]) => xs.map((x) => x.start);

/** A log whose times are ms since it began. */
function begin() {
  const log = new DropLog(T);
  const at = {
    log,
    w: log.watch,
    ping: (t: number) => log.ping(T + t),
    reply: (t: number, rtt = 10) => log.reply(T + t, rtt),
    tick: (t: number, online = true) => log.tick(T + t, online),
    /** Ticks four times a second, both ends included. */
    ticks(from: number, to: number, online = true) {
      for (let t = from; t < to; t += 250) log.tick(T + t, online);
      log.tick(T + to, online);
    },
    /** A ping sent at `t` and answered after `rtt`. */
    round(t: number, rtt: number) {
      log.tick(T + t, true);
      log.ping(T + t);
      log.reply(T + t + rtt, rtt);
    },
    /** Events, with times since the beginning. */
    drops: () => log.watch.drops.map((d) => ({ ...d, start: d.start - T, end: d.end - T })),
  };
  return at;
}
/** Has seen `n` ordinary pings of 10 ms, 100 ms apart, the last answered at n * 100 - 90. */
function settled(n = 5) {
  const at = begin();
  for (let i = 0; i < n; i++) at.round(i * 100, 10);
  return at;
}

// Dropouts

for (const [late, drops] of [[999, []], [1000, [dropout(5000, 6000)]]] as [number, Drop[]][]) {
  test(`a reply after ${late} ms is ${drops.length ? "a dropout" : "not a dropout"}`, () => {
    const at = begin();
    at.round(5000, late);
    assert.deepEqual(at.drops(), drops);
    assert.equal(at.w.pings, 1);
  });
}
for (const [silent, since] of [[999, undefined], [1000, T + 5000]] as const) {
  test(`${silent} ms of silence is ${since ? "" : "not yet "}shown as no answer`, () => {
    const at = begin();
    at.ping(5000);
    at.tick(5000 + silent);
    assert.equal(at.w.since, since);
  });
}
test("a dropout begins halfway between the last reply and the lost ping, in whole ms", () => {
  const at = begin();
  at.round(0, 11);
  at.ping(2000);
  at.tick(3000);
  assert.equal(at.w.since, T + 1006); // 1005.5
  at.reply(5000);
  assert.deepEqual(at.drops(), [dropout(1006, 5000)]);
});
test("new attempts during a dropout don't move its beginning", () => {
  const at = begin();
  at.round(0, 100);
  for (const t of [2000, 3000, 4000]) at.ping(t);
  assert.equal(at.log.waiting, T + 2000);
  at.reply(4010); // the last attempt was quick, but the silence was long
  assert.deepEqual(at.drops(), [dropout(1050, 4010)]);
});
test("a reply ends the wait and the open dropout", () => {
  const at = begin();
  at.ping(0);
  at.tick(1500);
  assert.equal(at.w.since, T);
  at.reply(1600);
  assert.deepEqual([at.log.waiting, "since" in at.w], [0, false]);
});
test("a reply nobody waits for changes nothing", () => {
  const at = begin();
  at.reply(50);
  at.round(100, 10);
  at.reply(5000, 900);
  assert.deepEqual([at.w.pings, at.w.usual, at.w.drops], [1, 10, []]);
});
test("a dropout says nothing about the usual ping", () => {
  const at = settled(1);
  at.ping(2000);
  at.reply(4000, 700);
  assert.deepEqual([at.w.usual, at.w.pings], [10, 2]);
});
test("a dropout stays marked offline when the device is back online before the reply", () => {
  const at = begin();
  at.ping(0);
  at.tick(500, false);
  at.tick(1500, true);
  at.reply(2000);
  assert.deepEqual(at.drops(), [dropout(0, 2000, { offline: true })]);
});
test("being offline marks only the dropout it happened in", () => {
  const at = begin();
  at.ping(0);
  at.tick(1000, false);
  at.reply(1500);
  at.round(3500, 1500);
  assert.deepEqual(at.drops().map((d) => "offline" in d), [true, false]);
});
test("a moment offline that cost no ping doesn't mark a later dropout", () => {
  const at = begin();
  at.ping(0);
  at.tick(5, false);
  at.reply(10);
  at.tick(500, false); // nothing asked, nothing lost
  at.round(2000, 1500);
  assert.deepEqual(at.drops(), [dropout(1005, 3500)]);
});

// Lag spikes

test("only judges lag once five pings show what is usual", () => {
  for (const [n, found] of [[4, 0], [5, 1]] as const) {
    const at = settled(n);
    at.round(2000, 500);
    assert.equal(at.w.drops.length, found, `after ${n} pings`);
  }
});
test("a spike is more than 100 ms above the usual ping, not above zero", () => {
  for (const [rtt, found] of [[109, []], [111, [spike(2000, 2111, 111)]]] as [number, Drop[]][]) {
    const at = settled();
    at.round(2000, rtt);
    assert.deepEqual(at.drops(), found, `${rtt} ms, usually 10`);
  }
});
test("spikes less than 10 s apart are one, which keeps its beginning and its worst", () => {
  const at = settled();
  at.round(2000, 400); // ends at 2400
  at.tick(8000);
  at.round(12_099, 300); // ends 9999 later
  assert.deepEqual(at.drops(), [spike(2000, 12_399, 400)]);
});
test("a joined spike that is worse raises the worst", () => {
  const at = settled();
  at.round(2000, 200);
  at.round(4000, 600);
  assert.deepEqual(at.drops(), [spike(2000, 4600, 600)]);
});
test("spikes 10 s apart are two", () => {
  const at = settled();
  at.round(2000, 400);
  at.tick(8000);
  at.round(12_400, 300);
  assert.deepEqual(at.drops(), [spike(2000, 2400, 400), spike(12_400, 12_700, 300)]);
});
test("the 10 s count from the end of a long spike, not its beginning", () => {
  const at = settled(20);
  for (const t of [2000, 10_000, 18_000]) at.round(t, 300);
  assert.deepEqual(at.drops(), [spike(2000, 18_300, 300)]);
});
test("a dropout between two spikes keeps them apart", () => {
  const at = settled();
  at.round(2000, 300);
  at.round(3300, 1200);
  at.round(5000, 300);
  assert.deepEqual(at.drops(), [spike(2000, 2300, 300), dropout(2800, 4500), spike(5000, 5300, 300)]);
});
test("the usual ping is the median, halfway between the middle two", () => {
  const at = begin();
  const seen = [10, 40, 20, 90].map((rtt, i) => (at.round(i * 1000, rtt), at.w.usual));
  assert.deepEqual(seen, [10, 25, 20, 30]);
});
test("the usual ping follows the last 60, so a line that became slower stops being a spike", () => {
  const at = settled(60);
  for (let i = 0; i < 30; i++) at.round(10_000 + i * 2000, 200);
  assert.equal(at.w.usual, 105); // 30 of each
  at.round(70_000, 200);
  assert.equal(at.w.usual, 200);
});

// Sleep, waking and pauses

for (const [gap, slept] of [[10_000, false], [10_001, true]] as const) {
  test(`${gap} ms without a tick is ${slept ? "sleep" : "only a slow page"}`, () => {
    const at = begin();
    assert.equal(at.tick(gap), slept);
    assert.equal(at.w.paused, slept ? gap : 0);
    assert.equal(at.w.end, T + gap);
  });
}
test("the time until the first reply after sleep isn't watched, and isn't lag either", () => {
  const at = settled();
  at.tick(1000);
  at.tick(HOUR);
  at.ping(HOUR + 500);
  at.ticks(HOUR + 250, HOUR + 7000);
  at.reply(HOUR + 7100, 800);
  assert.deepEqual([at.w.drops, at.w.usual, at.w.paused], [[], 10, HOUR - 1000 + 7100]);
});
test("silence counts from a full minute after waking, and not before", () => {
  const at = begin();
  at.tick(HOUR);
  at.ping(HOUR + 100);
  at.ticks(HOUR + 250, HOUR + 59_999);
  assert.deepEqual([at.w.since, at.w.paused], [undefined, HOUR]);
  at.tick(HOUR + MIN);
  assert.equal(at.w.paused, HOUR + MIN);
  at.ticks(HOUR + MIN + 250, HOUR + MIN + 1000);
  assert.equal(at.w.since, T + HOUR + MIN);
  at.reply(HOUR + MIN + 3000);
  assert.deepEqual(at.drops(), [dropout(HOUR + MIN, HOUR + MIN + 3000)]);
});
test("sleeping again before reconnecting counts every moment once", () => {
  const at = begin();
  at.tick(HOUR);
  at.ticks(HOUR + 250, HOUR + 5000);
  at.tick(2 * HOUR);
  at.ticks(2 * HOUR + 250, 2 * HOUR + 3000);
  at.log.stop(T + 2 * HOUR + 3000);
  assert.equal(at.w.paused, 2 * HOUR + 3000);
});
test("a pause is not watched, to the ms, even a short one", () => {
  const at = settled();
  at.tick(1000);
  at.log.skip(0);
  at.log.resume(T + 6000);
  assert.deepEqual([at.w.paused, at.w.end], [5000, T + 6000]);
  assert.equal(at.tick(6250), false);
  at.log.stop(T + 7000);
  assert.deepEqual([at.w.paused, at.w.end, at.w.drops], [5000, T + 7000, []]);
});
test("a dropout after a pause begins at the lost ping, not somewhere in the pause", () => {
  const at = settled();
  at.tick(1000);
  at.log.skip(0);
  at.log.resume(T + 31_000);
  at.round(31_500, 2000);
  assert.deepEqual(at.drops(), [dropout(31_500, 33_500)]);
});
test("a ping sent just before a pause is forgotten", () => {
  const at = begin();
  at.ping(0);
  at.tick(300, false);
  at.log.skip(0);
  at.log.resume(T + 20_000);
  assert.equal(at.log.waiting, 0);
  at.round(21_000, 1000);
  assert.deepEqual(at.drops(), [dropout(21_000, 22_000)]); // and that it was offline, too
});
test("stopping during a dropout keeps it, up to that moment", () => {
  const at = begin();
  at.ping(1000);
  at.ticks(1000, 3000, false);
  at.log.stop(T + 3100);
  assert.deepEqual(at.drops(), [dropout(1000, 3100, { offline: true })]);
  assert.equal("since" in at.w, false);
});
test("a reply that is read before the first tick after sleep doesn't make the sleep a dropout", () => {
  const at = settled();
  at.ping(2000);
  at.tick(2000);
  at.reply(HOUR, HOUR - 2000);
  at.tick(HOUR + 1);
  assert.deepEqual(at.drops(), []);
});
test("a speed test isn't watched when watching stops during it", async (t) => {
  // Through the worker, as it and the log share this job.
  const names = ["location", "WebSocket", "postMessage", "onmessage"] as const;
  const before = names.map((n) => Object.getOwnPropertyDescriptor(globalThis, n));
  const said: Watch[] = [];
  const set = (n: (typeof names)[number], value: unknown) => Object.defineProperty(globalThis, n, { value, configurable: true, writable: true });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: T });
  try {
    set("location", { origin: "http://localhost" });
    set("WebSocket", class { close() {} send() {} });
    set("postMessage", (m: { watch: Watch }) => said.push(structuredClone(m.watch)));
    set("onmessage", null);
    const worker = "../../web/monitor.worker.ts";
    await import(worker);
    const tell = (data: string) => (globalThis as unknown as { onmessage: (e: { data: string }) => void }).onmessage({ data });
    t.mock.timers.tick(1000);
    tell("pause");
    t.mock.timers.tick(30_000);
    tell("stop");
  } finally {
    t.mock.timers.reset();
    names.forEach((n, i) => (before[i] ? Object.defineProperty(globalThis, n, before[i]) : Reflect.deleteProperty(globalThis, n)));
  }
  const last = said.at(-1)!;
  assert.deepEqual([last.end - T, last.paused], [31_000, 30_000]);
});

// Saved sessions

test("a session needs five sensible numbers", () => {
  const most = 8.64e15; // the last date there is
  for (const key of ["start", "end", "pings", "usual", "paused"] as const) {
    for (const bad of [-1, NaN, Infinity, most + 2, "5", null, undefined]) {
      const w = { ...watch(0, { end: most }), [key]: bad };
      assert.deepEqual(cleanWatches([w]), [], `${key}: ${bad}`);
    }
  }
  const edge = watch(0, { end: most, pings: 0, usual: 0 });
  assert.deepEqual(cleanWatches([edge]), [edge]);
});
test("a session may be empty, but not end before it began or lack its list", () => {
  const w = watch(7, { end: 7 });
  assert.deepEqual(cleanWatches([{ ...w, start: 8 }, { ...w, drops: {} }, { ...w, drops: undefined }, w]), [w]);
});
test("an event needs a kind and times that make sense, and a spike its worst ping", () => {
  const good = [dropout(5, 5), spike(6, 7, 0)];
  const bad = [dropout(5, 4), dropout(-1, 4), { kind: "dropout", start: 1 }, { kind: "spike", start: 1, end: 2 }, { ...spike(1, 2, 3), worst: "3" }, { ...dropout(1, 2), kind: "outage" }];
  for (const d of bad) assert.deepEqual(cleanWatches([{ ...watch(1), drops: [d, ...good] }])[0]!.drops, good, JSON.stringify(d));
});
test("copies nothing it doesn't know, and offline only if it is true", () => {
  const drops = [{ ...dropout(1, 2), offline: true, worst: 9, x: 1 }, { ...dropout(3, 4), offline: "yes" }, { ...spike(5, 6, 7), offline: true }];
  assert.deepEqual(cleanWatches([{ ...watch(1), since: 5, x: "<b>", drops }]), [watch(1, { drops: [dropout(1, 2, { offline: true }), dropout(3, 4), spike(5, 6, 7)] })]);
});
test("a dropout and a spike may begin together, but of twins the first is kept", () => {
  const drops = [dropout(1, 2), spike(1, 3, 300), spike(1, 4, 400)];
  assert.deepEqual(cleanWatches([watch(1, { drops }), watch(1, { pings: 99 })]), [watch(1, { drops: drops.slice(0, 2) })]);
});
test("saves the 20 newest sessions, each with its 300 latest events, and leaves the originals alone", () => {
  const many = Array.from({ length: 301 }, (_, i) => dropout(i, i));
  const all = Array.from({ length: 21 }, (_, i) => watch(100 - i, { since: 5, drops: many }));
  const packed = packWatches(all);
  assert.deepEqual(starts(packed), starts(all).slice(0, 20));
  assert.deepEqual([packed[19]!.drops.length, packed[19]!.drops[0]!.start, "since" in packed[19]!], [300, 2, false]);
  assert.deepEqual([all.length, all[0]!.since, all[0]!.drops.length], [21, 5, 301]);
});
test("reads at most the 300 latest events of a session", () => {
  const drops = Array.from({ length: 301 }, (_, i) => dropout(i, i));
  assert.deepEqual(cleanWatches([watch(1, { drops })])[0]!.drops, drops.slice(1));
});
test("saves and loads under the same name, which earlier visits used", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  assert.deepEqual(loadWatches(store), []); // a first visit
  saveWatches(store, [watch(9), watch(4)]);
  assert.deepEqual([...kept.keys()], ["speedtest.watches"]);
  assert.deepEqual(loadWatches(store), [watch(9), watch(4)]);
  const getItem = () => {
    throw new Error("denied");
  };
  assert.deepEqual(loadWatches({ ...store, getItem }), [], "storage that can't be read");
});
test("adding sessions sorts them newest first, and those already here win", () => {
  const mine = [watch(30), watch(10, { pings: 1 })];
  const added = addWatches(mine, [watch(10, { pings: 2 }), watch(20), watch(40)]);
  assert.deepEqual(added.map((w) => [w.start, w.pings]), [[40, 5], [30, 5], [20, 5], [10, 1]]);
});
test("adding fills up to 20 with the newest, and never pushes out what is here", () => {
  const mine = (n: number) => Array.from({ length: n }, (_, i) => watch(100 - i));
  const more = [watch(500), watch(700), watch(600)];
  for (const [n, fresh] of [[18, [700, 600]], [19, [700]], [20, []], [21, []]] as [number, number[]][]) {
    assert.deepEqual(starts(addWatches(mine(n), more)), [...fresh, ...starts(mine(n))], `${n} here`);
  }
});

// Words

test("how long it lasted, on both sides of every unit", () => {
  const says: [number, string][] = [
    [0, "1 s"], [1499, "1 s"], [1500, "2 s"], [59_499, "59 s"], [59_500, "1 min"], [61_000, "1 min 1 s"], [HOUR - 501, "59 min 59 s"], [HOUR - 500, "1 h"],
    [HOUR + 59_000, "1 h"], [HOUR + MIN, "1 h 1 min"], [2 * HOUR + 10 * MIN, "2 h 10 min"], [48 * HOUR - 1000, "47 h 59 min"], [49 * HOUR - 1000, "2 days"], [49 * HOUR, "2 days 1 h"], [76 * HOUR, "3 days 4 h"],
  ];
  for (const [ms, text] of says) assert.equal(lasted(ms), text, `${ms} ms`);
});
test("a quiet session has no dropouts and no lag spikes", () => {
  assert.equal(watchText([watch(T, { end: T + 5 * MIN })]), "Watched for 5 min: no dropouts and no lag spikes.");
});
test("sums up several sessions, without the time not watched", () => {
  const ws = [
    watch(T, { end: T + HOUR, paused: 10 * MIN, drops: [dropout(T, T + 3000), spike(T, T + 9000, 300)] }),
    watch(T + 2 * HOUR, { end: T + 3 * HOUR, paused: 5 * MIN, drops: [spike(T, T + 9000, 300), dropout(T, T + 62_000)] }),
  ];
  assert.equal(watchText(ws), "Watched for 1 h 45 min: 2 dropouts (1 min 5 s in total) and 2 lag spikes.");
  assert.deepEqual(dropouts(ws), [ws[0]!.drops[0], ws[1]!.drops[1]]);
});

test("a dropout that goes on is saved as far as it was seen, once, and the live one goes on", () => {
  const live = watch(1, { end: 900, since: 500, drops: [dropout(10, 20)] });
  assert.deepEqual(cleanWatches(packWatches([live])), [watch(1, { end: 900, drops: [dropout(10, 20), dropout(500, 900)] })]);
  assert.equal(live.since, 500);
  const over = watch(1, { end: 2000, drops: [dropout(10, 20), dropout(500, 1500)] });
  assert.deepEqual(cleanWatches(packWatches([over])), [over]);
  const off = packWatches([{ ...live, offline: true }])[0]!;
  assert.deepEqual([off.drops.at(-1), "offline" in off], [{ ...dropout(500, 900), offline: true }, false]);
});
test("a live dropout knows that this device has no network", () => {
  const log = new DropLog(0);
  log.ping(0);
  log.reply(10, 10);
  log.ping(2000);
  log.tick(3500, false);
  assert.equal(log.watch.offline, true);
  log.reply(4000, 2000);
  assert.deepEqual([log.watch.since, log.watch.offline, log.watch.drops.at(-1)!.offline], [undefined, undefined, true]);
});
