// What a speed means for things people do, worked out by hand.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { duration, everyday } from "../../web/everyday.ts";
import { bytesNote } from "../../web/limit.ts";
import { site } from "../../web/site.ts";

const ping = { median: 10, min: 9, max: 12, jitter: 1, spikes: 0, count: 20 };
const at = (download: number, upload: number): Result => ({ ping, download, upload, downloadPing: null, uploadPing: null });
const takes = (r: Result) => everyday(r).map((e) => e.takes);

test("times read as people say them, at every edge", () => {
  for (const [seconds, text] of [
    [0, "under a second"], [0.99, "under a second"], [1, "1 second"], [59.4, "59 seconds"], [59.6, "1 minute"],
    [3569, "59 minutes"], [3570, "1 hour"], [5400, "1.5 hours"], [36_000, "10 hours"], [47 * 3600, "47 hours"],
    [48 * 3600, "2 days"], [86_400 * 400, "over a year"], [Infinity, "over a year"], [NaN, "over a year"],
  ] as const) assert.equal(duration(seconds), text, `${seconds} s`);
});

test("a usual line", () => {
  assert.deepEqual(takes(at(100, 20)), ["2 hours", "5 minutes", "20 minutes", "6 screens"]);
});

test("very slow and very fast ones", () => {
  assert.deepEqual(takes(at(1, 0)), ["9 days", "9 hours", "over a year", "not quite one"]);
  assert.deepEqual(takes(at(40_000, 40_000)), ["20 seconds", "under a second", "under a second", "over 50 screens"]);
  assert.equal(takes(at(15, 1))[3], "1 screen");
});

test("the speed as download programs show it", () => {
  const says = (mbps: number) => bytesNote("this", mbps).replace("Download programs often count in megabytes. There, this reads ", "");
  for (const [mbps, text] of [
    [300, "about 38 MB/s."], [8, "about 1.0 MB/s."], [37.6, "about 4.7 MB/s."], [79.6, "about 10 MB/s."], [9000, "about 1,125 MB/s."],
    [7.9, "about 990 KB/s."], [1, "about 130 KB/s."], [0.1, "about 10 KB/s."], [0.09, ""], [0, ""],
  ] as const) assert.equal(says(mbps), text, `${mbps} Mbps`);
  site.limits.download = 300;
  try {
    assert.equal(says(300), "at least 37 MB/s.", "never more than was measured");
    assert.equal(says(200), "about 25 MB/s.");
  } finally {
    site.limits.download = 0;
  }
});

test("where this site's server was the limit, the times are the most it can take", () => {
  site.limits.download = 100;
  try {
    assert.deepEqual(takes(at(100, 20)), ["2 hours or less", "5 minutes or less", "20 minutes", "6 screens or more"]);
  } finally {
    site.limits.download = 0;
  }
});
