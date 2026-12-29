import assert from "node:assert/strict";
import { test } from "node:test";
import { addWatches, cleanWatches, type Drop, DropLog, loadWatches, packWatches, saveWatches, steady, type Watch, watchText } from "../../web/drops.ts";

// Every time below is in ms after T, so that the numbers can be read.
const T = 1_800_000_000_000;
const HOUR = 3_600_000;

class Run {
  readonly log = new DropLog(T);
  ping(...at: number[]) { for (const t of at) this.log.ping(T + t); }
  reply(at: number, rtt = 15) { this.log.reply(T + at, rtt); }
  tick(at: number, online = true) { return this.log.tick(T + at, online); }
  /** As the page's timer does it: every 250 ms, both ends included. */
  ticks(from: number, to: number, online = true) { for (let t = from; t <= to; t += 250) this.tick(t, online); }
  /** A ping at each time, answered after `rtt`, with a check right after. */
  good(times: number[], rtt = 15) { for (const t of times) { this.ping(t); this.reply(t + rtt, rtt); this.tick(t + rtt); } }
  /** As the monitor does it when a speed test starts. */
  pause(at: number) { this.tick(at); this.log.skip(0); }
  resume(at: number) { this.log.resume(T + at); }
  stop(at: number) { this.log.stop(T + at); }
  get w() { return this.log.watch; }
  get since() { return this.w.since === undefined ? undefined : this.w.since - T; }
  /** [kind, start, end, worst or "offline"] */
  get drops() { return this.w.drops.map(brief); }
}
const brief = (d: Drop) => [d.kind, d.start - T, d.end - T, ...(d.worst === undefined ? [] : [d.worst]), ...(d.offline ? ["offline"] : [])];
/** 0, 2000, 4000, ... */
const every2s = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i * 2000);

const watch = (start: number, more: Partial<Watch> = {}): Watch => ({ start, end: start + 60_000, pings: 30, usual: 15, paused: 0, drops: [], ...more });
const storage = (text: string | null = null) => {
  const s = { text, keys: [] as string[], getItem: (k: string) => (s.keys.push(k), s.text), setItem: (k: string, v: string) => { s.keys.push(k); s.text = v; } };
  return s;
};

// Twice, late and out of order

test("a second reply to the same ping is ignored", () => {
  const r = new Run();
  r.good([0]);
  r.reply(1800, 1800);
  assert.deepEqual([r.w.pings, r.w.usual, r.drops], [1, 15, []]);
});

test("new attempts during a silence don't make the dropout look shorter", () => {
  const r = new Run();
  r.good([0], 20);
  r.ping(2000, 3000, 4000, 5000);
  r.reply(5010, 10);
  // Halfway between the last reply (20) and the first lost ping (2000).
  assert.deepEqual(r.drops, [["dropout", 1010, 5010]]);
});

test("the quick reply that ends a dropout doesn't change the usual ping", () => {
  const r = new Run();
  r.good([0], 40);
  r.ping(2000, 5000);
  r.reply(5002, 2);
  assert.deepEqual([r.w.pings, r.w.usual], [2, 40]);
});

test("a dropout still counts if its reply comes before any check noticed", () => {
  const late = new Run();
  late.ping(100);
  late.reply(1100, 1000);
  assert.deepEqual(late.drops, [["dropout", 100, 1100]], "1000 ms");
  const intime = new Run();
  intime.ping(100);
  intime.reply(1099, 999);
  assert.deepEqual(intime.drops, [], "999 ms");
});

test("silence is shown after exactly one second", () => {
  const r = new Run();
  r.ping(100);
  r.tick(1099);
  assert.equal(r.since, undefined, "999 ms");
  r.tick(1100);
  assert.equal(r.since, 100, "1000 ms");
});

test("an open dropout keeps its beginning, and ends as the same event", () => {
  const r = new Run();
  r.good([0], 20);
  r.ping(2000);
  for (const t of [3000, 6000, 9000]) {
    r.ping(t);
    r.tick(t);
    assert.equal(r.since, 1010, `at ${t}`);
    assert.deepEqual(r.drops, [], `at ${t}`);
  }
  r.reply(9500, 500);
  assert.equal("since" in r.w, false);
  assert.deepEqual(r.drops, [["dropout", 1010, 9500]]);
});

