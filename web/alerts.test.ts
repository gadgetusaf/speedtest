import assert from "node:assert/strict";
import { test } from "node:test";
import { isSlow, suggestLimit } from "./alerts.ts";
import { NO_PLAN } from "./plan.ts";
import { inkOn } from "./site.ts";

const r = (download: number) => ({ download, upload: 1, ping: { median: 1, min: 1, max: 1, jitter: 0, spikes: 0, count: 1 }, downloadPing: null, uploadPing: null });

test("suggests a limit from the plan, or from what is usual", () => {
  assert.equal(suggestLimit([r(100)], { download: 500, upload: 0 }), 350);
  assert.equal(suggestLimit([r(100), r(300), r(200)], NO_PLAN), 140);
  assert.equal(suggestLimit([r(5)], NO_PLAN), 3.5);
  assert.equal(suggestLimit([], NO_PLAN), 0);
  assert.deepEqual([isSlow(r(99), 100), isSlow(r(100), 100), isSlow(r(1), 0)], [true, false, false]);
});

test("picks readable text for any button color", () => {
  assert.deepEqual(["#ffffff", "#ffd400", "#0a7d4f", "#000080"].map(inkOn), ["#000000", "#000000", "#ffffff", "#ffffff"]);
});
