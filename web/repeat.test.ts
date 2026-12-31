import assert from "node:assert/strict";
import { test } from "node:test";
import { dataText, gb } from "./repeat.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };

test("estimates the data that repeating will use", () => {
  const r = { download: 692, upload: 188, ping, downloadPing: null, uploadPing: null };
  assert.equal(dataText(r, 30), "At your last speeds, that's up to 1.2 GB a test, or 28 GB over 12 hours.");
  assert.deepEqual([0.001, 0.25, 0.996, 3.14, 144.4].map(gb), ["under 10 MB", "250 MB", "1.0 GB", "3.1 GB", "144 GB"]);
});
