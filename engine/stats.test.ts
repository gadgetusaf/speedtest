import assert from "node:assert/strict";
import { test } from "node:test";
import { elapsed, latency, recent, throughput } from "./stats.ts";

// 1 Mbps is 125 bytes per ms.
const line = (from: number, to: number, bytes: number, mbps: number) => {
  const out = [];
  for (let t = from; t <= to; t += 100) out.push({ t, bytes: bytes + (t - from) * 125 * mbps });
  return out;
};

test("throughput ignores idle time and warm-up", () => {
  const idle = [{ t: 0, bytes: 0 }, { t: 100, bytes: 0 }, { t: 200, bytes: 0 }];
  const ramp = line(300, 1200, 1000, 10);
  const steady = line(1300, 5000, ramp.at(-1)!.bytes + 125_000, 100);
  assert.equal(throughput([...idle, ...ramp, ...steady], 1100), 100);
});

test("throughput includes stalls after warm-up", () => {
  const moving = line(0, 2000, 0, 100);
  const stalled = line(2100, 4000, moving.at(-1)!.bytes, 0);
  assert.equal(throughput([...moving, ...stalled], 1000), 100 / 3);
});

test("throughput refuses to invent a number", () => {
  assert.throws(() => throughput([], 0), /No data/);
  assert.throws(() => throughput(line(0, 1000, 0, 0), 0), /No data/);
  assert.throws(() => throughput(line(0, 1000, 0, 10), 2000), /warm-up/);
});

test("elapsed starts when data starts flowing", () => {
  assert.equal(elapsed([{ t: 0, bytes: 0 }, { t: 500, bytes: 0 }, { t: 900, bytes: 5 }]), 400);
  assert.equal(elapsed([{ t: 0, bytes: 0 }]), 0);
});

test("recent covers only the window", () => {
  const slow = line(0, 5000, 0, 10);
  const fast = line(5100, 7000, slow.at(-1)!.bytes, 50);
  assert.equal(recent([...slow, ...fast]), 50);
  assert.equal(recent([]), 0);
});

test("latency separates spikes from typical jitter", () => {
  // Recorded on an iPhone over a VPN.
  const rtts = [29, 28, 27, 29, 33, 125, 29, 29, 27, 30, 89, 95, 29, 94, 29, 28, 29, 79, 29, 87];
  assert.deepEqual(latency(rtts), { median: 29, min: 27, max: 125, jitter: 1, spikes: 6, count: 20 });
});

test("latency of an even, steady series", () => {
  assert.deepEqual(latency([10, 14, 12, 16]), { median: 13, min: 10, max: 16, jitter: 2, spikes: 0, count: 4 });
  assert.throws(() => latency([]), /No latency/);
});
