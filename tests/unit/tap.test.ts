// Reading a chart with the keys.
import assert from "node:assert/strict";
import { test } from "node:test";
import { steer } from "../../web/tap.ts";

/** Presses a key; says where the reading went, and if the page was kept from using the key too. */
function press(key: string, at: number | null, last: number, more: { held?: object; step?: number; from?: number | null } = {}) {
  let kept = false;
  const e = { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...more.held, preventDefault() { kept = true; } };
  return [steer(e as unknown as KeyboardEvent, at, last, more.step, more.from), kept];
}

test("arrows step through a chart, and stop at its ends", () => {
  assert.deepEqual(press("ArrowRight", 3, 9), [4, true]);
  assert.deepEqual(press("ArrowLeft", 3, 9), [2, true]);
  assert.deepEqual(press("ArrowRight", 9, 9), [9, true]);
  assert.deepEqual(press("ArrowLeft", 0, 9), [0, true]);
  assert.deepEqual(press("Home", 3, 9), [0, true]);
  assert.deepEqual(press("End", 3, 9), [9, true]);
  assert.deepEqual(press("ArrowLeft", 29, 4), [4, true], "most of the tests were deleted meanwhile");
});

test("the first arrow begins at an end, or steps from where it is told", () => {
  assert.deepEqual(press("ArrowRight", null, 9), [0, true]);
  assert.deepEqual(press("ArrowLeft", null, 9), [9, true]);
  assert.deepEqual(press("ArrowRight", null, 10, { step: 0.5, from: 0 }), [0.5, true]);
  assert.deepEqual(press("ArrowLeft", null, 10, { step: 0.5, from: 0 }), [0, true]);
});

test("the browser keeps its own keys: Back with Alt or Command, Tab and the rest", () => {
  for (const held of [{ altKey: true }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) assert.deepEqual(press("ArrowLeft", 3, 9, { held }), [3, false], JSON.stringify(held));
  for (const key of ["Tab", "ArrowDown", " ", "a"]) assert.deepEqual(press(key, 3, 9), [3, false], key);
  assert.deepEqual(press("Escape", 3, 9), [null, false]);
});
