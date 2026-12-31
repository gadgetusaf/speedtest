// When a test may end before its time: only if the rest would hardly change the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { steadyPing, steadySpeed, throughput } from "../../engine/stats.ts";
import type { Sample } from "../../engine/types.ts";
import { dialPosition, FAST_TICKS, GAUGE_TICKS, gaugeTicks } from "../../web/format.ts";

/** Samples of a link with this speed at each moment, from the first byte on. */
function link(mbps: (ms: number) => number, until: number, every = 100): Sample[] {
  const samples: Sample[] = [{ t: 1000, bytes: 0 }];
  for (let ms = every, bytes = 0; ms <= until; ms += every) samples.push({ t: 1000 + ms, bytes: (bytes += (mbps(ms) * every * 1000) / 8) });
  return samples;
}
/** When the test would end, in ms, and with what result. */
function end(mbps: (ms: number) => number, every = 100) {
  const all = link(mbps, 10_000, every);
  const at = all.findIndex((_, i) => steadySpeed(all.slice(0, i + 1), 2000));
  return at < 0 ? null : { ms: all[at]!.t - 1000, mbps: throughput(all.slice(0, at + 1), 2000), whole: throughput(all, 2000) };
}

test("a steady link ends 3 seconds after warm-up, with the right speed", () => {
  for (const speed of [1, 100, 940, 10_000]) {
    const e = end(() => speed)!;
    assert.equal(e.ms, 5000);
    assert.ok(Math.abs(e.mbps / speed - 1) < 1e-9);
  }
});

test("a slow start within warm-up doesn't matter, one after it does", () => {
  assert.equal(end((ms) => (ms < 1900 ? 50 : 900))!.ms, 5000);
  const late = end((ms) => (ms < 4000 ? 450 : 900));
  assert.ok(late === null || Math.abs(late.mbps / late.whole - 1) < 0.05, JSON.stringify(late));
});

test("a speed that climbs, jumps, or stops for a moment gets the whole test", () => {
  assert.equal(end((ms) => ms / 20), null, "climbs");
  assert.equal(end((ms) => (Math.floor(ms / 1000) % 2 ? 80 : 120)), null, "jumps");
  assert.equal(end((ms) => (ms % 2000 < 300 ? 0 : 100)), null, "stops");
  assert.equal(end(() => 0), null, "nothing arrives");
});

test("samples too far apart to see that aren't trusted", () => {
  assert.equal(end(() => 100, 600), null);
  assert.equal(end(() => 100, 500)!.ms, 5000);
});

test("whenever it ends early, the result is close to that of the whole test", () => {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let early = 0;
  for (let run = 0; run < 300; run++) {
    const [wobble, drift] = [random() * 0.3, (random() - 0.5) * 0.2];
    const e = end((ms) => 500 * (1 + (random() - 0.5) * wobble) * (1 + (drift * ms) / 10_000));
    if (!e) continue;
    early++;
    assert.ok(Math.abs(e.mbps / e.whole - 1) < 0.06, JSON.stringify({ run, wobble, drift, e }));
  }
  assert.ok(early > 100, `${early} ended early`);
});

test("pings must be many, and no longer climbing", () => {
  assert.equal(steadyPing(Array(19).fill(10)), false);
  assert.equal(steadyPing(Array(20).fill(10)), true);
  assert.equal(steadyPing(Array.from({ length: 30 }, (_, i) => 20 + i * 5)), false);
  assert.equal(steadyPing([...Array(29).fill(20), 400]), true, "one spike");
});

test("the dial grows only for speeds beyond its end", () => {
  assert.equal(gaugeTicks(2500), GAUGE_TICKS);
  assert.equal(gaugeTicks(2501), FAST_TICKS);
  FAST_TICKS.forEach((t, i) => assert.equal(dialPosition(t, FAST_TICKS), i / 8));
  assert.equal(dialPosition(40_000, FAST_TICKS), 1);
});
