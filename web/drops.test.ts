import assert from "node:assert/strict";
import { test } from "node:test";
import { changes } from "./compare.ts";
import { DropLog, dropouts, lasted, loadWatches, saveWatches, type Watch, watchText } from "./drops.ts";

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
