// A failed upload, a ping that breaks, and answers that fit what is known.
import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import type { Half, Latency, Result } from "../../engine/index.ts";
import { measurePing } from "../../engine/ping.ts";
import { answer, assumesHome, type Evidence, halfAnswer, linkOf } from "../../web/answer.ts";
import { diagnose } from "../../web/diagnose.ts";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Found } from "../../web/finder.ts";
import { guide, type Known } from "../../web/guide.ts";
import { site } from "../../web/site.ts";
import { type KeptCheck, loadKept, saveKept } from "../../web/wifi.ts";

afterEach(() => { site.busyPing = true; site.limits = { download: 0, upload: 0 }; });
const NOW = Date.UTC(2026, 11, 30, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lat = (median: number, spikes = 0): Latency => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count: 40 });
const line = (o: Partial<Result> = {}): Result => ({ ping: lat(12), download: 300, upload: 40, downloadPing: lat(15), uploadPing: lat(16), ...o });
const PLAN = { download: 500, upload: 40 };
const say = (r: Result, k: Partial<Evidence> = {}, name?: string) =>
  answer({ at: NOW, result: r, ...(name && { name }) }, { entries: [], crowded: new Set(), plan: { download: 0, upload: 0 }, watches: [], found: null, wifi: null, home: null, ...k }, NOW);
const all = (a: { says: string; reasons: string[] }) => [a.says, ...a.reasons].join(" ");
const check = (near?: number, o: Partial<KeptCheck> = {}): KeptCheck => ({ at: NOW - HOUR, cable: true, kind: "lost", headline: "Your Wi-Fi loses speed on the way to “Den”.", ...(near && { near: { download: near, upload: 40 } }), ...o });

async function pings(t: TestContext, fails: (n: number) => Error | null, count = 12) {
  let now = 0, done = false, asked = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const before = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: "http://test/" }, configurable: true });
  t.after(() => { if (before) Object.defineProperty(globalThis, "location", before); else delete (globalThis as { location?: unknown }).location; });
  t.mock.method(globalThis, "fetch", async () => {
    const e = fails(asked++);
    await new Promise((r) => setTimeout(r, 20));
    if (e) throw e;
    return new Response("{}");
  });
  const end = measurePing({ server: "", test: "http://test/1", duration: 1, warmup: 1, streams: 1, pings: count, sockets: false }, () => {}).finally(() => (done = true));
  end.catch(() => {});
  for (; !done && now < 60_000; now += 5) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5);
  }
  return end;
}
test("a ping that breaks once is asked again, and shows as a spike", async (t) => {
  const p = await pings(t, (n) => (n === 5 ? new TypeError("Failed to fetch") : null));
  assert.equal(p.spikes, 1);
  assert.ok(p.max >= 250, String(p.max));
  assert.ok(p.median < 40, String(p.median));
});
test("the request that opens the connection may break too", async (t) => {
  assert.equal((await pings(t, (n) => (n < 2 ? new TypeError("Failed to fetch") : null))).spikes, 0);
});
test("a line that stays broken still ends the test", async (t) => {
  await assert.rejects(pings(t, (n) => (n > 4 ? new TypeError("Failed to fetch") : null)), TypeError);
});
test("other errors aren't asked again", async (t) => {
  let asked = 0;
  await assert.rejects(pings(t, (n) => { asked = n; return n === 3 ? new Error("Ping failed: HTTP 404") : null; }), /404/);
  assert.equal(asked, 3);
});

test("a failed upload still says what was measured", () => {
  const half: Half = { ping: lat(12), download: 94, downloadPing: null };
  const a = halfAnswer(half, "Upload stalled", false);
  assert.match(all(a), /download works.*94\.?0? Mbps.*12\.?0? ms.*Upload stalled/);
  assert.equal(a.next?.go, "run");
  assert.equal(halfAnswer(half, "Upload stalled", true).next?.go, "monitor", "a third try would end the same way");
  const no = halfAnswer(half, "Upload failed: HTTP 413", true);
  assert.match(all(no), /not from your connection/);
  assert.equal(no.next, null);
});

