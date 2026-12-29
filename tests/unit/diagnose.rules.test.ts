import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { diagnose, fair } from "../../web/diagnose.ts";
import type { Plan } from "../../web/plan.ts";
import { site } from "../../web/site.ts";

const ping = (median: number, over: Partial<Latency> = {}): Latency =>
  ({ median, min: median, max: median, jitter: 1, spikes: 0, count: 20, ...over });
/** A fast, steady, nearby connection, except for what a test changes. */
const link = (over: Partial<Result> = {}): Result =>
  ({ ping: ping(20), download: 200, upload: 20, downloadPing: ping(25), uploadPing: ping(28), ...over });
/** The same ping when idle, downloading and uploading. */
const flat = (median: number, over: Partial<Result> = {}) =>
  link({ ping: ping(median), downloadPing: ping(median), uploadPing: ping(median), ...over });
const idleOnly = (over: Partial<Result> = {}) => link({ downloadPing: null, uploadPing: null, ...over });

const rated = (index: number) => (r: Result) => {
  const { level, why } = diagnose(r).ratings[index]!;
  return `${level}: ${why}`;
};
const [streaming, calls, games] = [rated(0), rated(1), rated(2)];
const titles = (r: Result, plan?: Plan) => diagnose(r, plan).advice.map((a) => a.title);

const QUEUE = "Look for “Smart Queue” or “QoS” in your router's settings";
const PAUSE_UP = "Pause uploads during calls and games";
const CABLE = "Try a network cable, or move closer to the router";
const VPN = "Turn off any VPN and test again";

/** One test per rule. Each row is an input's name, the text it gives, and the text it should give. */
function rule(name: string, rows: () => [input: string, actual: unknown, expected: unknown][]) {
  test(name, () => {
    for (const [input, actual, expected] of rows()) assert.deepEqual(actual, expected, `${input}: got ${JSON.stringify(actual)}`);
  });
}

// ---- Streaming

rule("streaming: HD starts at exactly 5 Mbps", () => [
  ["4.99 down", streaming(link({ download: 4.99 })), "Poor: Video may buffer or drop in quality. HD needs about 5 Mbps."],
  ["5 down", streaming(link({ download: 5 })), "Fair: Fine for HD. 4K needs about 15 Mbps."],
]);
rule("streaming: 4K starts at exactly 15 Mbps", () => [
  ["14.99 down", streaming(link({ download: 14.99 })), "Fair: Fine for HD. 4K needs about 15 Mbps."],
  ["15 down", streaming(link({ download: 15 })), "Good: Room for one 4K stream."],
]);
rule("streaming: a second stream needs a full 30 Mbps, and is plural", () => [
  ["29.99 down", streaming(link({ download: 29.99 })), "Good: Room for one 4K stream."],
  ["30 down", streaming(link({ download: 30 })), "Good: Room for about 2 4K streams at once."],
]);
rule("streaming: counts up to 10 streams, then says more than 10", () => [
  ["164.99 down", streaming(link({ download: 164.99 })), "Good: Room for about 10 4K streams at once."],
  ["165 down", streaming(link({ download: 165 })), "Good: Room for more than 10 4K streams at once."],
]);

// ---- Busy ping