test("two dropouts in a row stay two, and don't overlap", () => {
  const r = new Run();
  r.good([0], 20);
  r.ping(2000);
  r.reply(5000);
  r.ping(5100);
  r.reply(7000);
  assert.deepEqual(r.drops, [["dropout", 1010, 5000], ["dropout", 5050, 7000]]);
});

// Offline

test("being offline is remembered if the network returns before the reply", () => {
  const r = new Run();
  r.ping(0);
  r.tick(250, false);
  r.ticks(500, 3000, true);
  r.reply(3100);
  assert.deepEqual(r.drops, [["dropout", 0, 3100, "offline"]]);
});

test("one offline dropout doesn't mark the next", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 2000, false);
  r.reply(2100);
  r.ping(4100);
  r.ticks(4250, 6000);
  r.reply(6100);
  assert.deepEqual(r.drops, [["dropout", 0, 2100, "offline"], ["dropout", 3100, 6100]]);
});

test("offline for a moment between two pings doesn't mark a later dropout", () => {
  const r = new Run();
  r.good([0], 20);
  r.tick(1000, false);
  r.ping(2000);
  r.ticks(2250, 4000);
  r.reply(4100);
  assert.deepEqual(r.drops, [["dropout", 1010, 4100]]);
});

test("a pause during an offline dropout doesn't mark one after it", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 2000, false);
  r.pause(2100);
  r.resume(5000);
  r.ping(5000);
  r.reply(7000);
  assert.deepEqual(r.drops, [["dropout", 0, 2100, "offline"], ["dropout", 5000, 7000]]);
});

// Spikes

test("lag can't be judged before five pings, and can right after", () => {
  const r = new Run();
  r.good(every2s(4));
  r.good([8000], 500);
  assert.deepEqual(r.drops, [], "fifth ping");
  r.good([10_000], 500);
  assert.deepEqual(r.drops, [["spike", 10_000, 10_500, 500]], "sixth ping");
});

for (const [gap, events] of [[9999, 1], [10_000, 2]] as const) {
  test(`spikes ${gap} ms apart are ${events === 1 ? "one event" : "two events"}`, () => {
    const r = new Run();
    r.good(every2s(6));
    r.good([12_000], 300);
    const at = 12_300 + gap - 200;
    r.good([at], 200);
    assert.deepEqual(r.drops, events === 1
      ? [["spike", 12_000, at + 200, 300]]
      : [["spike", 12_000, 12_300, 300], ["spike", at, at + 200, 200]]);
  });
}

test("a long bad spell is one event, though it began more than 10 s ago", () => {
  const r = new Run();
  r.good(every2s(30));
  r.good(every2s(10, 60_000), 300);
  r.good([80_000], 700);
  assert.deepEqual(r.drops, [["spike", 60_000, 80_700, 700]]);
});

test("a dropout between two spikes keeps them apart", () => {
  const r = new Run();
  r.good(every2s(6));
  r.good([12_000], 300);
  r.ping(14_000);
  r.reply(15_500);
  r.good([16_000], 250);
  assert.deepEqual(r.drops, [["spike", 12_000, 12_300, 300], ["dropout", 13_150, 15_500], ["spike", 16_000, 16_250, 250]]);
});

test("a connection that stays slower stops being a spike", () => {
  const r = new Run();
  r.good(every2s(10));
  r.good(every2s(40, 20_000), 300);
  // Ten fast pings are outnumbered by the eleventh slow one, sent at 40 s. Later ones are usual.
  assert.deepEqual(r.drops, [["spike", 20_000, 40_300, 300]]);
  assert.equal(r.w.usual, 300);
});

test("the usual ping follows the last 60 pings, not the whole session", () => {
  const r = new Run();
  r.good(every2s(200), 90);
  r.good(every2s(30, 400_000), 20);
  assert.equal(r.w.usual, 55, "half old, half new");
  r.good([460_000], 20);
  assert.equal(r.w.usual, 20, "mostly new");
});

// Sleep

