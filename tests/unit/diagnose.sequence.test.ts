import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { type Diagnosis, diagnose, fair } from "../../web/diagnose.ts";
import { NO_PLAN, type Plan } from "../../web/plan.ts";
import { decode, encode, settle } from "../../web/record.ts";
import { site } from "../../web/site.ts";

const ping = (median: number, spikes = 0, max = median, count = 20): Latency => ({ median, min: median, max, jitter: 1, spikes, count });
const link = (over: Partial<Result> = {}): Result => ({
  ping: ping(20), download: 200, upload: 20, downloadPing: ping(25), uploadPing: ping(28), ...over,
});
/** Any attempt to write to a frozen object throws, since modules are strict. */
const freeze = <T>(value: T): T => {
  if (value && typeof value === "object") Object.values(Object.freeze(value)).forEach(freeze);
  return value;
};
const titles = (d: Diagnosis) => d.advice.map((a) => a.title);
const levels = (d: Diagnosis) => d.ratings.map((r) => r.level).join(" ");
const why = (d: Diagnosis, name: string) => d.ratings.find((r) => r.name === name)!.why;

const QUEUE = "Look for “Smart Queue” or “QoS” in your router's settings";
const CABLE = "Try a network cable, or move closer to the router";
const VPN = "Turn off any VPN and test again";
const PAUSE = {
  downloading: "Pause big downloads during calls and games",
  uploading: "Pause uploads during calls and games",
  busy: "Pause big downloads and uploads during calls and games",
};

/** Slow, bloated, spiky and distant at once: every kind of advice applies. */
const awful = () => link({ ping: ping(200, 6, 900), download: 3, upload: 0.5, uploadPing: ping(900) });

const measuresBusy = site.busyPing;
afterEach(() => {
  site.busyPing = measuresBusy;
});

// --- One phase of the test fails and the other doesn't ---

for (const [lost, kept, during] of [["uploadPing", "downloadPing", "downloading"], ["downloadPing", "uploadPing", "uploading"]] as const) {
  test(`no ${lost}: the grade comes from the phase that worked`, () => {
    assert.deepEqual(diagnose(link({ [lost]: null, [kept]: ping(120) })).busy, { grade: "C", added: 100, ping: 120, during });
  });

  test(`no ${lost}: the advice names only the direction that was measured`, () => {
    assert.deepEqual(titles(diagnose(link({ [lost]: null, [kept]: ping(120) }))), [QUEUE, PAUSE[during]]);
  });

  test(`no ${lost}: a good link may still be called steady when busy`, () => {
    const d = diagnose(link({ [lost]: null }));
    assert.equal(why(d, "Online games"), "Ping is low and stays low when the connection is busy.");
    assert.equal(why(d, "Video calls"), "Enough speed for HD both ways, with little delay.");
  });

  test(`no ${lost}: its missing pings are left out of the spike count`, () => {
    const d = diagnose(link({ [lost]: null, [kept]: ping(25, 4, 140, 30) }));
    assert.equal(d.advice[0]?.detail, "4 of 50 pings spiked, which often means weak or crowded Wi-Fi. If you use a VPN, test with it off too.");
  });
}