rule("grade: A+ is only for less than 5 ms added", () => [
  ["4.99 added", diagnose(flat(0, { uploadPing: ping(4.99) })).busy!.grade, "A+"],
  ["5 added", diagnose(flat(0, { uploadPing: ping(5) })).busy!.grade, "A"],
]);
test("grade: ping that falls under load adds nothing, never a negative amount", () => {
  const { grade, added, ping: busy } = diagnose(flat(40, { downloadPing: ping(31), uploadPing: ping(35) })).busy!;
  assert.deepEqual({ grade, added, busy }, { grade: "A+", added: 0, busy: 35 });
});
test("grade: with only one direction measured, that one is graded and blamed", () => {
  assert.deepEqual(diagnose(link({ downloadPing: ping(120), uploadPing: null })).busy, { grade: "C", added: 100, ping: 120, during: "downloading" });
  assert.deepEqual(diagnose(link({ downloadPing: null, uploadPing: ping(120) })).busy, { grade: "C", added: 100, ping: 120, during: "uploading" });
});
rule("blame: one direction is named only if the other adds under 70% as much", () => {
  const during = (down: number, up: number) => diagnose(link({ downloadPing: ping(down), uploadPing: ping(up) })).busy!.during;
  return [
    ["down +70, up +100", during(90, 120), "busy"],
    ["down +69, up +100", during(89, 120), "uploading"],
    ["down +100, up +70", during(120, 90), "busy"],
    ["down +100, up +69", during(120, 89), "downloading"],
  ];
});
test("blame: compares the added ping, not the whole ping", () => {
  // 260 is 87% of 300, but it adds only 60 to the idle 200, and the upload adds 100.
  assert.equal(diagnose(flat(200, { downloadPing: ping(260), uploadPing: ping(300) })).busy!.during, "uploading");
});

// ---- Video calls

rule("calls: a sharp picture needs exactly 4 Mbps up", () => [
  ["3.99 up", calls(link({ upload: 3.99 })), "Fair: Works, but upload is tight for a sharp picture."],
  ["4 up", calls(link({ upload: 4 })), "Good: Enough speed for HD both ways, with little delay."],
]);
rule("calls: video at all needs exactly 1.5 Mbps up", () => [
  ["1.49 up", calls(link({ upload: 1.49 })), "Poor: Upload is too slow for reliable video. Audio should still work."],
  ["1.5 up", calls(link({ upload: 1.5 })), "Fair: Works, but upload is tight for a sharp picture."],
]);
rule("calls: a download slower than the upload is what gets named", () => [
  ["1.4 down", calls(link({ download: 1.4 })), "Poor: Download is too slow for reliable video. Audio should still work."],
  ["3 down", calls(link({ download: 3 })), "Fair: Works, but download is tight for a sharp picture."],
]);
rule("calls: idle ping is comfortable under 150 ms, and usable up to 300", () => [
  ["149 ms", calls(flat(149)), "Good: Enough speed for HD both ways, with little delay."],
  ["150 ms", calls(flat(150)), "Fair: Ping is 150 ms even when idle, so expect some delay."],
  ["151 ms", calls(flat(151)), "Fair: Ping is 151 ms even when idle, so expect some delay."],
  ["300 ms", calls(flat(300)), "Fair: Ping is 300 ms even when idle, so expect some delay."],
  ["301 ms", calls(flat(301)), "Poor: Ping is 301 ms even when idle, so expect constant delay."],
]);
rule("calls: busy ping has the same limits, and is blamed on load", () => [
  ["busy 149", calls(link({ uploadPing: ping(149) })), "Good: Enough speed for HD both ways, with little delay."],
  ["busy 150", calls(link({ uploadPing: ping(150) })), "Fair: Fine on its own, but ping hits 150 ms when the connection is busy."],
  ["busy 151", calls(link({ uploadPing: ping(151) })), "Fair: Fine on its own, but ping hits 151 ms when the connection is busy."],
  ["busy 301", calls(link({ downloadPing: ping(301) })), "Poor: Fine on its own, but ping hits 301 ms when the connection is busy."],
]);
test("calls: fair when idle but poor when busy is usable, not fine", () => {
  assert.equal(calls(flat(200, { uploadPing: ping(1234) })), "Poor: Usable on its own, but ping hits 1,234 ms when the connection is busy.");
});
test("calls: idle ping is blamed when load doesn't lower the rating further", () => {
  assert.equal(calls(flat(160, { uploadPing: ping(290) })), "Fair: Ping is 160 ms even when idle, so expect some delay.");
});
rule("calls: the worse of speed and delay is explained, and delay if they tie", () => [
  ["fair delay, poor speed", calls(flat(200, { upload: 1 })), "Poor: Upload is too slow for reliable video. Audio should still work."],
  ["fair delay, fair speed", calls(flat(200, { upload: 2 })), "Fair: Ping is 200 ms even when idle, so expect some delay."],
  ["poor delay, fair speed", calls(flat(400, { upload: 2 })), "Poor: Ping is 400 ms even when idle, so expect constant delay."],
]);
rule("calls: an unsteady connection freezes only if ping jumps past 150 ms", () => [
  ["jumps to 150", calls(link({ ping: ping(20, { spikes: 4, max: 150 }) })), "Good: Enough speed for HD both ways, with little delay."],
  ["jumps to 151", calls(link({ ping: ping(20, { spikes: 4, max: 151 }) })), "Fair: Fast enough, but expect short freezes: ping jumps as high as 151 ms."],
]);
test("calls: a tight upload is explained before jumps, which would call it fast enough", () => {
  assert.equal(calls(link({ upload: 2, ping: ping(20, { spikes: 4, max: 900 }) })), "Fair: Works, but upload is tight for a sharp picture.");
});
rule("calls and games: \"when idle\" is added only if neither direction's ping was measured", () => [
  ["calls, none", calls(idleOnly()), "Good: Enough speed for HD both ways, with little delay when idle."],
  ["calls, upload only", calls(link({ downloadPing: null })), "Good: Enough speed for HD both ways, with little delay."],
  ["games, none", games(idleOnly()), "Good: Ping is low when idle."],
  ["games, download only", games(link({ uploadPing: null })), "Good: Ping is low and stays low when the connection is busy."],
]);