test("ten seconds between checks is slow, more is sleep", () => {
  const slow = new Run();
  assert.equal(slow.tick(10_000), false);
  assert.equal(slow.w.paused, 0);
  const slept = new Run();
  assert.equal(slept.tick(10_001), true);
  assert.equal(slept.w.paused, 10_001);
});

test("a reply from before the sleep doesn't end the waking up", () => {
  const r = new Run();
  r.ping(100);
  r.tick(250);
  r.tick(HOUR);
  r.reply(HOUR + 10, HOUR); // nothing was asked since
  r.ping(HOUR + 3000);
  r.reply(HOUR + 4000);
  r.stop(HOUR + 5000);
  assert.deepEqual([r.w.pings, r.drops, r.w.paused], [0, [], HOUR - 250 + 4000]);
});

test("the first reply after waking isn't lag, and the next one counts again", () => {
  const r = new Run();
  r.good(every2s(6));
  r.tick(10_250);
  r.tick(HOUR);
  r.good([HOUR + 100], 900);
  assert.deepEqual([r.w.pings, r.w.usual, r.drops], [6, 15, []]);
  r.good([HOUR + 2000], 200);
  assert.deepEqual([r.w.pings, r.drops], [7, [["spike", HOUR + 2000, HOUR + 2200, 200]]]);
});

test("falling asleep in a dropout closes it, and only the sleep is unwatched", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 5000);
  assert.equal(r.tick(HOUR), true);
  assert.equal("since" in r.w, false);
  assert.deepEqual([r.drops, r.w.paused], [[["dropout", 0, 5000]], HOUR - 5000]);
});

test("silence after waking counts from one minute on, not before", () => {
  const r = new Run();
  r.tick(HOUR);
  r.ping(HOUR + 100);
  r.ticks(HOUR + 250, HOUR + 59_750, false);
  assert.equal(r.since, undefined, "within the minute");
  r.ticks(HOUR + 60_000, HOUR + 61_000, false);
  assert.equal(r.since, HOUR + 60_000);
  r.reply(HOUR + 65_000);
  assert.deepEqual([r.drops, r.w.paused], [[["dropout", HOUR + 60_000, HOUR + 65_000, "offline"]], HOUR + 60_000]);
});

test("a speed test started while waking up isn't counted twice", () => {
  const r = new Run();
  r.tick(HOUR);
  r.ticks(HOUR + 250, HOUR + 5000);
  r.pause(HOUR + 5000);
  r.resume(HOUR + 35_000);
  r.tick(HOUR + 36_000);
  assert.equal(r.w.paused, HOUR + 35_000);
});

test("stopping while waking up leaves nothing watched and no dropout", () => {
  const r = new Run();
  r.tick(HOUR);
  r.ping(HOUR + 100);
  r.ticks(HOUR + 250, HOUR + 20_000);
  r.stop(HOUR + 20_100);
  assert.deepEqual([r.drops, r.w.paused, r.w.end - T], [[], HOUR + 20_100, HOUR + 20_100]);
});

// Pause, resume, stop

test("a speed test during a dropout ends it there, and silence after is a new one", () => {
  const r = new Run();
  r.good([0], 20);
  r.ping(2000);
  r.ticks(2250, 6000);
  r.pause(6100);
  r.resume(36_100);
  r.ping(37_000);
  r.ticks(37_250, 38_500);
  r.reply(39_000);
  // The second can't reach back into the pause: what was heard before it says nothing.
  assert.deepEqual([r.drops, r.w.paused], [[["dropout", 1010, 6100], ["dropout", 37_000, 39_000]], 30_000]);
});

test("resuming after an unannounced pause ends a dropout where it was last seen", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 4000);
  r.resume(50_000);
  assert.deepEqual([r.drops, r.w.paused, r.w.end - T], [[["dropout", 0, 4000]], 46_000, 50_000]);
});

test("a long pause isn't taken for sleep afterwards", () => {
  const r = new Run();
  r.pause(1000);
  r.resume(61_000);
  assert.equal(r.tick(61_250), false);
  r.good([61_300]);
  assert.deepEqual([r.w.paused, r.w.pings], [60_000, 1]);
});

