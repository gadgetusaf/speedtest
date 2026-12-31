import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { cleanPlan, loadPlan, NO_PLAN, type Plan, planText, savePlan, share } from "../../web/plan.ts";
import { CHOICES, dataText, gb, HOURS, testGB } from "../../web/repeat.ts";
import { type Check, isOld, kindOf, loadCheck, nearName, NEW_CHECK, roomName, saveCheck, wifiVerdict } from "../../web/wifi.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const result = (download: number, upload = 20): Result => ({ ping, download, upload, downloadPing: null, uploadPing: null });
const attic: Check = { ...NEW_CHECK, room: "Attic" };
const cabled: Check = { ...attic, cable: true };
type Speeds = number | [down: number, up: number];
const results = (speeds: Speeds[]) => speeds.map((s) => (typeof s === "number" ? result(s) : result(...s)));

const MOVE = "Try moving the router closer or into the open, or add a mesh unit or access point near that room.";
const NO_PLAN_NOTE = "Enter your plan's speeds under “All the numbers” to see whether your provider delivers them.";
const FINE = "You got close to your plan's speed by the router, so your provider looks fine.";
const LOST = "Your Wi-Fi loses speed on the way to “Attic”.";
const SAME = "“Attic” is about as fast as beside the router.";
const VARIED = "The tests varied too much to tell.";
const AGAIN = "Pause other downloads and streams, then test both spots again.";
const NOT_DISTANCE = "Distance from the router isn't what's slowing you down there.";
const TRY_CABLE = "To see whether that's your provider, repeat the first step on a cable.";
const BLAME = "That points to your provider or the router itself, though this site's server can also be the limit.";

