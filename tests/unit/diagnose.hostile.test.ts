import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { type Diagnosis, diagnose, fair, type Level } from "../../web/diagnose.ts";
import { loadPlan, type Plan } from "../../web/plan.ts";
import { decode } from "../../web/record.ts";
import { site } from "../../web/site.ts";

const ping = (median: number, over: Partial<Latency> = {}): Latency =>
  ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20, ...over });
const link = (over: Partial<Result> = {}): Result =>
  ({ ping: ping(20), download: 200, upload: 20, downloadPing: ping(25), uploadPing: ping(28), ...over });
const spiky = (median: number, spikes: number, max: number, count = 20) => ping(median, { spikes, max, count });

const rating = (d: Diagnosis, name: string) => {
  const r = d.ratings.find((x) => x.name === name);
  assert.ok(r, `no rating called ${name}`);
  return { level: r.level, why: r.why };
};
const titles = (d: Diagnosis) => d.advice.map((a) => a.title);
const texts = (d: Diagnosis) => [d.headline, ...d.ratings.map((r) => r.why), ...d.advice.flatMap((a) => [a.title, a.detail])];
const levels = (d: Diagnosis) => d.ratings.map((r) => r.level);
const RANK: Record<Level, number> = { Poor: 0, Fair: 1, Good: 2 };

function withoutBusyPing<T>(run: () => T): T {
  const before = site.busyPing;
  site.busyPing = false;
  try {
    return run();
  } finally {
    site.busyPing = before;
  }
}

/** Repeatable random numbers from 0 to 1 (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
type Random = () => number;
const pick = <T>(random: Random, from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
/** Any size from 0.01 to `max`, small ones as likely as big ones, and often a value where a rule changes. */
const size = (random: Random, max: number, edges: readonly number[]) =>
  random() < 0.35 ? pick(random, edges) : +(0.01 * (max / 0.01) ** random()).toFixed(2);
const SPEEDS = [0, 0.01, 1, 1.5, 3, 4, 5, 15, 30, 60, 165, 1_000_000];
const PINGS = [0, 0.01, 5, 30, 50, 60, 150, 200, 300, 400, 100_000];
const anySpeed = (random: Random) => size(random, 1_000_000, SPEEDS);
function anyPing(random: Random): Latency {
  const median = size(random, 100_000, PINGS);
  const count = 1 + Math.floor(random() * 100);
  const spikes = random() < 0.5 ? 0 : Math.floor(random() * (count + 1));
  return { median, min: median / 2, max: spikes ? median * 2 + 11 : median, jitter: random() * 10, spikes, count };
}
const anyBusy = (random: Random) => (random() < 0.2 ? null : anyPing(random));
const anyResult = (random: Random): Result => ({
  ping: anyPing(random), download: anySpeed(random), upload: anySpeed(random), downloadPing: anyBusy(random), uploadPing: anyBusy(random),
});
const anyPlan = (random: Random): Plan => ({
  download: random() < 0.4 ? 0 : size(random, 1_000_000, SPEEDS), upload: random() < 0.4 ? 0 : size(random, 1_000_000, SPEEDS),
});
/** Runs one rule over many made-up results, and says which one broke it. */
function always(name: string, seed: number, check: (r: Result, random: Random) => void) {
  test(`always: ${name}`, () => {
    const random = seeded(seed);
    for (let i = 0; i < 1500; i++) {
      const r = anyResult(random);
      try {
        check(r, random);
      } catch (e) {
        throw new Error(`input ${i}: ${JSON.stringify(r)}\n${(e as Error).message}`, { cause: e });
      }
    }
  });
}

// ---- The smallest and largest data a link can carry