// ---- Online games

rule("games: need exactly 3 Mbps down and 1 up, however low the ping", () => {
  const slow = "Poor: Too slow for most online games, which need about 3 Mbps down and 1 up.";
  const good = "Good: Ping is low and stays low when the connection is busy.";
  return [
    ["2.99 down", games(link({ download: 2.99 })), slow],
    ["0.99 up", games(link({ upload: 0.99 })), slow],
    ["3 down, 1 up", games(link({ download: 3, upload: 1 })), good],
  ];
});
rule("games: idle ping is good under 50 ms, and playable up to 150", () => [
  ["49.9 ms", games(flat(49.9)), "Good: Ping is low and stays low when the connection is busy."],
  ["50 ms", games(flat(50)), "Fair: Ping is 50 ms even when idle, so expect some delay."],
  ["150 ms", games(flat(150)), "Fair: Ping is 150 ms even when idle, so expect some delay."],
  ["151 ms", games(flat(151)), "Poor: Ping is 151 ms even when idle, so expect constant delay."],
]);
test("games: a steady delay is explained before jumps", () => {
  assert.equal(games(flat(80, { ping: ping(80, { spikes: 10, max: 700 }) })), "Fair: Ping is 80 ms even when idle, so expect some delay.");
});

// ---- Unsteady connections

