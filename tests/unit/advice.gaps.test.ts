// Limits in the advice, Wi-Fi check, plan and alerts that no other test noticed.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { suggestLimit } from "../../web/alerts.ts";
import { deviceVerdict } from "../../web/device.ts";
import { diagnose } from "../../web/diagnose.ts";
import { cleanPlan, NO_PLAN, planText } from "../../web/plan.ts";
import { NEW_CHECK, wifiVerdict } from "../../web/wifi.ts";

const ping = (median: number): Latency => ({ median, min: median, max: median, jitter: 1, spikes: 0, count: 20 });
const link = (over: Partial<Result> = {}): Result => ({ ping: ping(20), download: 200, upload: 20, downloadPing: null, uploadPing: null, ...over });
const VPN = "Turn off any VPN and test again";

test("a delay that mostly comes from load is blamed on the load, from 60 ms added", () => {
  const at = (busy: number) => {
    const d = diagnose(link({ ping: ping(100), downloadPing: ping(busy), uploadPing: ping(busy) }));
    return [d.advice.some((a) => a.title === VPN), d.advice.some((a) => a.title.includes("Smart Queue")), /climbs from 100/.test(d.headline)];
  };
  assert.deepEqual(at(150), [false, false, false]);
  assert.deepEqual(at(159), [true, false, false]);
  assert.deepEqual(at(160), [false, true, true]);
});

test("a room exactly 20% slower in tests that overlap is too varied to tell", () => {
  const v = wifiVerdict([link({ download: 120 }), link({ download: 80 })], [link({ download: 80 }), link({ download: 80 })], NEW_CHECK, NO_PLAN)!;
  assert.equal(v.headline, "The tests varied too much to tell.");
});

test("plans under 1 Mbps are compared with too", () => {
  const plan = { download: 0.5, upload: 0.5 };
  const says = (speed: number) => {
    const all = [1, 2].map(() => link({ download: speed, upload: speed }));
    return wifiVerdict(all, all, NEW_CHECK, plan)!.notes.at(-1)!;
  };
  assert.match(says(0.25), /^Even by the router you got 50% of your plan's download speed and 50% of your plan's upload speed\./);
  assert.match(says(0.5), /^You got close to your plan's speed by the router/);
  assert.equal(planText(link({ download: 0.25, upload: 0.5 }), plan), "You got 50% of the download speed and 100% of the upload speed you pay for.");
  assert.deepEqual(cleanPlan({ download: 0.01, upload: 0.009 }), { download: 0.01, upload: 0 });
});

test("a suggested alert limit has as many digits as the speeds shown", () => {
  const limits = [0.17, 0.5, 2.05, 15].map((download) => suggestLimit([link({ download })], NO_PLAN));
  assert.deepEqual(limits, [0.12, 0.35, 1.4, 11]);
  assert.equal(suggestLimit([], { download: 14.9, upload: 0 }), 10);
});

test("neither check judges tests on mobile data", () => {
  const r = { ping: { median: 12, min: 11, max: 20, jitter: 1, spikes: 0, count: 20 }, download: 100, upload: 20, downloadPing: null, uploadPing: null };
  assert.match(wifiVerdict([r, r], [r, r], NEW_CHECK, { download: 0, upload: 0 }, false, { mobile: true })!.headline, /ran on mobile data/);
  assert.match(deviceVerdict({ at: 1, name: "", tests: [r, r] }, [r, r], false, { mobile: true })!.headline, /ran on mobile data/);
});
