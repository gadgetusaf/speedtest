import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../engine/index.ts";
import { site } from "./site.ts";
import { diagnose } from "./diagnose.ts";

const ping = (median: number, spikes = 0, max = median) => ({ median, min: median, max, jitter: 1, spikes, count: 20 });
const link = (over: Partial<Result> = {}): Result => ({
  ping: ping(20), download: 200, upload: 20, downloadPing: ping(25), uploadPing: ping(28), ...over,
});
const levels = (r: Result) => diagnose(r).ratings.map((x) => x.level).join(" ");

test("grade bands use the ping added by the worse direction", () => {
  const grade = (added: number) => diagnose(link({ uploadPing: ping(20 + added) })).busy!.grade;
  assert.deepEqual([4, 6, 29.9, 30, 59, 60, 199, 200, 399, 400].map((a) => grade(a)), ["A", "A", "A", "B", "B", "C", "C", "D", "D", "F"]);
  assert.equal(diagnose(link({ downloadPing: ping(18), uploadPing: ping(24) })).busy!.grade, "A+");
  assert.equal(diagnose(link({ downloadPing: ping(300) })).busy!.during, "downloading");
  assert.equal(diagnose(link({ uploadPing: ping(300) })).busy!.during, "uploading");
  const both = diagnose(link({ downloadPing: ping(290), uploadPing: ping(300) }));
  assert.equal(both.busy!.during, "busy");
  assert.match(both.advice[1]!.title, /downloads and uploads/);
});

test("a healthy link gets no advice", () => {
  const d = diagnose(link());
  assert.equal(levels(link()), "Good Good Good");
  assert.deepEqual(d.advice, []);
  assert.match(d.headline, /several 4K.*responsive when busy/);
});

test("a fast but bloated link blames load, not speed", () => {
  const r = link({ uploadPing: ping(350) });
  const d = diagnose(r);
  assert.equal(levels(r), "Good Poor Poor");
  assert.match(d.ratings[1]!.why, /Fine on its own, but ping hits 350 ms/);
  assert.match(d.advice[0]!.detail, /180 Mbps down and 18\.0 up/);
  assert.match(d.advice[1]!.title, /Pause uploads/);
});

test("a distant link blames idle ping", () => {
  const r = link({ ping: ping(320), downloadPing: ping(322), uploadPing: ping(325) });
  assert.equal(levels(r), "Good Poor Poor");
  assert.match(diagnose(r).ratings[2]!.why, /even when idle/);
  assert.match(diagnose(r).headline, /320 ms even when idle/);
  assert.doesNotMatch(diagnose(r).headline, /responsive/);
  assert.deepEqual(diagnose(r).advice.map((a) => a.title), ["Turn off any VPN and test again"]);
});

test("slow links are rated on speed", () => {
  assert.equal(levels(link({ download: 4, upload: 0.8 })), "Poor Poor Poor");
  assert.equal(levels(link({ download: 10, upload: 2 })), "Fair Fair Good");
  assert.match(diagnose(link({ upload: 2 })).advice[0]!.title, /your upload with/);
});

test("slow links hear about their plan first", () => {
  const r = link({ download: 4, upload: 0.8, uploadPing: ping(114) });
  assert.match(diagnose(r).advice[0]!.title, /plan you pay for/);
});

test("spiky ping is caught even when the median is fine", () => {
  const r = link({ ping: ping(29, 6, 125) });
  assert.equal(levels(r), "Good Good Fair");
  assert.match(diagnose(r).advice[0]!.detail, /6 of 60 pings spiked/);
});

test("short dropouts during transfers are caught", () => {
  // Measured on a simulated link that cuts out for 300 ms every 2 s.
  const p = (median: number, spikes: number, count: number, max: number) => ({ ...ping(median, spikes, max), count });
  const r = link({ ping: p(33, 1, 20, 330), downloadPing: p(34, 4, 52, 301), uploadPing: p(35, 4, 59, 327) });
  assert.equal(levels(r), "Good Fair Fair");
  assert.match(diagnose(r).headline, /unsteady: ping jumps as high as 330 ms/);
  assert.match(diagnose(r).advice[0]!.title, /cable/);
});

test("one stray spike is not called unsteady", () => {
  assert.equal(levels(link({ downloadPing: ping(25, 1, 90) })), "Good Good Good");
});

test("no busy ping means no grade, and no claim about load", () => {
  const d = diagnose(link({ downloadPing: null, uploadPing: null }));
  assert.equal(d.busy, null);
  assert.doesNotMatch(d.headline, /busy/);
  assert.doesNotMatch(d.ratings.map((x) => x.why).join(), /busy/);
});

test("advice is capped at three", () => {
  const r = link({ ping: ping(200, 6, 900), download: 3, upload: 0.5, uploadPing: ping(900) });
  assert.equal(diagnose(r).advice.length, 3);
});

test("without busy ping, nothing about it is said", () => {
  const p = (median: number, spikes = 0) => ({ median, min: median - 1, max: median + 200, jitter: 1, spikes, count: 20 });
  const r = { download: 900, upload: 240, ping: p(15), downloadPing: p(140, 9), uploadPing: p(180, 9) };
  assert.equal(diagnose(r).busy?.grade, "C");
  site.busyPing = false;
  try {
    const d = diagnose(r);
    assert.equal(d.busy, null);
    assert.deepEqual(d.advice, []);
    assert.deepEqual(d.ratings.map((x) => x.level), ["Good", "Good", "Good"]);
    assert.doesNotMatch(JSON.stringify([d.headline, d.ratings]), /busy|140|180/);
  } finally {
    site.busyPing = true;
  }
});