test("a slow line without a plan still hears of the delay that can be fixed", () => {
  const a = say(line({ download: 12, upload: 1, ping: lat(20), uploadPing: lat(500) }));
  assert.match(all(a), /may be what you pay for.*ping goes from 20.* to 500 ms.*enter your plan/);
  assert.match(a.next!.text, /Smart Queue/);
  const jumpy = say(line({ download: 3, ping: lat(12, 8) }));
  assert.match(all(jumpy), /unsteady too: 8 of 120/);
  assert.equal(jumpy.next?.go, "wifi");
  assert.equal(say(line({ download: 3 })).next?.go, "plan", "with nothing else wrong, the plan comes first");
  assert.match(all(say(line({ download: 3, ping: lat(12, 8) }), { plan: PLAN })), /less than you pay for.*unsteady too/);
  site.busyPing = false;
  assert.doesNotMatch(all(say(line({ download: 3, uploadPing: lat(500, 20) }))), /unsteady|ping goes/, "not where it can't be measured");
});

test("Wi-Fi isn't all of it if the line was slow beside the router too", () => {
  const both = say(line({ download: 25 }), { plan: PLAN, wifi: check(40) });
  assert.match(all(both), /^Too little reaches your home.*on the cable, that check got only 8% of the download/);
  assert.equal(both.next?.go, "times");
  assert.match(say(line({ download: 39 }), { plan: PLAN, wifi: check(40) }).says, /provider or the router, not your Wi-Fi/);
  const router = say(line({ download: 25 }), { plan: PLAN, wifi: check(40, { cable: false }) });
  assert.match(router.says, /slow beside your router too/);
  assert.match(router.next!.text, /with a cable/);
  for (const near of [480, undefined]) assert.match(say(line({ download: 100 }), { plan: PLAN, wifi: check(near) }).says, /^Your Wi-Fi is likely/, String(near));
  site.limits = { download: 42, upload: 0 };
  assert.match(say(line({ download: 25 }), { plan: PLAN, wifi: check(41) }).says, /^Your Wi-Fi is likely/, "this site's server held the first spot back");
});
test("what a room loses doesn't explain a test at the router", () => {
  for (const name of ["On a cable", "By the router"]) assert.doesNotMatch(all(say(line({ download: 100 }), { plan: PLAN, wifi: check(480) }, name)), /Your Wi-Fi is likely/, name);
});
test("the check keeps what the first spot got, and older ones still load", () => {
  let text = "";
  const store = { getItem: () => text, setItem: (_: string, v: string) => (text = v) };
  for (const k of [check(40), check()]) {
    saveKept(store, k);
    assert.deepEqual(loadKept(store), k);
  }
  for (const near of [3, null, { download: 5 }, { download: "5", upload: 1 }, { download: -1, upload: 1 }]) {
    text = JSON.stringify({ ...check(), near });
    assert.deepEqual(loadKept(store), check(), JSON.stringify(near));
  }
});

