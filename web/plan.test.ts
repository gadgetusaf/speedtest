import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose } from "./diagnose.ts";
import { loadPlan, NO_PLAN, planText, savePlan } from "./plan.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const result = (download: number, upload: number) => ({ download, upload, ping, downloadPing: ping, uploadPing: ping });
const titles = (r: ReturnType<typeof result>, plan = NO_PLAN) => diagnose(r, plan).advice.map((a) => a.title).join("; ");

test("says how much of the plan a test reached", () => {
  assert.equal(planText(result(690, 188), { download: 1000, upload: 200 }), "You got 69% of the download speed and 94% of the upload speed you pay for.");
  assert.equal(planText(result(50, 50), { download: 0, upload: 100 }), "You got 50% of the upload speed you pay for.");
  assert.equal(planText(result(50, 50), NO_PLAN), null);
});

test("advice follows the plan", () => {
  assert.equal(titles(result(300, 100)), "");
  assert.match(titles(result(300, 100), { download: 1000, upload: 100 }), /30% of the download/);
  assert.equal(titles(result(800, 100), { download: 1000, upload: 100 }), "", "close enough to the plan");
  // Slow, but exactly what they pay for: calling the provider won't help.
  assert.match(titles(result(10, 2)), /Compare your download and upload/);
  assert.match(titles(result(10, 2), { download: 10, upload: 2 }), /Only a faster plan/);
  // Slow both ways, but only one direction's plan is known.
  assert.match(titles(result(10, 2), { download: 10, upload: 0 }), /Compare your upload/);
});

test("ignores damaged or odd saved plans", () => {
  const store = (value: string | null) => ({ getItem: () => value, setItem() {} });
  for (const bad of [null, "", "[]", "7", '{"download":"x","upload":-5}', '{"download":1e99}']) assert.deepEqual(loadPlan(store(bad)), NO_PLAN);
  let saved = "";
  savePlan({ getItem: () => null, setItem: (_, v) => void (saved = v) }, { download: 500, upload: NaN });
  assert.deepEqual(loadPlan(store(saved)), { download: 500, upload: 0 });
});