test("the emptiest link that can be opened is called slow, in whole sentences", () => {
  const entry = decode("1_0_0_0_0,0,0,0,0,1_n_n");
  assert.ok(entry);
  assert.deepEqual(diagnose(entry.result), {
    headline: "Fine for browsing and messages, but video may buffer. Upload is too slow for video calls.",
    busy: null,
    ratings: [
      { name: "Streaming", level: "Poor", why: "Video may buffer or drop in quality. HD needs about 5 Mbps." },
      { name: "Video calls", level: "Poor", why: "Upload is too slow for reliable video. Audio should still work." },
      { name: "Online games", level: "Poor", why: "Too slow for most online games, which need about 3 Mbps down and 1 up." },
    ],
    advice: [{
      title: "Compare your download and upload with the plan you pay for",
      detail: "Test once with a cable into the router. If it's still well below your plan, call your provider. If it matches, only a faster plan will help.",
    }],
  });
});

test("the largest link that can be opened gets a grade and grouped digits", () => {
  const worst = "100000,100000,100000,0,0,20";
  const entry = decode(`1_zzzzzzz_1000000_1000000_20,20,20,0,0,20_${worst}_${worst}`);
  assert.ok(entry);
  const d = diagnose(entry.result);
  assert.deepEqual(d.busy, { grade: "F", added: 99_980, ping: 100_000, during: "busy" });
  assert.equal(d.headline, "Fast enough for several 4K streams at once. When the connection is busy, ping climbs from 20 to 100,000 ms, so calls and games may stutter.");
  assert.deepEqual(rating(d, "Streaming"), { level: "Good", why: "Room for more than 10 4K streams at once." });
  assert.equal(d.advice[0]!.detail, "It stops big transfers from holding up everything else. If it asks for speeds, start at about 900,000 Mbps down and 900,000 up, then test again.");
});