const TROUBLES = [line({ download: 3 }), line({ download: 8 }), line({ ping: lat(12, 8) }), line({ uploadPing: lat(200) }), line({ ping: lat(180), downloadPing: lat(185), uploadPing: lat(185) }), line({ download: 100 })];
test("on mobile data nothing is said of the router, the plan or the provider", () => {
  for (const r of TROUBLES) {
    const a = say(r, { link: "mobile", plan: PLAN, wifi: check(40) });
    const advice = diagnose(r, { download: 0, upload: 0 }, "mobile").advice.map((x) => x.title + x.detail).join(" ");
    for (const text of [all(a), advice]) assert.doesNotMatch(text, /router|provider|pay for|your Wi-Fi/, text);
    assert.ok(a.next === null || a.next.go === "run", a.next?.go);
  }
});
test("on a cable it isn't this device's Wi-Fi", () => {
  for (const r of TROUBLES) for (const k of [{ plan: PLAN }, { plan: PLAN, wifi: check(480) }, {}]) {
    const a = say(r, { link: "cable", ...k });
    assert.ok(!["wifi", "walk"].includes(a.next?.go ?? ""), all(a));
    assert.doesNotMatch(a.says, /Your Wi-Fi|likely the Wi-Fi|weak or crowded/);
  }
  assert.equal(say(TROUBLES[2]!, {}, "On a cable").next?.go, "finder", "its name says so too");
});
test("the page only asks how it is connected where the answer depends on it", () => {
  assert.equal(assumesHome(say(line())), false);
  for (const r of TROUBLES.slice(0, 4)) assert.equal(assumesHome(say(r)), true, say(r).says);
  assert.equal(assumesHome(say(TROUBLES[0]!, { crowded: new Set([NOW]) })), false);
  assert.deepEqual([undefined, {}, { type: "cellular" }, { type: "ethernet" }, { type: "wifi" }, { type: "none" }].map(linkOf), [null, null, "mobile", "cable", "wifi", null]);
});

const drop = (ago: number, offline?: true): Drop => ({ kind: "dropout", start: NOW - ago, end: NOW - ago + 5000, ...(offline && { offline }) });
const watch = (drops: Drop[]): Watch => ({ start: NOW - 5 * HOUR, end: NOW - HOUR, pings: 7000, usual: 12, paused: 0, drops });
const quiet = (from: number): Found => ({ id: "a", made: NOW, outages: [], hours: Array.from({ length: 48 }, (_, i) => ({ at: NOW - from + i * HOUR, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 1, internetPing: 12 })) });
const ask = (o: Partial<Known>) => guide("drops", { entries: [], crowded: new Set(), plan: PLAN, watches: [], found: null, wifi: null, now: NOW, ...o });
test("drops that the monitor saw count, also if the finder saw no outage", () => {
  const then = ask({ found: quiet(20 * DAY), watches: [watch([drop(2 * HOUR), drop(3 * HOUR)])] });
  assert.match(then.says, /The drops are real/, "the finder watched weeks before");
  const own = ask({ found: quiet(20 * DAY), watches: [watch([drop(2 * HOUR, true), drop(3 * HOUR, true)])] });
  assert.match(own.says, /this device's own connection: it said/);
  const beside = ask({ found: quiet(48 * HOUR), watches: [watch([drop(2 * HOUR), drop(3 * HOUR)])] });
  assert.match(beside.says, /this device's own connection: the problem finder saw no outage/);
  assert.match(beside.evidence.join(" "), /2 dropouts, 2 of them while/);
  assert.equal(beside.next.go, "walk");
  assert.match(ask({ found: quiet(48 * HOUR), watches: [watch([])] }).says, /saw no outage, so it may be one/);
});
test("dropouts that are no longer listed still count in the guide", () => {
  const w = watch([drop(2 * HOUR)]);
  const cut = { dropouts: 40, spikes: 0, time: 9000, own: 0, ownTime: 0, worst: 0 };
  assert.match(ask({ watches: [{ ...w, cut }] }).evidence.join(" "), /: 41 dropouts in/);
  assert.match(ask({ watches: [{ ...w, cut: { ...cut, own: 30, ownTime: 9000 } }] }).evidence.join(" "), /^30 of 41 dropouts/);
});
test("the guide doesn't put it all on the Wi-Fi either", () => {
  const entries = [1, 2, 3].map((d) => ({ at: NOW - d * DAY, result: line({ download: 25 }) }));
  const slow = (wifi: KeptCheck) => guide("slow", { entries, crowded: new Set(), plan: PLAN, watches: [], found: null, wifi, now: NOW });
  assert.deepEqual([slow(check(40)).next.go, slow(check(40, { cable: false })).next.go, slow(check(480)).next.go], ["times", "wifi", "wifi"]);
  assert.match(slow(check(40)).says, /^Too little reaches your home/);
  assert.match(slow(check(480)).says, /^Your Wi-Fi is likely/);
});
