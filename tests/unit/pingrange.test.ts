import test from "node:test";
import assert from "node:assert/strict";
import { LONG_PING_MS, measurePing } from "../../engine/ping.ts";
import { usual } from "../../engine/stats.ts";
import type { Session } from "../../engine/types.ts";
import { usualRange } from "../../web/format.ts";
import { decode, encode } from "../../web/record.ts";

/** Runs the idle pings on a made-up clock, with answers that take `rtt(ms since the start)`. */
async function run(t: test.TestContext, pings: number, rtt: (at: number) => number) {
  let now = 0;
  const asked: number[] = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "clearResourceTimings", () => {});
  t.mock.method(performance, "getEntriesByName", () => []);
  t.mock.method(globalThis, "setTimeout", ((f: () => void, ms = 0) => { now += ms; queueMicrotask(f); return 0; }) as unknown as typeof setTimeout);
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  t.mock.method(globalThis, "fetch", async () => { asked.push(now); now += rtt(now); return new Response("{}"); });
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: "https://speed.test/" }, configurable: true });
  try {
    const live: number[] = [];
    const found = await measurePing({ test: "https://speed.test/api/test/1", pings } as Session, (ms) => live.push(ms));
    return { found, live, asked: asked.slice(1), took: now }; // the first only opens the connection
  } finally {
    if (had) Object.defineProperty(globalThis, "location", had); else delete (globalThis as { location?: unknown }).location;
  }
}

test("idle pings are spread over about 5 seconds", async (t) => {
  const { asked, live, took } = await run(t, 50, () => 15);
  assert.equal(live.length, 50);
  assert.ok(asked.slice(1).every((at, i) => at - asked[i]! === 100), String(asked));
  assert.ok(took > 4900 && took < 5100, String(took));
});

test("a hiccup of half a second neither moves ping nor its range", async (t) => {
  const { found } = await run(t, 50, (at) => (at > 2000 && at < 2500 ? 300 : 15));
  assert.deepEqual([found.median, found.low, found.high, found.max], [15, 15, 15, 300]);
});

test("a slow link gets fewer pings, but never under 10", async (t) => {
  const slow = await run(t, 50, () => 270);
  assert.ok(slow.live.length < 20 && slow.took < 5700, `${slow.live.length} in ${slow.took} ms`);
  t.mock.restoreAll();
  assert.equal((await run(t, 50, () => 800)).live.length, 10);
});

test("the one-minute test stops idle pings in time for a minute of transfer", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "clearResourceTimings", () => {});
  t.mock.method(performance, "getEntriesByName", () => []);
  t.mock.method(globalThis, "setTimeout", ((f: () => void, ms = 0) => { now += ms; queueMicrotask(f); return 0; }) as unknown as typeof setTimeout);
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  t.mock.method(globalThis, "fetch", async () => { now += 3000; return new Response("{}"); });
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: "https://speed.test/" }, configurable: true });
  try {
    const live: number[] = [];
    const found = await measurePing({ test: "https://speed.test/api/test/1", pings: 10, long: "download" } as Session, (ms) => live.push(ms));
    assert.ok(live.length >= 1 && live.length < 10, `${live.length} pings`);
    assert.ok(now <= LONG_PING_MS + 3000 + 30, `${now} ms`);
    assert.equal(found.count, live.length);
  } finally {
    if (had) Object.defineProperty(globalThis, "location", had); else delete (globalThis as { location?: unknown }).location;
  }
});

test("the range leaves out a tenth at each end", () => {
  assert.deepEqual(usual(Array.from({ length: 50 }, (_, i) => 50 - i)), { low: 6, high: 45 });
  assert.deepEqual(usual([7]), { low: 7, high: 7 });
  assert.equal(usualRange({ low: 14.2, high: 17.8 }), "14 to 18");
  assert.equal(usualRange({ low: 14.2, high: 14.4 }), "14");
  assert.equal(usualRange({}), "");
});

test("the range is saved and shared, only for the idle ping, and checked", () => {
  const good = "1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50,14,18_n_n";
  const e = decode(good)!;
  assert.deepEqual([e.result.ping.low, e.result.ping.high], [14, 18]);
  assert.equal(encode(e), good);
  const older = decode("1_mjq2k1c0_94.2_18.1_15,13,30,1,0,20_n_n")!;
  assert.equal("low" in older.result.ping, false);
  for (const bad of ["15,13,30,1,0,50,14", "15,13,30,1,0,50,12,18", "15,13,30,1,0,50,16,18", "15,13,30,1,0,50,14,14.5", "15,13,30,1,0,50,14,31", "15,13,30,1,0,50,14,18,20"])
    assert.equal(decode(`1_mjq2k1c0_94.2_18.1_${bad}_n_n`), null, bad);
  assert.equal(decode("1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50_15,13,30,1,0,50,14,18_n"), null);
});