interface Case {
  name: string;
  near: Speeds[];
  far: Speeds[];
  check?: Check;
  plan?: Plan;
  headline: string;
  notes: string[];
}
const cases: Case[] = [
  { name: "a 19% loss is normal between two tests", near: [100, 100], far: [81, 81], headline: SAME, notes: [NOT_DISTANCE, NO_PLAN_NOTE] },
  {
    name: "a loss of exactly 20% counts, as the docs say", near: [100, 100], far: [80, 80], headline: LOST,
    notes: ["Download is 20% lower there: 80.0 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  {
    name: "a 21% loss counts", near: [100, 100], far: [79, 79], headline: LOST,
    notes: ["Download is 21% lower there: 79.0 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  { name: "one room test as fast as one at the router leaves it unclear", near: [100, 300], far: [100, 50], headline: VARIED, notes: [AGAIN, NO_PLAN_NOTE] },
  {
    name: "every room test only just slower is clear enough", near: [100, 300], far: [99.99, 50], headline: LOST,
    notes: ["Download is 63% lower there: 75.0 Mbps, against 200 by the router.", MOVE, NO_PLAN_NOTE],
  },
  { name: "tests that overlap don't matter when the typical loss is small", near: [100, 120], far: [90, 110], headline: SAME, notes: [NOT_DISTANCE, NO_PLAN_NOTE] },
  {
    name: "the larger loss comes first, even if it's upload", near: [[100, 50], [100, 50]], far: [[70, 10], [70, 10]], headline: LOST,
    notes: ["Upload is 80% lower there: 10.0 Mbps, against 50.0 by the router.", "Download is 30% lower there: 70.0 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  {
    name: "a clear download loss is reported even if upload varied, without a claim about upload", near: [[100, 10], [100, 90]], far: [[50, 20], [50, 20]], headline: LOST,
    notes: ["Download is 50% lower there: 50.0 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  { name: "upload alone can make the check unclear", near: [[100, 10], [100, 90]], far: [[100, 20], [100, 20]], headline: VARIED, notes: [AGAIN, NO_PLAN_NOTE] },
  {
    name: "a loss is measured against the cable when one was used", near: [1435, 1435], far: [0.94, 0.94], check: cabled, headline: LOST,
    notes: ["Download is 100% lower there: 0.94 Mbps, against 1,435 on the cable.", MOVE, NO_PLAN_NOTE],
  },
  {
    name: "a room as fast as the cable clears the Wi-Fi", near: [100, 100], far: [98, 98], check: cabled, plan: { download: 100, upload: 0 },
    headline: "“Attic” is about as fast as the cable.",
    notes: ["Wi-Fi isn't what's slowing you down there.", "You got close to your plan's speed on the cable, so your provider looks fine."],
  },
  {
    name: "an unnamed room is called Other room", near: [100, 100], far: [50, 50], check: NEW_CHECK, headline: "Your Wi-Fi loses speed on the way to “Other room”.",
    notes: ["Download is 50% lower there: 50.0 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  {
    name: "no signal at all in the room is a 100% loss", near: [100, 100], far: [0, 0], headline: LOST,
    notes: ["Download is 100% lower there: 0.00 Mbps, against 100 by the router.", MOVE, NO_PLAN_NOTE],
  },
  {
    name: "from 70% of the plan, Wi-Fi may be what's missing", near: [70, 70], far: [70, 70], plan: { download: 100, upload: 0 }, headline: SAME,
    notes: [NOT_DISTANCE, "You got 70% of your plan's download speed by the router. Wi-Fi often takes that much; a test on a cable would show what your provider delivers."],
  },
  { name: "from 90% of the plan, the provider is fine", near: [90, 90], far: [90, 90], plan: { download: 100, upload: 0 }, headline: SAME, notes: [NOT_DISTANCE, FINE] },
  {
    name: "a little short of the plan on a cable is only said", near: [80, 80], far: [80, 80], check: cabled, plan: { download: 100, upload: 0 }, headline: "“Attic” is about as fast as the cable.",
    notes: ["Wi-Fi isn't what's slowing you down there.", "You got 80% of your plan's download speed on the cable. That's a little under what you pay for, which is common."],
  },
  {
    name: "69% of the plan is too little, and Wi-Fi only hints at the provider", near: [69, 69], far: [69, 69], plan: { download: 100, upload: 0 }, headline: SAME,
    notes: [NOT_DISTANCE, `Even by the router you got 69% of your plan's download speed. ${TRY_CABLE}`],
  },
  {
    name: "both directions short of the plan are named, and a cable points to the provider", near: [[40, 5], [40, 5]], far: [[40, 5], [40, 5]], check: cabled, plan: { download: 100, upload: 10 },
    headline: "“Attic” is about as fast as the cable.",
    notes: ["Wi-Fi isn't what's slowing you down there.", `Even on the cable you got 40% of your plan's download speed and 50% of your plan's upload speed. ${BLAME}`],
  },
  {
    name: "only upload short of the plan names only upload", near: [[100, 5], [100, 5]], far: [[100, 5], [100, 5]], plan: { download: 100, upload: 10 }, headline: SAME,
    notes: [NOT_DISTANCE, `Even by the router you got 50% of your plan's upload speed. ${TRY_CABLE}`],
  },
  { name: "a plan with only upload is enough to judge the provider", near: [100, 100], far: [100, 100], plan: { download: 0, upload: 20 }, headline: SAME, notes: [NOT_DISTANCE, FINE] },
  {
    name: "a slow room isn't the provider's fault", near: [100, 100], far: [10, 10], plan: { download: 100, upload: 20 }, headline: LOST,
    notes: ["Download is 90% lower there: 10.0 Mbps, against 100 by the router.", MOVE, FINE],
  },
  { name: "the plan is held against the typical test, not the slowest", near: [70, 110], far: [80, 95], plan: { download: 100, upload: 0 }, headline: SAME, notes: [NOT_DISTANCE, FINE] },
  {
    name: "an unclear check still reports a shortfall at the router", near: [20, 80], far: [30, 30], plan: { download: 100, upload: 0 }, headline: VARIED,
    notes: [AGAIN, `Even by the router you got 50% of your plan's download speed. ${TRY_CABLE}`],
  },
];
for (const c of cases) {
  test(`Wi-Fi check: ${c.name}`, () => {
    assert.deepEqual(wifiVerdict(results(c.near), results(c.far), c.check ?? attic, c.plan ?? NO_PLAN), { headline: c.headline, notes: c.notes });
  });
}

test("Wi-Fi check: a room faster than the cable points to the cable, never to the provider", () => {
  const v = wifiVerdict(results([[94, 20], [95, 20]]), results([[400, 20], [420, 20]]), cabled, { download: 500, upload: 20 })!;
  assert.deepEqual(v, {
    headline: "“Attic” was faster than the cable.",
    notes: [
      "Download reached 410 Mbps on Wi-Fi there, against 94.5 on the cable.",
      "Suspect the cable, its adapter or the port, as some stop at about 100 Mbps. Try another cable or port before you judge your provider.",
    ],
  });
  assert.equal(kindOf(v), "unclear", "the guide takes “same” on a cable as a sign against the provider");
  const both = wifiVerdict(results([[94, 40], [95, 40]]), results([[400, 10], [420, 10]]), cabled, { download: 500, upload: 40 })!;
  assert.equal(both.headline, LOST);
  assert.doesNotMatch(both.notes.join(" "), /points to your provider/);
});

test("Wi-Fi check: tests are too old to compare with after an hour, also if the clock was set back", () => {
  const hour = 3_600_000;
  assert.deepEqual([[], [10 * hour], [1, 10 * hour], [9 * hour - 1], [11 * hour + 1]].map((ats) => isOld(ats, 10 * hour)), [false, false, false, true, true]);
});

test("Wi-Fi check: one test in the room is no verdict, however slow", () => {
  assert.equal(wifiVerdict(results([100, 100]), results([1]), attic, NO_PLAN), null);
});

test("Wi-Fi check: tests are filed under the spot's name", () => {
  assert.deepEqual([nearName(attic), nearName(cabled), roomName(attic), roomName(NEW_CHECK)], ["By the router", "On a cable", "Attic", "Other room"]);
});

const saved = (value: unknown) => ({ getItem: () => JSON.stringify(value) });

test("a saved check keeps the first two test times and drops what isn't a time", () => {
  const c = loadCheck(saved({ cable: false, room: "Attic", near: ["1", 11, null, 12, 13], far: [21, 22, 23] }));
  assert.deepEqual(c, { cable: false, room: "Attic", near: [11, 12], far: [21, 22] });
});

test("a saved check's room name is tidied and cut to 30 characters", () => {
  assert.equal(loadCheck(saved({ room: "  Guest \n room " })).room, "Guest room");
  assert.equal(loadCheck(saved({ room: "x".repeat(31) })).room, "x".repeat(30));
});

test("a saved check is on a cable only if it says exactly true", () => {
  for (const cable of ["false", 1, null]) assert.equal(loadCheck(saved({ cable })).cable, false, `cable: ${JSON.stringify(cable)}`);
});

test("blocked storage starts a new check and an empty plan", () => {
  const blocked = { getItem: (): string => { throw new Error("SecurityError"); }, setItem() {} };
  assert.deepEqual(loadCheck(blocked), { cable: false, room: "", near: [], far: [] });
  assert.deepEqual(loadPlan(blocked), { download: 0, upload: 0 });
});

test("the plan and the check don't overwrite each other in one storage", () => {
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) };
  const c = { cable: true, room: "Attic", near: [5, 6], far: [7] };
  savePlan(store, { download: 500, upload: 50 });
  saveCheck(store, c);
  assert.deepEqual(loadPlan(store), { download: 500, upload: 50 });
  assert.deepEqual(loadCheck(store), c);
});

test("a plan may be up to 1,000,000 Mbps, and no more", () => {
  assert.deepEqual(cleanPlan({ download: 1_000_000, upload: 1_000_000.01 }), { download: 1_000_000, upload: 0 });
});

test("a plan below 1 Mbps is kept, and zero or less means unknown", () => {
  assert.deepEqual(cleanPlan({ download: 0.5, upload: -0.5 }), { download: 0.5, upload: 0 });
});

test("a plan typed as text isn't trusted, and unknown fields are dropped", () => {
  assert.deepEqual(cleanPlan({ download: "500", upload: 20, name: "Fiber" }), { download: 0, upload: 20 });
});

test("the share of a plan is a fraction of the right direction, and null only without a plan", () => {
  const plan = { download: 1000, upload: 0 };
  assert.equal(share(result(690, 20), plan, "download"), 0.69);
  assert.equal(share(result(690, 20), plan, "upload"), null);
  assert.equal(share(result(0, 20), plan, "download"), 0, "a dead download got 0% of the plan, which is known");
});

test("plan text with only a download plan says nothing about upload", () => {
  assert.equal(planText(result(1100, 20), { download: 1000, upload: 0 }), "You got 110% of the download speed you pay for.");
});

test("plan text rounds to the nearest percent and shows 0%", () => {
  assert.equal(planText(result(994, 0), { download: 1000, upload: 20 }), "You got 99% of the download speed and 0% of the upload speed you pay for.");
  assert.equal(planText(result(996, 0), { download: 1000, upload: 20 }), "You got 100% of the download speed and 0% of the upload speed you pay for.");
});

for (const [n, text, why] of [
  [0.0099, "under 10 MB", "just below 10 MB"],
  [0.01, "10 MB", "exactly 10 MB"],
  [0.264, "260 MB", "rounds down to tens of MB"],
  [0.266, "270 MB", "rounds up to tens of MB"],
  [0.994, "990 MB", "the last amount in MB"],
  [0.995, "1.0 GB", "never 1000 MB"],
  [9.94, "9.9 GB", "one decimal below 10 GB"],
  [10, "10 GB", "no decimals from 10 GB"],
  [10.6, "11 GB", "whole GB are rounded, not cut"],
] as const) {
  test(`data size: ${n} GB reads "${text}" (${why})`, () => assert.equal(gb(n), text));
}

test("a test moves what the README says: about 250 MB at 100 Mbps, 2.5 GB at a gigabit", () => {
  for (const [mbps, promised] of [[100, 0.25], [1000, 2.5]] as const) {
    const got = testGB(result(mbps, mbps));
    assert.ok(Math.abs(got / promised - 1) <= 0.1, `${mbps} Mbps each way: ${got} GB, not about ${promised}`);
  }
});

test("repeating offers 15, 30 and 60 minutes for 12 hours, and halving the wait doubles the data", () => {
  assert.deepEqual([CHOICES, HOURS], [[15, 30, 60], 12]);
  // 960 Mbps in all for 10.5 s is 1.26 GB: 48, 24 or 12 times.
  const totals = CHOICES.map((m) => dataText(result(480, 480), m));
  assert.deepEqual(totals, ["60 GB", "30 GB", "15 GB"].map((t) => `At your last speeds, that's up to 1.3 GB a test, or ${t} over 12 hours.`));
});