test("replies during a pause and after stopping are ignored", () => {
  const r = new Run();
  r.good([0]);
  r.ping(2000);
  r.pause(2010);
  r.reply(9000, 7000);
  assert.deepEqual([r.w.pings, r.drops], [1, []], "paused");
  r.resume(10_000);
  r.ping(10_100);
  r.stop(10_200);
  r.reply(19_000, 8900);
  assert.deepEqual([r.w.pings, r.drops, r.w.end - T], [1, [], 10_200], "stopped");
});

test("a pause doesn't forget the usual ping", () => {
  const r = new Run();
  r.good(every2s(6));
  r.pause(11_000);
  r.resume(41_000);
  r.good([41_100], 400);
  assert.deepEqual([r.w.usual, r.drops], [15, [["spike", 41_100, 41_500, 400]]]);
});

test("stopping twice during a dropout records it once", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 3000);
  r.stop(3100);
  r.stop(3200);
  assert.deepEqual(r.drops, [["dropout", 0, 3100]]);
  assert.equal("since" in r.w, false);
});

// Clocks that jump, and events in an unlucky order

test("a clock set back a little between ping and reply invents nothing", () => {
  const r = new Run();
  r.good(every2s(6));
  r.ping(12_000);
  assert.equal(r.tick(9000), false);
  r.reply(9010, 15);
  r.stop(9100);
  assert.deepEqual([r.drops, r.w.pings, r.w.paused], [[], 7, 0]);
});

test("a reply that was waiting when the device woke isn't an hour's dropout", () => {
  const r = new Run();
  r.good([0]);
  r.ping(2000);
  r.tick(2000);
  r.reply(HOUR, HOUR - 2000);
  r.tick(HOUR + 100);
  assert.deepEqual(r.drops, []);
});

test("a clock set back during a speed test doesn't lose the session", (t) => {
  let wall = 60_000;
  t.mock.method(Date, "now", () => T + wall);
  const clock = steady();
  const now = () => clock() - T;
  const r = new Run();
  r.good(every2s(30));
  r.pause(now());
  wall = 55_000; // 30 s later, but the clock was corrected by 35 s
  r.resume(now());
  wall = 90_000;
  r.stop(now());
  const s = storage();
  saveWatches(s, [r.w]);
  assert.deepEqual(loadWatches(s).map((w) => [w.start - T, w.pings]), [[0, 30]]);
});

