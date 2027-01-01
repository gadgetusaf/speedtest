import assert from "node:assert/strict";
import { test } from "node:test";
import { changes } from "./compare.ts";
import { cleanWatches, cutText, type Drop, DropLog, dropouts, frozeCount, lasted, loadWatches, packWatches, saveWatches, type Watch, watchText, worthSaving } from "./drops.ts";
import { watchedWithin, withoutOwn } from "./report.ts";
import { monitorNews } from "./tools.ts";

const T = 1_800_000_000_000;
/** Pings every 2 s, checking every 250 ms, on a line that is dead during `cuts`. */
function simulate(seconds: number, cuts: [number, number][] = [], rtt: (s: number) => number = () => 15) {
  const log = new DropLog(T);
  let due = 0;
  let answer = 0;
  let asked = 0;
  const dead = (t: number) => cuts.some(([a, b]) => t >= a * 1000 && t < b * 1000);
  for (let t = 0; t < seconds * 1000; t += 5) {
    if (!log.waiting && t >= due) {
      due = t + 2000;
      log.ping(T + t);
      asked = t;
      answer = dead(t) ? 0 : t + rtt(t / 1000);
    }
    // During a cut a new try is made every second.
    if (log.waiting && !answer && !dead(t) && t % 1000 === 0) answer = t + 15;
    if (log.waiting && answer && t >= answer) log.reply(T + t, t - asked);
    if (t % 250 === 0) log.tick(T + t, true);
  }
  log.stop(T + seconds * 1000);
  return log.watch;
}

test("times dropouts to within 2 seconds, and invents none", () => {
  for (const length of [3, 10, 60]) {
    for (const at of [20, 20.7, 21.3, 21.9]) {
      const [d, ...more] = simulate(120, [[at, at + length]]).drops;
      assert.equal(more.length, 0);
      assert.equal(d!.kind, "dropout");
      assert.ok(Math.abs(d!.end - d!.start - length * 1000) <= 2000, `${length} s at ${at}: ${d!.end - d!.start}`);
      assert.ok(Math.abs(d!.start - T - at * 1000) <= 2000);
    }
  }
  const calm = simulate(3600, [], (s) => 15 + (s % 7) * 9);
  assert.deepEqual(calm.drops, []);
  assert.ok(calm.pings > 1700);
});

test("joins lag spikes that belong together", () => {
  const w = simulate(120, [], (s) => (s > 40 && s < 50 ? 400 : s > 90 && s < 92.1 ? 250 : 15));
  assert.deepEqual(w.drops.map((d) => [d.kind, d.worst]), [["spike", 400], ["spike", 250]]);
  assert.equal(w.usual, 15);
});

test("sleep and pauses aren't dropouts", () => {
  const log = new DropLog(T);
  log.ping(T);
  log.reply(T + 15, 15);
  log.ping(T + 2000);
  assert.equal(log.tick(T + 2100, true), false);
  assert.equal(log.tick(T + 3_600_000, true), true); // slept for an hour
  log.resume(T + 3_660_000); // then paused for a minute
  log.stop(T + 3_661_000);
  assert.deepEqual(log.watch.drops, []);
  assert.ok(log.watch.paused > 3_650_000);
  // One that was already under way ends where it was last seen.
  const b = new DropLog(T);
  b.ping(T);
  b.reply(T + 15, 15);
  b.ping(T + 2000);
  for (let t = 2000; t <= 8000; t += 250) b.tick(T + t, t < 5000);
  b.tick(T + 900_000, true);
  assert.equal(b.watch.drops.length, 1);
  assert.equal(b.watch.drops[0]!.end, T + 8000);
  assert.equal(b.watch.drops[0]!.offline, true);
});

test("reconnecting after sleep isn't a dropout", () => {
  /** Awake for a minute, asleep for an hour, then silent for `silence` seconds. */
  const wake = (silence: number, again = false) => {
    const log = new DropLog(T);
    const run = (from: number, to: number, dead: number) => {
      for (let t = from; t < to; t += 250) {
        log.tick(T + t, t >= dead);
        if (t % 2000 === 0) log.ping(T + t);
        if (log.waiting && t >= dead) log.reply(T + t + 15, 15);
      }
    };
    run(0, 60_000, 0);
    if (again) run(1_800_000, 1_810_000, Infinity); // woke briefly, never got online
    run(3_660_000, 3_900_000, 3_660_000 + silence * 1000);
    log.stop(T + 3_900_000);
    return log.watch;
  };
  for (const again of [false, true]) {
    for (const s of [0, 1, 12, 50]) {
      const w = wake(s, again);
      assert.deepEqual(w.drops, [], `${s} s`);
      assert.ok(Math.abs(w.paused - 3_600_000 - s * 1000) <= 2500, `${s} s: ${w.paused}`);
    }
  }
  // Without a connection for much longer, something is wrong after all.
  const [d, ...more] = wake(120).drops;
  assert.equal(more.length, 0);
  assert.ok(Math.abs(d!.start - T - 3_720_000) <= 2000 && Math.abs(d!.end - T - 3_780_000) <= 2000);
  // And once it's back, watching goes on as before.
  const log = new DropLog(T);
  log.tick(T + 60_000, true);
  log.ping(T + 60_100);
  log.reply(T + 63_000, 15);
  log.ping(T + 65_000);
  for (let t = 65_000; t < 70_000; t += 250) log.tick(T + t, true);
  log.reply(T + 70_000, 15);
  assert.deepEqual(log.watch.drops.map((x) => [x.start - T, x.end - T]), [[64_000, 70_000]]);
});