rule("unsteady: at least 1 in 20 pings over the whole test", () => {
  const spiky = (count: number) => link({ downloadPing: ping(25, { count: 40, spikes: 4, max: 120 }), uploadPing: ping(28, { count }) });
  return [
    ["4 of 80", games(spiky(20)), "Fair: Ping is usually low, but jumps as high as 120 ms."],
    ["4 of 81", games(spiky(21)), "Good: Ping is low and stays low when the connection is busy."],
  ];
});
rule("unsteady: 3 of 20 idle pings are enough, even if the rest of the test dilutes them", () => {
  const spiky = (spikes: number) =>
    link({ ping: ping(20, { spikes, max: 120 }), downloadPing: ping(25, { count: 60 }), uploadPing: ping(28, { count: 60 }) });
  return [
    ["2 of 20 idle", titles(spiky(2)), []],
    ["3 of 20 idle", diagnose(spiky(3)).advice, [{
      title: CABLE,
      detail: "3 of 140 pings spiked, which often means weak or crowded Wi-Fi. If you use a VPN, test with it off too.",
    }]],
  ];
});
test("unsteady: the height comes from a phase that spiked, not from one that was only slower", () => {
  const r = link({ ping: ping(20, { spikes: 4, max: 95 }), downloadPing: ping(60, { max: 99 }) });
  assert.equal(diagnose(r).headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 95 ms.");
});

// ---- Headline

rule("headline: 5 Mbps separates browsing from HD", () => [
  ["4.99 down", diagnose(link({ download: 4.99 })).headline, "Fine for browsing and messages, but video may buffer."],
  ["5 down", diagnose(link({ download: 5 })).headline, "Fast enough for HD video, but big downloads will take a while."],
]);
rule("headline: 15 Mbps is 4K and 60 is several streams", () => [
  ["15 down", diagnose(link({ download: 15 })).headline, "Fast enough for 4K video, and it stays responsive when busy."],
  ["59.99 down", diagnose(link({ download: 59.99 })).headline, "Fast enough for 4K video, and it stays responsive when busy."],
  ["60 down", diagnose(link({ download: 60 })).headline, "Fast enough for several 4K streams at once, and it stays responsive when busy."],
]);
test("headline: warns about load from 60 ms added, together with the advice", () => {
  const at = (busy: number) => diagnose(flat(8, { uploadPing: ping(busy) }));
  assert.equal(at(68).headline, "Fast enough for several 4K streams at once. When the connection is busy, ping climbs from 8.0 to 68 ms, so calls and games may stutter.");
  assert.deepEqual(at(68).advice.map((a) => a.title), [QUEUE, PAUSE_UP]);
  assert.doesNotMatch(at(67.9).headline, /climbs/);
  assert.deepEqual(at(67.9).advice, []);
});
test("headline: idle ping is a problem above 150 ms, together with the VPN advice", () => {
  assert.equal(diagnose(flat(150)).headline, "Fast enough for several 4K streams at once, and it stays responsive when busy.");
  assert.deepEqual(diagnose(flat(150)).advice, []);
  assert.equal(diagnose(flat(151)).headline, "Fast enough for several 4K streams at once. But ping is 151 ms even when idle, so calls and games will feel delayed.");
  assert.deepEqual(diagnose(flat(151)).advice, [
    { title: VPN, detail: "High ping when idle usually means a long route: a VPN, a satellite link or a distant server." },
  ]);
});
test("headline: names load first, then idle ping, then jumps", () => {
  const all = flat(200, { ping: ping(200, { spikes: 9, max: 800 }), uploadPing: ping(500) });
  assert.match(diagnose(all).headline, /ping climbs from 200 to 500 ms/);
  assert.match(diagnose({ ...all, uploadPing: ping(200) }).headline, /But ping is 200 ms even when idle/);
});
test("headline: stays responsive isn't claimed where a rating blames busy ping", () => {
  const d = diagnose(flat(100, { uploadPing: ping(155) }));
  assert.equal(d.ratings[2]!.why, "Usable on its own, but ping hits 155 ms when the connection is busy.");
  assert.doesNotMatch(d.headline, /stays responsive when busy/);
});

// ---- Advice

test("advice: router speeds are 90% of the measured ones, each way", () => {
  assert.equal(
    diagnose(link({ download: 1500, upload: 1, uploadPing: ping(300) })).advice.find((a) => a.title === QUEUE)?.detail,
    "It stops big transfers from holding up everything else. If it asks for speeds, start at about 1,350 Mbps down and 0.90 up, then test again.",
  );
});
rule("advice: what to pause matches the direction that adds the delay", () => {
  const pause = (down: number, up: number) => diagnose(link({ downloadPing: ping(down), uploadPing: ping(up) })).advice[1];
  return [
    ["upload", pause(25, 300), { title: PAUSE_UP, detail: "Cloud backups and photo syncing are the usual culprits." }],
    ["download", pause(300, 28), { title: "Pause big downloads during calls and games", detail: "Game updates and system updates can wait until you're done." }],
    ["both", pause(300, 300), { title: "Pause big downloads and uploads during calls and games", detail: "Game updates, cloud backups and photo syncing are the usual culprits." }],
  ];
});
rule("advice: a speed is slow under 15 Mbps down or 4 up", () => [
  ["15 down, 4 up", titles(link({ download: 15, upload: 4 })), []],
  ["14.99 down", titles(link({ download: 14.99 })), ["Compare your download with the plan you pay for"]],
  ["3.99 up", titles(link({ upload: 3.99 })), ["Compare your upload with the plan you pay for"]],
]);
rule("advice: under 70% of the plan is too little, even on a fast connection", () => {
  const plan = { download: 1000, upload: 0 };
  return [
    ["700 of 1000", titles(link({ download: 700 }), plan), []],
    ["690 of 1000", diagnose(link({ download: 690 }), plan).advice, [{
      title: "You got 69% of the download you pay for",
      detail: "Test once with a cable into the router. If it's still this low, call your provider with these results.",
    }]],
  ];
});
test("advice: both directions under the plan share one sentence", () => {
  assert.deepEqual(titles(link({ download: 250, upload: 20 }), { download: 1000, upload: 50 }), ["You got 25% of the download and 40% of the upload you pay for"]);
});
test("advice: a missed plan is said instead of asking to compare the other direction", () => {
  assert.deepEqual(titles(link({ download: 100, upload: 2 }), { download: 500, upload: 0 }), ["You got 20% of the download you pay for"]);
});
test("advice: a slow plan that is delivered names only the slow direction", () => {
  assert.deepEqual(diagnose(link({ upload: 3 }), { download: 200, upload: 3 }).advice, [
    { title: "Only a faster plan will raise your upload", detail: "You're already getting about what you pay for." },
  ]);
});
rule("advice: speed comes first only under 5 Mbps down or 1.5 up", () => {
  const first = (download: number, upload: number) => titles(link({ download, upload, ping: ping(20, { spikes: 4, max: 90 }) }))[0];
  return [
    ["4.99 down", first(4.99, 20), "Compare your download with the plan you pay for"],
    ["5 down", first(5, 20), CABLE],
    ["1.49 up", first(200, 1.49), "Compare your upload with the plan you pay for"],
    ["1.5 up", first(200, 1.5), CABLE],
  ];
});
test("advice: with too many problems, the three most important stay, in order", () => {
  const r = flat(200, { ping: ping(200, { spikes: 9, max: 900 }), uploadPing: ping(600), upload: 2 });
  assert.deepEqual(titles(r), [QUEUE, PAUSE_UP, CABLE]);
  assert.deepEqual(titles({ ...r, upload: 1 }), ["Compare your upload with the plan you pay for", QUEUE, PAUSE_UP]);
});

// ---- Sites that hide busy ping

test("hidden busy ping: spikes under load aren't counted, idle ones still are", () => {
  const before = site.busyPing;
  site.busyPing = false;
  try {
    const r = link({ ping: ping(20, { spikes: 3, max: 170 }), uploadPing: ping(500, { spikes: 15, max: 4000 }) });
    const d = diagnose(r);
    assert.equal(d.headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 170 ms.");
    assert.equal(d.advice[0]!.detail, "3 of 20 pings spiked, which often means weak or crowded Wi-Fi. If you use a VPN, test with it off too.");
    assert.deepEqual(fair(r), { ...r, downloadPing: null, uploadPing: null });
    assert.equal(r.uploadPing?.median, 500, "the saved result itself must keep its busy ping");
  } finally {
    site.busyPing = before;
  }
});