test("the slowest idle ping a link can carry is blamed on the route, not on load", () => {
  const p = ping(100_000);
  const d = diagnose(link({ ping: p, downloadPing: p, uploadPing: p }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But ping is 100,000 ms even when idle, so calls and games will feel delayed.");
  const why = "Ping is 100,000 ms even when idle, so expect constant delay.";
  assert.deepEqual([rating(d, "Video calls"), rating(d, "Online games")], [{ level: "Poor", why }, { level: "Poor", why }]);
  assert.deepEqual(titles(d), ["Turn off any VPN and test again"]);
});

test("a download of nothing beside a healthy upload blames only the download", () => {
  const d = diagnose(link({ download: 0 }));
  assert.equal(rating(d, "Video calls").why, "Download is too slow for reliable video. Audio should still work.");
  assert.deepEqual(titles(d), ["Compare your download with the plan you pay for"]);
});

test("an upload of nothing beside a fast download still rules out calls and games", () => {
  const d = diagnose(link({ upload: 0 }));
  assert.deepEqual(levels(d), ["Good", "Poor", "Poor"]);
  assert.equal(rating(d, "Video calls").why, "Upload is too slow for reliable video. Audio should still work.");
  assert.deepEqual(titles(d), ["Compare your upload with the plan you pay for"]);
});

// ---- Zero, missing and impossible busy pings

test("a busy ping of 0 ms while downloading is a measurement, not a missing one", () => {
  const d = diagnose(link({ ping: ping(0), downloadPing: ping(0), uploadPing: null }));
  assert.deepEqual(d.busy, { grade: "A+", added: 0, ping: 0, during: "downloading" });
});

test("a busy ping of 0 ms while uploading is a measurement, not a missing one", () => {
  const d = diagnose(link({ ping: ping(0), downloadPing: null, uploadPing: ping(0) }));
  assert.deepEqual(d.busy, { grade: "A+", added: 0, ping: 0, during: "uploading" });
});

test("a busy ping below the idle one adds nothing, never less than nothing", () => {
  const d = diagnose(link({ ping: ping(90), downloadPing: ping(12), uploadPing: ping(15) }));
  assert.equal(d.busy?.added, 0);
  assert.equal(d.busy?.grade, "A+");
  assert.equal(rating(d, "Online games").why, "Ping is 90 ms even when idle, so expect some delay.");
});

test("with no ping from the upload, a bad download ping is not blamed on both", () => {
  const d = diagnose(link({ ping: ping(0), downloadPing: ping(250), uploadPing: null }));
  assert.equal(d.busy?.during, "downloading");
  assert.equal(titles(d)[1], "Pause big downloads during calls and games");
});

test("with no ping from the download, a bad upload ping is not blamed on both", () => {
  const d = diagnose(link({ ping: ping(0), downloadPing: null, uploadPing: ping(250) }));
  assert.equal(d.busy?.during, "uploading");
  assert.equal(titles(d)[1], "Pause uploads during calls and games");
});

test("one direction's missing ping doesn't stop claims about the other", () => {
  for (const missing of ["downloadPing", "uploadPing"] as const) {
    const d = diagnose(link({ [missing]: null }));
    assert.equal(rating(d, "Online games").why, "Ping is low and stays low when the connection is busy.", missing);
    assert.equal(rating(d, "Video calls").why, "Enough speed for HD both ways, with little delay.", missing);
  }
});

test("with no busy ping at all, praise is limited to the idle ping", () => {
  const d = diagnose(link({ downloadPing: null, uploadPing: null }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once.");
  assert.equal(rating(d, "Online games").why, "Ping is low when idle.");
  assert.equal(rating(d, "Video calls").why, "Enough speed for HD both ways, with little delay when idle.");
});

// ---- Odd spike counts

test("a link where every ping spiked counts all of them", () => {
  const d = diagnose(link({ ping: spiky(20, 20, 400), downloadPing: spiky(25, 20, 700), uploadPing: spiky(28, 20, 500) }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 700 ms.");
  assert.equal(d.advice[0]!.detail, "60 of 60 pings spiked, which often means weak or crowded Wi-Fi. If you use a VPN, test with it off too.");
});

test("a single ping that spiked is enough to go on when it is all there is", () => {
  const d = diagnose(link({ ping: spiky(20, 1, 90, 1), downloadPing: null, uploadPing: null }));
  assert.match(d.advice[0]!.detail, /^1 of 1 pings spiked,/);
  assert.deepEqual(rating(d, "Online games"), { level: "Fair", why: "Ping is usually low, but jumps as high as 90 ms." });
});

test("a flood of clean busy pings can't hide an unsteady idle phase", () => {
  const clean = ping(25, { count: 100_000 });
  const steady = diagnose(link({ ping: spiky(20, 2, 95), downloadPing: clean, uploadPing: clean }));
  assert.deepEqual(steady.advice, [], "2 of 20 idle spikes");
  const d = diagnose(link({ ping: spiky(20, 3, 95), downloadPing: clean, uploadPing: clean }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 95 ms.");
});

test("with huge counts, exactly 1 spike in 20 is unsteady and one fewer is not", () => {
  const at = (spikes: number) => diagnose(link({ downloadPing: spiky(25, spikes, 99, 99_960), uploadPing: ping(28) }));
  assert.deepEqual(at(4_999).advice, [], "4,999 of 100,000");
  assert.deepEqual(titles(at(5_000)), ["Try a network cable, or move closer to the router"], "5,000 of 100,000");
});

test("a phase without spikes never supplies the height of the jump", () => {
  const d = diagnose(link({ ping: spiky(20, 6, 80), downloadPing: ping(25, { max: 9_000 }), uploadPing: ping(28, { max: 8_000 }) }));
  assert.equal(d.headline, "Fast enough for several 4K streams at once. But it's unsteady: ping jumps as high as 80 ms.");
});

test("a missing phase is left out of the count of spikes", () => {
  const d = diagnose(link({ ping: spiky(20, 0, 20), downloadPing: null, uploadPing: spiky(28, 7, 300, 33) }));
  assert.match(d.advice[0]!.detail, /^7 of 53 pings spiked,/);
});

test("jumps spoil a call only when they pass 150 ms", () => {
  const at = (max: number) => rating(diagnose(link({ ping: spiky(20, 6, max) })), "Video calls");
  assert.deepEqual(at(150), { level: "Good", why: "Enough speed for HD both ways, with little delay." });
  assert.deepEqual(at(151), { level: "Fair", why: "Fast enough, but expect short freezes: ping jumps as high as 151 ms." });
});

test("a slow and jumpy call blames the speed, which is the worse problem", () => {
  const d = diagnose(link({ upload: 0.5, ping: spiky(20, 20, 5_000) }));
  assert.deepEqual(rating(d, "Video calls"), { level: "Poor", why: "Upload is too slow for reliable video. Audio should still work." });
});

// ---- Values a hair either side of a limit

test("streaming changes its answer exactly at the speeds it names", () => {
  const cases: [number, Level, string][] = [
    [4.99, "Poor", "Video may buffer or drop in quality. HD needs about 5 Mbps."],
    [5, "Fair", "Fine for HD. 4K needs about 15 Mbps."],
    [14.99, "Fair", "Fine for HD. 4K needs about 15 Mbps."],
    [15, "Good", "Room for one 4K stream."],
    [29.99, "Good", "Room for one 4K stream."],
    [30, "Good", "Room for about 2 4K streams at once."],
    [164.99, "Good", "Room for about 10 4K streams at once."],
    [165, "Good", "Room for more than 10 4K streams at once."],
  ];
  for (const [download, level, why] of cases) assert.deepEqual(rating(diagnose(link({ download })), "Streaming"), { level, why }, `${download} Mbps`);
});

test("calls change exactly at 1.5 and 4 Mbps, and name the slower direction", () => {
  for (const [key, word] of [["download", "Download"], ["upload", "Upload"]] as const) {
    const at = (mbps: number) => rating(diagnose(link({ download: 50, upload: 50, [key]: mbps })), "Video calls");
    assert.deepEqual(at(1.49), { level: "Poor", why: `${word} is too slow for reliable video. Audio should still work.` }, `${key} 1.49`);
    assert.deepEqual(at(1.5), { level: "Fair", why: `Works, but ${key} is tight for a sharp picture.` }, `${key} 1.5`);
    assert.equal(at(3.99).level, "Fair", `${key} 3.99`);
    assert.equal(at(4).level, "Good", `${key} 4`);
  }
});

test("games need exactly 3 Mbps down and 1 up", () => {
  const at = (download: number, upload: number) => rating(diagnose(link({ download, upload })), "Online games").level;
  assert.deepEqual({ enough: at(3, 1), down: at(2.99, 1), up: at(3, 0.99) }, { enough: "Good", down: "Poor", up: "Poor" });
});

test("idle ping is good for calls and games under the limit, and fair up to and including the next", () => {
  const at = (median: number) => levels(diagnose(link({ ping: ping(median), downloadPing: null, uploadPing: null }))).slice(1).join(" ");
  const got = Object.fromEntries([49.99, 50, 149.99, 150, 150.01, 300, 300.01].map((p) => [p, at(p)]));
  assert.deepEqual(got, { 49.99: "Good Good", 50: "Good Fair", 149.99: "Good Fair", 150: "Fair Fair", 150.01: "Fair Poor", 300: "Fair Poor", 300.01: "Poor Poor" });
});

// ---- Damaged plans

test("a damaged saved plan is treated as no plan", () => {
  const none = diagnose(link({ download: 4, upload: 2 }));
  assert.deepEqual(titles(none), ["Compare your download and upload with the plan you pay for"]);
  const saved = [
    "", "{", '{"download":100', "null", "[]", '"100"', '{"download":"100","upload":"20"}', '{"download":-100,"upload":-20}',
    '{"download":1e999,"upload":1000001}', '{"download":[100],"upload":{"valueOf":20}}', '{"__proto__":{"download":100,"upload":20}}',
  ];
  for (const text of saved) assert.deepEqual(diagnose(link({ download: 4, upload: 2 }), loadPlan({ getItem: () => text, setItem() {} })), none, `saved plan ${text}`);
});

test("blocked storage still gives a full diagnosis", () => {
  const blocked = { getItem(): string { throw new DOMException("denied", "SecurityError"); }, setItem() {} };
  const d = diagnose(link({ upload: 2 }), loadPlan(blocked));
  assert.deepEqual(titles(d), ["Compare your upload with the plan you pay for"]);
});

test("a plan of NaN is an unknown plan, not one that was met", () => {
  const d = diagnose(link({ download: 4, upload: 2 }), { download: NaN, upload: NaN });
  assert.deepEqual(titles(d), ["Compare your download and upload with the plan you pay for"]);
});

test("when half a plan is damaged, the other half still counts", () => {
  const plan = loadPlan({ getItem: () => '{"download":1000,"upload":"20"}', setItem() {} });
  assert.deepEqual(titles(diagnose(link({ download: 200, upload: 2 }), plan)), ["You got 20% of the download you pay for"]);
});

test("a slow direction with no plan is asked about, even if the other plan was met", () => {
  const d = diagnose(link({ download: 10, upload: 2 }), { download: 10, upload: 0 });
  assert.deepEqual(titles(d), ["Compare your upload with the plan you pay for"]);
});

test("a gigantic plan against a trickle reads 0%, for both directions", () => {
  const d = diagnose(link({ download: 0.01, upload: 0.01 }), { download: 1_000_000, upload: 1_000_000 });
  assert.equal(d.advice[0]!.title, "You got 0% of the download and 0% of the upload you pay for");
});

test("a tiny plan that was beaten many times over is not called low", () => {
  const plan = { download: 0.01, upload: 0.01 };
  assert.deepEqual(diagnose(link({ download: 1_000_000, upload: 1_000_000 }), plan).advice, []);
  assert.deepEqual(diagnose(link({ download: 4, upload: 1 }), plan).advice, [
    { title: "Only a faster plan will raise your download and upload", detail: "You're already getting about what you pay for." },
  ]);
});

test("exactly 70% of any plan is enough, whatever its size", () => {
  for (let tens = 3; tens <= 100_000; tens += 37) {
    const plan = { download: tens * 10, upload: 0 };
    assert.deepEqual(diagnose(link({ download: tens * 7 }), plan).advice, [], `${tens * 7} of ${plan.download} Mbps`);
    assert.equal(diagnose(link({ download: tens * 7 - 0.01 }), plan).advice.length, 1, `just under 70% of ${plan.download} Mbps`);
  }
});

// ---- Untrusted objects

test("markup smuggled into extra fields never reaches the page's text", () => {
  const evil = "<img src=x onerror=alert(1)>\u202E\uD800";
  const p = { ...ping(900, { spikes: 9, max: 950 }), note: evil };
  const r = { ...link({ ping: { ...ping(200), note: evil } as Latency, downloadPing: p, uploadPing: p, download: 2 }), name: evil, headline: evil, advice: [evil], ratings: [evil] };
  const plan = { download: 100, upload: 100, name: evil };
  const clean = diagnose(link({ ping: ping(200), downloadPing: spiky(900, 9, 950), uploadPing: spiky(900, 9, 950), download: 2 }), { download: 100, upload: 100 });
  assert.deepEqual(diagnose(r, plan), clean);
});

test("frozen results and plans can be diagnosed, so nothing is written to them", () => {
  const p = Object.freeze(spiky(300, 9, 900));
  const r = Object.freeze(link({ ping: p, downloadPing: p, uploadPing: p, download: 2 }));
  const plan = Object.freeze({ download: 100, upload: 100 });
  assert.equal(diagnose(r, plan).advice.length, 3);
  withoutBusyPing(() => assert.equal(diagnose(r, plan).busy, null));
});

test("where busy ping is hidden, only the busy pings are dropped", () => {
  const r: Result = { ...link(), shared: true, crowded: true };
  withoutBusyPing(() => assert.deepEqual(fair(r), { ping: ping(20), download: 200, upload: 20, downloadPing: null, uploadPing: null, shared: true, crowded: true }));
  assert.deepEqual(r.downloadPing, ping(25), "the original was changed");
});

test("where busy ping is hidden, even unusable busy pings do no harm", () => {
  const junk = ping(NaN, { spikes: Infinity, count: 0, max: -Infinity });
  const d = withoutBusyPing(() => diagnose(link({ downloadPing: junk, uploadPing: junk })));
  assert.deepEqual(d, diagnose(link({ downloadPing: null, uploadPing: null })));
});

// ---- Rules that hold for any result

always("every sentence is finished, with no broken numbers", 1, (r, random) => {
  for (const text of texts(diagnose(r, anyPlan(random)))) {
    assert.doesNotMatch(text, /NaN|undefined|null|Infinity|∞|\[object|-\d|\s{2}|\.\./, text);
    assert.match(text, /^[A-Z\d].*[^\s]$/, text);
  }
});

always("at most three pieces of advice, none twice (the page lists them by title)", 2, (r, random) => {
  const all = titles(diagnose(r, anyPlan(random)));
  assert.ok(all.length <= 3, `${all.length} pieces of advice`);
  assert.equal(new Set(all).size, all.length, all.join("; "));
});

always("the grade matches the limits on the page, whatever the speeds and spikes", 3, (r) => {
  const pings = [r.downloadPing, r.uploadPing].flatMap((p) => (p ? [p.median] : []));
  const { busy } = diagnose(r);
  if (pings.length === 0) return assert.equal(busy, null);
  const added = Math.max(0, +(Math.max(...pings) - r.ping.median).toFixed(6));
  const grade = added < 5 ? "A+" : added < 30 ? "A" : added < 60 ? "B" : added < 200 ? "C" : added < 400 ? "D" : "F";
  assert.deepEqual([busy?.grade, busy?.added, busy?.ping], [grade, added, Math.max(...pings)]);
});

always("swapping the two busy pings swaps the blame and nothing else", 4, (r) => {
  if (r.downloadPing?.median === r.uploadPing?.median) return;
  const a = diagnose(r);
  const b = diagnose({ ...r, downloadPing: r.uploadPing, uploadPing: r.downloadPing });
  const other = { downloading: "uploading", uploading: "downloading", busy: "busy" } as const;
  assert.deepEqual(b.busy, a.busy && { ...a.busy, during: other[a.busy.during] });
  assert.deepEqual([b.headline, b.ratings], [a.headline, a.ratings]);
});

always("more delay under load never improves a rating", 5, (r, random) => {
  if (!r.uploadPing) return;
  const more = random() * 500;
  const worse = { ...r, uploadPing: { ...r.uploadPing, median: r.uploadPing.median + more, max: r.uploadPing.max + more } };
  const [before, after] = [levels(diagnose(r)), levels(diagnose(worse))];
  after.forEach((l, i) => assert.ok(RANK[l] <= RANK[before[i]!], `${before} became ${after} with ${more} ms more`));
});

always("more speed never lowers a rating", 6, (r, random) => {
  const faster = { ...r, download: r.download + anySpeed(random), upload: r.upload + anySpeed(random) };
  const [before, after] = [levels(diagnose(r)), levels(diagnose(faster))];
  after.forEach((l, i) => assert.ok(RANK[l] >= RANK[before[i]!], `${before} became ${after} at ${faster.download}/${faster.upload}`));
});

always("a plan changes the advice and nothing else", 7, (r, random) => {
  const plan = anyPlan(random);
  const { advice: _, ...told } = diagnose(r, plan);
  const { advice: __, ...untold } = diagnose(r);
  assert.deepEqual(told, untold, JSON.stringify(plan));
});

always("when speed is the main problem, the first advice is about speed", 8, (r, random) => {
  if (r.download >= 5 && r.upload >= 1.5) return;
  assert.match(titles(diagnose(r, anyPlan(random)))[0] ?? "no advice", /you pay for$|^Only a faster plan will raise your /);
});

// ---- High ping, just past the limit under load

test("a link too laggy for games when busy is not praised as responsive, with nothing to fix", () => {
  const d = diagnose(link({ ping: ping(120), downloadPing: ping(175), uploadPing: ping(170) }));
  assert.deepEqual(rating(d, "Online games"), { level: "Poor", why: "Usable on its own, but ping hits 175 ms when the connection is busy." });
  assert.doesNotMatch(d.headline, /stays responsive when busy/);
  assert.notDeepEqual(d.advice, []);
});