test("watches are kept, and junk is dropped", () => {
  let kept = "";
  const w: Watch = { start: T, end: T + 7_260_000, pings: 9, usual: 15, paused: 60_000, since: 5, drops: [{ kind: "dropout", start: T + 1, end: T + 65_001 }, { kind: "spike", start: T, end: T, worst: 300 }] };
  saveWatches({ getItem: () => null, setItem: (_, v) => void (kept = v) }, [w]);
  const [back] = loadWatches({ getItem: () => kept, setItem: () => {} });
  const { since: _, ...rest } = w;
  assert.deepEqual(back, rest);
  assert.equal(watchText([back!]), "Watched for 2 h: 1 dropout (1 min 5 s in total) and 1 lag spike.");
  assert.equal(dropouts([back!]).length, 1);
  for (const bad of ["{", "5", "[5,null,{}]", '[{"start":5,"end":1,"pings":1,"usual":1,"paused":0,"drops":[]}]']) assert.deepEqual(loadWatches({ getItem: () => bad, setItem: () => {} }), []);
  const [odd] = loadWatches({ getItem: () => '[{"start":1,"end":5,"pings":1,"usual":1,"paused":0,"drops":[{"kind":"<b>"},null]}]', setItem: () => {} });
  assert.deepEqual(odd!.drops, []);
  assert.deepEqual([400, 60_000, 3_600_000, 47 * 3_600_000, 48 * 3_600_000, 419.5 * 3_600_000].map(lasted), ["1 s", "1 min", "1 h", "47 h", "2 days", "17 days 11 h"]);
});

test("compares two tests", () => {
  const r = (download: number, upload: number, median: number, jitter: number) => ({ download, upload, ping: { median, min: 1, max: 99, jitter, spikes: 0, count: 20 }, downloadPing: null, uploadPing: null });
  const say = (a: Parameters<typeof r>, b: Parameters<typeof r>) => changes(r(...a), r(...b)).map((c) => [c.change, c.better]);
  assert.deepEqual(say([100, 20, 40, 1], [250, 10, 20, 2]), [["150% faster", true], ["50% slower", false], ["20 ms lower", true], ["About the same", null]]);
  assert.deepEqual(say([100, 0, 10, 1], [105, 5, 12, 9]), [["About the same", null], ["5.0 Mbps faster", true], ["About the same", null], ["8.0 ms higher", false]]);
  assert.deepEqual(say([0, 0, 0, 0], [0, 0, 0, 0]).map((c) => c[1]), [null, null, null, null]);
});

/** A session of 12 hours with 500 events: every fifth is a spike, every tenth dropout is this device's own. */
const busy = (): Watch => ({
  start: T, end: T + 12 * 3_600_000, pings: 9, usual: 15, paused: 0,
  drops: Array.from({ length: 500 }, (_, i): Drop => {
    const at = { start: T + i * 60_000, end: T + i * 60_000 + 2000 };
    return i % 5 === 0 ? { kind: "spike", ...at, worst: 1000 - i } : { kind: "dropout", ...at, ...(i % 10 === 1 && { offline: true }) };
  }),
});
const again = (ws: Watch[]) => cleanWatches(JSON.parse(JSON.stringify(packWatches(ws))));

test("events that don't fit when saved are still counted", () => {
  const w = busy();
  const says = watchText([w]);
  assert.equal(says, "Watched for 12 h: 400 dropouts (13 min 20 s in total) and 100 lag spikes.");
  const [back] = again([w]);
  assert.equal(back!.drops.length, 300);
  assert.equal(watchText([back!]), says);
  assert.equal(monitorNews([back!], false), monitorNews([w], false));
  assert.deepEqual(back!.cut, { dropouts: 160, spikes: 40, time: 320_000, own: 20, ownTime: 40_000, worst: 1000 });
  assert.deepEqual(again([back!]), [back], "saved again, nothing is counted twice");
  assert.equal(cutText(back!, (at) => `${(at - T) / 60_000} min`), "Only the latest 300 of 500 events are listed. The others were before 200 min, and are counted above.");
  assert.equal(cutText(w, String), "", "nothing is missing before it is saved");
});