test("time in a speed test isn't watched if the monitor is stopped during it", async (t) => {
  // The real worker, with a clock that only moves when told to and a line that never opens.
  let now = T;
  const sent: { watch: Watch }[] = [];
  const stubs: Record<string, unknown> = {
    postMessage: (m: { watch: Watch }) => void sent.push(structuredClone(m)),
    location: { origin: "http://localhost" },
    navigator: { onLine: true },
    WebSocket: class { close() {} send() {} },
    setInterval: () => 0,
    clearInterval: () => {},
    onmessage: null,
  };
  const before = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  t.mock.method(Date, "now", () => now);
  try {
    for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    await import("../../web/monitor.worker.ts");
    const tell = (data: string) => (globalThis as unknown as { onmessage: (e: { data: string }) => void }).onmessage({ data });
    now = T + 5000;
    tell("pause");
    now = T + 35_000;
    tell("stop");
  } finally {
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
  const { watch: w } = sent.at(-1)!;
  assert.deepEqual([w.end - w.start, w.paused], [35_000, 30_000]);
});

// Saving, loading and adding

test("saving in the middle of a dropout doesn't disturb it", () => {
  const r = new Run();
  r.ping(0);
  r.ticks(250, 2000);
  const s = storage();
  saveWatches(s, [r.w]);
  assert.deepEqual(loadWatches(s).map((w) => ["since" in w, w.end - T]), [[false, 2000]]);
  assert.equal(r.since, 0);
  r.reply(3000);
  saveWatches(s, [r.w]);
  assert.deepEqual(loadWatches(s)[0]!.drops.map(brief), [["dropout", 0, 3000]]);
});

test("storage that can't be read or is empty gives no sessions", () => {
  assert.deepEqual(loadWatches({ getItem: () => { throw new Error("denied"); }, setItem: () => {} }), [], "denied");
  assert.deepEqual(loadWatches(storage()), [], "empty");
});

test("a full storage is reported to the caller, and nothing in memory is cut", () => {
  const mine = Array.from({ length: 25 }, (_, i) => watch(T - i * HOUR, { since: 5 }));
  const copy = structuredClone(mine);
  const full = new Error("QuotaExceededError");
  assert.throws(() => saveWatches({ getItem: () => null, setItem: () => { throw full; } }, mine), (e) => e === full);
  assert.deepEqual(mine, copy);
});

test("sessions stay where earlier visits saved them, and reloading changes nothing", () => {
  const s = storage();
  saveWatches(s, [
    watch(T + HOUR, { usual: 12.5, drops: [{ kind: "spike", start: T + HOUR, end: T + HOUR + 400, worst: 400 }, { kind: "dropout", start: T + HOUR, end: T + HOUR + 9000, offline: true }] }),
    watch(T, { paused: 500 }),
  ]);
  const first = s.text;
  saveWatches(s, loadWatches(s));
  assert.equal(s.text, first);
  assert.deepEqual([...new Set(s.keys)], ["speedtest.watches"]);
});

test("saving keeps the 20 newest sessions and the latest 300 events of each", () => {
  const drops = Array.from({ length: 301 }, (_, i): Drop => ({ kind: "dropout", start: T + i * 10, end: T + i * 10 + 5 }));
  const kept = packWatches(Array.from({ length: 21 }, (_, i) => watch(T - i * HOUR, { drops })));
  assert.deepEqual([kept.length, kept[0]!.start - T, kept.at(-1)!.start - T], [20, 0, -19 * HOUR]);
  assert.deepEqual([kept[0]!.drops.length, kept[0]!.drops[0]!.start - T, kept[0]!.drops.at(-1)!.start - T], [300, 10, 3000]);
});

test("repeated events in a file don't push out others", () => {
  const drops = Array.from({ length: 300 }, (_, i): Drop => ({ kind: "dropout", start: T + i * 10, end: T + i * 10 + 5 }));
  const [w] = cleanWatches([watch(T, { drops: [...drops, ...Array.from({ length: 50 }, () => drops[299]!)] })]);
  assert.deepEqual([w!.drops.length, w!.drops[0]!.start - T, w!.drops.at(-1)!.start - T], [300, 0, 2990]);
});

test("an older copy of a session never replaces the longer one here", () => {
  const live = watch(T, { end: T + HOUR, pings: 1800 });
  assert.deepEqual(addWatches([live], [watch(T, { end: T + 1000, pings: 1 })]), [live]);
});

test("adding sessions sorts them newest first, whatever order they came in", () => {
  const mine = [watch(T + 4), watch(T + 2)];
  const more = [watch(T + 1), watch(T + 5), watch(T + 3)];
  assert.deepEqual(addWatches(mine, more).map((w) => w.start - T), [5, 4, 3, 2, 1]);
  assert.deepEqual([mine, more].map((ws) => ws.map((w) => w.start - T)), [[4, 2], [1, 5, 3]], "what was passed in");
});

test("with room for one, the newest is added; with none, nothing is", () => {
  const here = (n: number) => Array.from({ length: n }, (_, i) => watch(T - i));
  const more = [watch(T + 1), watch(T + 3), watch(T + 2)];
  const one = addWatches(here(19), more);
  assert.deepEqual([one.length, one[0]!.start - T, one[1]!.start - T], [20, 3, 0], "one place left");
  for (const n of [20, 21]) assert.deepEqual(addWatches(here(n), more), here(n), `${n} here`);
});

test("the summary leaves out pauses and adds up all sessions", () => {
  const a = new Run();
  a.ping(0);
  a.ticks(250, 4000);
  a.pause(4000);
  a.resume(64_000);
  a.stop(100_000);
  const b = new Run();
  b.good(every2s(6));
  b.good([12_000], 300);
  b.ping(14_000);
  b.ticks(14_250, 20_150);
  b.reply(20_150);
  b.stop(25_000);
  // 40 s and 25 s watched; dropouts of 4 s and 7 s.
  assert.equal(watchText([a.w, b.w]), "Watched for 1 min 5 s: 2 dropouts (11 s in total) and 1 lag spike.");
});