test("both busy phases lost: a fast link is judged on idle ping, and says so", () => {
  const d = diagnose(link({ downloadPing: null, uploadPing: null }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once.");
  assert.equal(why(d, "Video calls"), "Enough speed for HD both ways, with little delay when idle.");
  assert.equal(why(d, "Online games"), "Ping is low when idle.");
});

test("both busy phases lost: a high idle ping is still reported", () => {
  const d = diagnose(link({ ping: ping(400), downloadPing: null, uploadPing: null }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But ping is 400 ms even when idle, so calls and games will feel delayed.");
  assert.equal(levels(d), "Good Poor Poor");
  assert.deepEqual(titles(d), [VPN]);
});

test("an upload that moved nothing is blamed on upload, not download", () => {
  const d = diagnose(link({ upload: 0, uploadPing: null }));
  assert.equal(why(d, "Video calls"), "Upload is too slow for reliable video. Audio should still work.");
  assert.equal(levels(d), "Good Poor Poor");
  assert.deepEqual(titles(d), ["Compare your upload with the plan you pay for"]);
});

test("a download that moved nothing is blamed on download, not upload", () => {
  const d = diagnose(link({ download: 0, downloadPing: null }));
  assert.equal(why(d, "Video calls"), "Download is too slow for reliable video. Audio should still work.");
  assert.equal(d.headline, "Fine for browsing and messages, but video may buffer.");
  assert.deepEqual(titles(d), ["Compare your download with the plan you pay for"]);
});

// --- Trouble that comes in only one part of the test ---

test("a burst in the idle phase counts even if the long busy phases were steady", () => {
  const d = diagnose(link({ ping: ping(20, 3, 95), downloadPing: ping(25, 0, 30, 200), uploadPing: ping(28, 0, 33, 200) }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 95 ms.");
  assert.match(d.advice[0]!.detail, /^3 of 420 pings spiked/);
});

test("a burst just short of the idle limit is forgiven when the busy phases were steady", () => {
  const d = diagnose(link({ ping: ping(20, 2, 95), downloadPing: ping(25, 0, 30, 200), uploadPing: ping(28, 0, 33, 200) }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once, and it stays responsive when busy.");
  assert.deepEqual(d.advice, []);
});

for (const phase of ["ping", "downloadPing", "uploadPing"] as const) {
  test(`dropouts only in ${phase} are described by the peak of that phase`, () => {
    const quiet = { ping: ping(20, 0, 28), downloadPing: ping(25, 0, 900), uploadPing: ping(28, 0, 900) };
    const d = diagnose(link({ ...quiet, [phase]: ping(quiet[phase].median, 5, 240) }));
    assert.equal(why(d, "Online games"), "Ping is usually low, but jumps as high as 240 ms.", "a peak without spikes isn't a jump");
    assert.equal(why(d, "Video calls"), "Fast enough, but expect short freezes: ping jumps as high as 240 ms.");
  });
}

test("a line that settles down once busy adds no delay, never a negative one", () => {
  const d = diagnose(link({ ping: ping(80), downloadPing: ping(30), uploadPing: ping(40) }));
  assert.deepEqual([d.busy!.grade, d.busy!.added, d.busy!.ping], ["A+", 0, 40]);
  assert.equal(why(d, "Online games"), "Ping is 80 ms even when idle, so expect some delay.", "the worse, idle ping counts");
});

test("swapping which direction is congested moves the blame and nothing else", () => {
  const down = diagnose(link({ download: 100, upload: 100, downloadPing: ping(220), uploadPing: ping(30) }));
  const up = diagnose(link({ download: 100, upload: 100, downloadPing: ping(30), uploadPing: ping(220) }));
  assert.deepEqual([down.busy!.during, up.busy!.during], ["downloading", "uploading"]);
  assert.deepEqual({ ...up.busy, during: "" }, { ...down.busy, during: "" });
  assert.deepEqual([up.headline, up.ratings, up.advice[0]], [down.headline, down.ratings, down.advice[0]]);
});

// --- The same thing twice, and tests one after another ---

const SEQUENCE: [string, () => Result][] = [
  ["healthy", () => link()],
  ["bloated", () => link({ uploadPing: ping(350) })],
  ["spiky", () => link({ ping: ping(29, 6, 125) })],
  ["awful", awful],
  ["half-measured", () => link({ downloadPing: null, uploadPing: ping(120) })],
];

test("a test reads the same whichever tests came before it", () => {
  const alone = new Map(SEQUENCE.map(([name, make]) => [name, JSON.stringify(diagnose(make()))]));
  for (const [before, first] of SEQUENCE)
    for (const [name, make] of SEQUENCE) {
      diagnose(first());
      assert.equal(JSON.stringify(diagnose(make())), alone.get(name), `${name} after ${before}`);
    }
  assert.equal(new Set(alone.values()).size, SEQUENCE.length, "each of these reads differently");
});

test("diagnosing leaves the saved result and the plan untouched", () => {
  const plan = freeze({ download: 1000, upload: 100 });
  for (const [name, make] of SEQUENCE) assert.doesNotThrow(() => diagnose(freeze(make()), plan), `${name} was written to`);
});

test("changing one diagnosis doesn't leak into the next", () => {
  const clean = JSON.stringify(diagnose(awful()));
  const d = diagnose(awful());
  for (const a of d.advice) a.title = a.detail = "changed";
  for (const r of d.ratings) r.why = "changed";
  d.advice.length = d.ratings.length = 0;
  d.busy!.grade = "A+";
  assert.equal(JSON.stringify(diagnose(awful())), clean);
});

// --- A connection that gets steadily worse or better ---

const RANK = ["Poor", "Fair", "Good"];
test("as busy ping climbs, no grade or rating ever gets better", () => {
  const grades = ["A+", "A", "B", "C", "D", "F"];
  let last = diagnose(link({ uploadPing: ping(20) }));
  for (let at = 21; at <= 600; at++) {
    const d = diagnose(link({ uploadPing: ping(at) }));
    assert.ok(grades.indexOf(d.busy!.grade) >= grades.indexOf(last.busy!.grade), `grade at ${at} ms: ${last.busy!.grade} to ${d.busy!.grade}`);
    d.ratings.forEach((r, i) => assert.ok(RANK.indexOf(r.level) <= RANK.indexOf(last.ratings[i]!.level), `${r.name} at ${at} ms: ${r.level}`));
    last = d;
  }
  assert.deepEqual([last.busy!.grade, levels(last)], ["F", "Good Poor Poor"]);
});

test("as a line speeds up, no rating ever gets worse", () => {
  const at = (tenths: number) => diagnose(link({ download: tenths / 10, upload: tenths / 10, ping: ping(29, 6, 400) }));
  let last = at(0);
  for (let tenths = 1; tenths <= 300; tenths++) {
    const d = at(tenths);
    d.ratings.forEach((r, i) => assert.ok(RANK.indexOf(r.level) >= RANK.indexOf(last.ratings[i]!.level), `${r.name} at ${tenths / 10} Mbps: ${r.level}`));
    last = d;
  }
  assert.equal(levels(last), "Good Fair Fair", "still held back by its spikes");
});

test("following the queue advice clears it on the next test", () => {
  const before = diagnose(link({ downloadPing: ping(150), uploadPing: ping(160) }));
  const after = diagnose(link({ download: 180, upload: 18, downloadPing: ping(26), uploadPing: ping(27) }));
  assert.deepEqual(titles(before), [QUEUE, PAUSE.busy]);
  assert.match(before.advice[0]!.detail, /start at about 180 Mbps down and 18\.0 up, then test again\.$/);
  assert.deepEqual([after.busy!.grade, titles(after)], ["A", []]);
});

test("the same added delay gets the same grade whatever the idle ping", () => {
  for (const [idle, busy] of [[5, 35], [5.3, 35.3], [20.1, 50.1]] as const)
    assert.equal(diagnose(link({ ping: ping(idle), downloadPing: null, uploadPing: ping(busy) })).busy!.grade, "B", `${idle} to ${busy} ms`);
});

// --- Order of advice ---

test("a slow line hears about speed first, and the cap drops the least urgent", () => {
  assert.deepEqual(titles(diagnose(awful())), ["Compare your download and upload with the plan you pay for", QUEUE, PAUSE.uploading]);
});

test("a fast line hears about load, then Wi-Fi, before a distant route", () => {
  const d = diagnose(link({ ping: ping(200, 6, 900), uploadPing: ping(900) }));
  assert.deepEqual(titles(d), [QUEUE, PAUSE.uploading, CABLE]);
});

test("without load trouble, Wi-Fi comes before the route, and the plan last", () => {
  const r = link({ ping: ping(200, 6, 900), downloadPing: ping(205), uploadPing: ping(205) });
  assert.deepEqual(titles(diagnose(r, { download: 1000, upload: 20 })), [CABLE, VPN, "You got 20% of the download you pay for"]);
});

test("when several things are wrong, the headline names load, then distance, then spikes", () => {
  const say = (over: Partial<Result>) => diagnose(link({ ping: ping(200, 6, 900), ...over })).headline;
  const start = "Fast enough for several 4K streams at once.";
  assert.equal(say({ uploadPing: ping(900) }), `${start} When the connection is busy, ping climbs from 200 to 900 ms, so calls and games may stutter.`);
  assert.equal(say({}), `${start} But ping is 200 ms even when idle, so calls and games will feel delayed.`);
  assert.equal(say({ ping: ping(30, 6, 900) }), `${start} But it's unsteady: ping jumps as high as 900 ms.`);
});

// --- The plan is typed in, changed or removed after the test ---

test("typing in a plan afterwards changes the advice and nothing else", () => {
  const r = link({ download: 10, upload: 2 });
  const { advice: before, ...rest } = diagnose(r);
  const { advice: after, ...same } = diagnose(r, { download: 100, upload: 2 });
  assert.deepEqual(same, rest);
  assert.deepEqual([before, after].map((a) => a.map((x) => x.title)), [
    ["Compare your download and upload with the plan you pay for"],
    ["You got 10% of the download you pay for"],
  ]);
});

test("filling in a plan one box at a time asks only for what is missing", () => {
  const r = link({ download: 10, upload: 2 });
  const steps: [Plan, string][] = [
    [NO_PLAN, "Compare your download and upload with the plan you pay for"],
    [{ download: 0, upload: 2 }, "Compare your download with the plan you pay for"],
    [{ download: 10, upload: 2 }, "Only a faster plan will raise your download and upload"],
    [{ download: 10, upload: 20 }, "You got 10% of the upload you pay for"],
    [{ download: 100, upload: 20 }, "You got 10% of the download and 10% of the upload you pay for"],
  ];
  for (const [plan, title] of steps) assert.deepEqual(titles(diagnose(r, plan)), [title], JSON.stringify(plan));
});

test("removing the plan brings back the advice from before it", () => {
  const r = link({ download: 10, upload: 2 });
  const before = diagnose(r);
  diagnose(r, { download: 1000, upload: 1000 });
  assert.deepEqual(diagnose(r), before);
  assert.deepEqual(diagnose(r, { download: 0, upload: 0 }), before);
});

// --- Busy ping hidden or shown while the page is open ---

test("the busy-ping setting is read each time, not once", () => {
  const r = link({ uploadPing: ping(350) });
  const seen = [true, false, true].map((shown) => {
    site.busyPing = shown;
    return diagnose(r).busy?.grade ?? null;
  });
  assert.deepEqual(seen, ["D", null, "D"]);
});

test("hiding busy ping doesn't erase it from the saved result", () => {
  const r = freeze(link({ uploadPing: ping(350), shared: true, crowded: true }));
  site.busyPing = false;
  assert.deepEqual(fair(r), { ping: ping(20), download: 200, upload: 20, downloadPing: null, uploadPing: null, shared: true, crowded: true });
  assert.equal(r.uploadPing?.median, 350);
});

test("hiding busy ping twice, as saving and showing do, is the same as once", () => {
  const r = link({ ping: ping(29, 6, 125), uploadPing: ping(350, 9, 800) });
  site.busyPing = false;
  assert.deepEqual(diagnose(fair(r)), diagnose(r));
  assert.match(diagnose(r).advice[0]!.detail, /^6 of 20 pings spiked/, "spikes under load are hidden too");
});

test("a test saved while busy ping was hidden isn't graded once it is shown", () => {
  site.busyPing = false;
  const saved = encode({ at: 1_700_000_000_000, result: fair(link({ uploadPing: ping(350) })) });
  site.busyPing = true;
  const d = diagnose(decode(saved)!.result);
  assert.equal(d.busy, null);
  assert.equal(levels(d), "Good Good Good");
});

// --- Reload ---

test("a test reads the same after a reload, even at the edge of a band", () => {
  // Before rounding, 29.996 ms is added; after it, exactly 30.
  const live = settle({ at: 1_700_000_000_000, result: link({ ping: ping(20.004), uploadPing: ping(50, 5, 160.006), download: 14.996 }) });
  const reloaded = decode(encode(live))!;
  assert.deepEqual(diagnose(reloaded.result), diagnose(live.result));
  assert.equal(diagnose(live.result).busy!.grade, "B");
  assert.equal(diagnose(live.result).ratings[0]!.why, "Room for one 4K stream.");
});
