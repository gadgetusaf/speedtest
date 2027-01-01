import assert from "node:assert/strict";
import { test } from "node:test";
import { axisTicks, gaugePosition, ms, speed, refusalText } from "./format.ts";

test("numbers get sensible precision", () => {
  assert.deepEqual([0.944, 9.44, 99.94, 99.96, 1434.9].map(speed), ["0.94", "9.4", "99.9", "100", "1,435"]);
  assert.deepEqual([0.34, 9.96, 1234].map(ms), ["0.3", "10", "1,234"]);
});

test("gauge position is clamped and even between stops", () => {
  assert.deepEqual([-1, 0, 5, 75, 2500, 40000].map(gaugePosition), [0, 0, 1 / 8, 3.5 / 8, 1, 1]);
});

test("axis ticks are round and cover the maximum", () => {
  assert.deepEqual(axisTicks(0), [0, 1]);
  assert.deepEqual(axisTicks(94), [0, 25, 50, 75, 100]);
  assert.deepEqual(axisTicks(1), [0, 0.25, 0.5, 0.75, 1]);
  for (const max of [0.3, 7, 101, 940, 38000]) assert.ok(axisTicks(max).at(-1)! >= max);
});

test("a refusal says how long to wait", () => {
  assert.match(refusalText({ reason: "hourly", retryAfter: 61 }), /in about 2 minutes/);
  assert.match(refusalText({ reason: "hourly", retryAfter: 60 }), /in about 1 minute\./);
  assert.match(refusalText({ reason: "daily", retryAfter: 5 * 3600 }), /resets in about 5 hours/);
  assert.match(refusalText({ reason: "client_daily", retryAfter: 5 * 3600 }), /its share .* in about 5 hours/);
  assert.match(refusalText({ reason: "new", retryAfter: 3600 }), /in about 1 hour\./);
});
