// The advice under an answer, and which test inside the home counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { answer, type Evidence, newer } from "../../web/answer.ts";
import { type Aside, diagnose } from "../../web/diagnose.ts";
import type { FromHome } from "../../web/home/back.ts";
import { NO_PLAN } from "../../web/plan.ts";
import { held, once } from "../../web/twice.ts";

const NOW = Date.UTC(2026, 11, 30, 12);
const lat = (median: number, spikes = 0): Latency => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count: 20 });
const line = (o: Partial<Result> = {}): Result => ({ ping: lat(12), download: 300, upload: 40, downloadPing: lat(15), uploadPing: lat(16), ...o });
const jumpy = line({ ping: lat(12, 4), downloadPing: lat(15, 4), uploadPing: lat(16, 4) });
const PLAN = { download: 300, upload: 40 };
const NONE: Evidence = { entries: [], crowded: new Set(), plan: NO_PLAN, watches: [], found: null, wifi: null, home: null };
const same = { at: NOW - 3_600_000, cable: true, kind: "same" as const, headline: "Wi-Fi was as fast as the cable." };
const home = (at: number): FromHome => ({ at, phone: { download: 400, upload: 200 }, line: { download: 60, upload: 40 }, how: "cable", port: 0, crowded: false, busy: false, vpn: false, slow: false });
const say = (r: Result, k: Partial<Evidence> = {}) => answer({ at: NOW, result: r }, { ...NONE, ...k }, NOW);
const advice = (r: Result, aside: Aside, plan = NO_PLAN) => diagnose(r, plan, null, aside).advice.map((a) => `${a.title}. ${a.detail}`);

test("advice doesn't blame the Wi-Fi where the answer ruled it out", () => {
  const a = say(jumpy, { wifi: same });
  assert.match(a.says, /probably not because of Wi-Fi/);
  assert.equal(a.notWifi, true);
  assert.match(advice(jumpy, {}).join(" "), /weak or crowded Wi-Fi/);
  const told = advice(jumpy, { notWifi: a.notWifi }).join(" ");
  assert.match(told, /12 of 60 pings spiked/);
  assert.doesNotMatch(told, /crowded Wi-Fi|closer to the router|cable/);
  const most = line({ upload: 3.2 });
  const plan = { download: 300, upload: 4 };
  assert.match(advice(most, {}, plan).join(" "), /Wi-Fi often takes that much/);
  const nearly = say(most, { plan, wifi: same });
  assert.match(nearly.says, /^You get most of what you pay for/);
  assert.match(advice(most, { notWifi: nearly.notWifi }, plan).join(" "), /You got 80% of the upload you pay for\. A little less than the plan is common\./);
});

test("only an answer that points away from Wi-Fi says so", () => {
  const slow = line({ download: 60 });
  assert.equal(say(slow, { plan: PLAN, home: home(NOW - 1000) }).notWifi, true, "the line");
  assert.equal(say(slow, { plan: PLAN, wifi: same }).notWifi, true, "the provider or the router");
  for (const a of [say(line()), say(jumpy), say(slow), say(slow, { plan: PLAN }), say(slow, { plan: PLAN, wifi: { ...same, kind: "lost" } })]) assert.equal(a.notWifi, undefined, a.says);
});

test("a test that something else may have slowed doesn't send anyone to the provider", () => {
  const low = line({ download: 60 });
  assert.match(advice(low, {}, PLAN).join(" "), /call your provider/);
  for (const [r, plan] of [[low, PLAN], [jumpy, NO_PLAN], [line({ download: 8 }), NO_PLAN], [line({ uploadPing: lat(300) }), NO_PLAN]] as const) {
    const got = advice(r, { doubtful: true }, plan);
    assert.deepEqual(got.map((a) => a.split(". ")[0]), ["Don't go by this test alone"]);
  }
  assert.deepEqual(advice(line(), { doubtful: true }, PLAN), [], "a good test needs no doubt");
  // What slowed it can't have brought it up to the plan.
  const full = line({ download: 10 });
  assert.deepEqual(advice(full, { doubtful: true }, { download: 10, upload: 40 }), advice(full, {}, { download: 10, upload: 40 }));
});

test("the later test inside the home counts", () => {
  const [old, late] = [home(1000), home(2000)];
  assert.equal(newer(old, late), late);
  assert.equal(newer(late, old), late);
  assert.equal(newer(old, null), old);
  assert.equal(newer(null, old), old);
  assert.equal(newer(undefined, null), null);
});

test("a second click and a held Enter don't press again", () => {
  let n = 0;
  const press = once(() => n++);
  for (const detail of [1, 2, 3, 0]) press({ detail } as MouseEvent);
  assert.equal(n, 2);
  const stopped = (key: string, repeat: boolean) => { let yes = false; held({ key, repeat, preventDefault: () => { yes = true; } } as KeyboardEvent); return yes; };
  assert.deepEqual([stopped("Enter", true), stopped("Enter", false), stopped("Tab", true)], [true, false, false]);
});