test("the report counts events that didn't fit, and keeps the device's own apart", () => {
  const all = withoutOwn([busy()]);
  const cut = withoutOwn(again([busy()]));
  assert.deepEqual(cut.left, all.left);
  assert.deepEqual(all.left, { dropouts: 50, time: 100_000 });
  assert.equal(watchText(cut.watches), watchText(all.watches));
  // When they were isn't known, so they can't be put in a period that starts in the middle.
  const day = 86_400_000;
  assert.ok(watchedWithin(again([busy()]), 1, T + day - 1)[0]!.cut);
  assert.ok(!("cut" in watchedWithin(again([busy()]), 1, T + day + 1)[0]!));
});

test("older saved sessions with a full list say that there may have been more", () => {
  const [old] = cleanWatches([{ ...busy(), drops: busy().drops.slice(-300) }]);
  assert.ok(!("cut" in old!));
  assert.match(cutText(old!, () => "3 AM"), /^Only the latest 300 events are kept\. There may have been more before 3 AM\.$/);
  const few = { ...busy(), drops: busy().drops.slice(-299) };
  assert.equal(cutText(few, String), "");
  for (const cut of [5, null, {}, { dropouts: 1 }, { dropouts: 1, spikes: 0, time: "5", own: 0, ownTime: 0, worst: 0 }, { dropouts: 1, spikes: 0, time: 5, own: 2, ownTime: 0, worst: 0 }])
    assert.deepEqual(cleanWatches([{ ...few, cut }]), [few], JSON.stringify(cut));
});

test("a freeze from before the events that were kept isn't called unmatched", () => {
  const w = { ...busy(), froze: [T + 61_000, T + 400 * 60_000] };
  assert.equal(frozeCount(w), "2 of 2 freezes matched trouble here.");
  assert.equal(frozeCount(again([w])[0]!), "1 of 1 freeze matched trouble here.");
});

test("a quiet session is saved every 30 seconds, and at once when something happens", () => {
  const w = (seconds: number, more: Partial<Watch> = {}): Watch => ({ start: T, end: T + seconds * 1000, pings: 1, usual: 1, paused: 0, drops: [], ...more });
  const drop: Drop = { kind: "dropout", start: T, end: T + 5 };
  assert.equal(worthSaving(undefined, w(2)), true);
  assert.equal(worthSaving(w(2), w(31)), false);
  assert.equal(worthSaving(w(2), w(32)), true);
  assert.equal(worthSaving(w(2), w(4, { drops: [drop] })), true);
  assert.equal(worthSaving(w(2), w(4, { froze: [T + 3000] })), true);
  assert.equal(worthSaving(w(2), { ...w(4), start: T + 1 }), true);
});

test("a restart of the site isn't a dropout, but what stays silent after a minute is", () => {
  const begin = () => {
    const log = new DropLog(T);
    log.ping(T);
    log.reply(T + 15, 15);
    log.tick(T + 1000, true);
    return log;
  };
  const run = (log: DropLog, from: number, to: number) => { for (let t = from; t <= to; t += 250) { log.tick(T + t, true); log.ping(T + t); } };
  const brief = begin();
  brief.restarted(T + 1000);
  assert.deepEqual([brief.restarting, brief.waking], [true, false]);
  run(brief, 1250, 21_000);
  brief.reply(T + 21_000, 15);
  assert.deepEqual([brief.watch.drops, brief.watch.paused, brief.restarting], [[], 20_000, false]);

  const long = begin();
  long.restarted(T + 1000);
  run(long, 1250, 40_000);
  long.restarted(T + 40_000); // said again without an answer between, which buys no more time
  run(long, 40_250, 91_000);
  long.reply(T + 91_000, 15);
  assert.deepEqual(long.watch.drops.map((d) => [d.start - T, d.end - T]), [[61_000, 91_000]]);
  assert.equal(long.watch.paused, 60_000);

  // Silence from before it was said counts.
  const late = begin();
  late.ping(T + 2000);
  for (let t = 1250; t <= 8000; t += 250) late.tick(T + t, true);
  late.restarted(T + 8000);
  late.reply(T + 9000, 15); // nothing was asked yet
  run(late, 9000, 10_000);
  late.reply(T + 10_000, 15);
  assert.deepEqual(late.watch.drops.map((d) => d.end - T), [8000]);
  assert.equal(late.watch.paused, 2000);
});
