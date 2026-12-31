import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { cleanPlan, loadPlan, NO_PLAN, type Plan, planText, savePlan, share } from "../../web/plan.ts";
import { dataText, gb } from "../../web/repeat.ts";
import { type Check, loadCheck, NEW_CHECK, roomName, saveCheck, wifiVerdict } from "../../web/wifi.ts";

const CHECK_KEY = "speedtest.wifi-check";
const PLAN_KEY = "speedtest.plan";
const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const result = (download: number, upload = 20): Result => ({ ping, download, upload, downloadPing: null, uploadPing: null });
const attic: Check = { ...NEW_CHECK, room: "Attic" };

const MOVE = "Try moving the router closer or into the open, or add a mesh unit or access point near that room.";
const ENTER = "Enter your plan's speeds under “All the numbers” to see whether your provider delivers them.";
const DISTANCE = "Distance from the router isn't what's slowing you down there.";
const LOSES = "Your Wi-Fi loses speed on the way to “Attic”.";
const SAME = "“Attic” is about as fast as beside the router.";
const VARIED = "The tests varied too much to tell.";

/** Holds text like a browser does; `full` makes every write fail. */
function storage(initial: Record<string, string> = {}) {
  const held = new Map(Object.entries(initial));
  return {
    held,
    full: false,
    getItem(k: string) { return held.get(k) ?? null; },
    setItem(k: string, v: string) {
      if (this.full) throw new DOMException("no room", "QuotaExceededError");
      held.set(k, String(v));
    },
    removeItem(k: string) { held.delete(k); },
  };
}
const blocked = { getItem(): string | null { throw new DOMException("denied", "SecurityError"); }, setItem() {} };
const checkFrom = (text: string) => loadCheck(storage({ [CHECK_KEY]: text }));
const planFrom = (text: string) => loadPlan(storage({ [PLAN_KEY]: text }));

/** The same numbers on every run (mulberry32). */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  return { next, pick };
}
type Random = ReturnType<typeof seeded>;
const JUNK: unknown[] = [null, true, false, 0, -1, 1e308, 0.5, 500, "", "500", "Attic", "\ud83d", "a\nb", [], [5], [5, 6, 7], ["5", null, 9], {}, { length: 2, 0: 5, 1: 6 }];
/** Speeds as saved tests hold them: 0 to 1,000,000 with two decimals. */
const mbps = (r: Random) => (r.next() < 0.1 ? r.pick([0, 0.01, 1_000_000]) : Math.round(10 ** (r.next() * 5) * 100) / 100);
function scene(r: Random) {
  const [down, up] = [mbps(r), mbps(r)];
  const near = (x: number) => Math.min(1_000_000, Math.round(x * (0.5 + r.next() * 0.7) * 100) / 100);
  const spot = () => Array.from({ length: 2 + Math.floor(r.next() * 2) }, () => result(near(down), near(up)));
  const plan: Plan = { download: r.pick([0, mbps(r)]), upload: r.pick([0, mbps(r)]) };
  return { near: spot(), far: spot(), check: { ...attic, cable: r.next() < 0.5 }, plan };
}

// ---- A saved check -------------------------------------------------------

test("check: storage the browser blocks gives a fresh check", () => {
  assert.deepEqual(loadCheck(blocked), { cable: false, room: "", near: [], far: [] });
});

test("check: only a real true means a cable was used", () => {
  for (const v of ['"true"', '"false"', "1", "{}", "[true]", "null"]) assert.equal(checkFrom(`{"cable":${v}}`).cable, false, `cable: ${v}`);
});

test("check: junk between good test times doesn't use up their places", () => {
  assert.deepEqual(checkFrom('{"near":[null,"4",true,{"at":4},[4],5,6]}').near, [5, 6]);
});

test("check: an oversized list of times is cut to the first two", () => {
  const many = JSON.stringify(Array.from({ length: 50_000 }, (_, i) => i + 1));
  const c = checkFrom(`{"near":${many},"far":${many}}`);
  assert.deepEqual([c.near, c.far], [[1, 2], [1, 2]]);
});

test("check: things that only look like lists hold no test times", () => {
  for (const v of ['{"length":2,"0":5,"1":6}', '"56"', "true"]) {
    const c = checkFrom(`{"near":${v},"far":${v}}`);
    assert.deepEqual([c.near, c.far], [[], []], v);
  }
});

test("check: one damaged spot doesn't lose the rest", () => {
  assert.deepEqual(checkFrom('{"cable":true,"room":"Attic","near":"gone","far":[7,8]}'), { cable: true, room: "Attic", near: [], far: [7, 8] });
  assert.deepEqual(checkFrom('{"cable":"?","room":["?"],"near":[5,6]}'), { cable: false, room: "", near: [5, 6], far: [] });
});

test("check: a __proto__ in storage sets nothing", () => {
  const evil = '{"cable":true,"room":"Evil","near":[1,2],"far":[3,4]}';
  const c = checkFrom(`{"__proto__":${evil},"constructor":{"prototype":${evil}}}`);
  assert.deepEqual([c.cable, c.room, c.near, c.far], [false, "", [], []]);
  assert.equal(({} as Partial<Check>).room, undefined, "no other object changed");
});

test("check: unknown fields are left behind", () => {
  assert.deepEqual(Object.keys(checkFrom('{"room":"Attic","near":[5],"html":"<b>","toString":1}')).sort(), ["cable", "far", "near", "room"]);
});

test("check: an oversized room name is cut to 30 characters without splitting an emoji", () => {
  assert.equal(checkFrom(JSON.stringify({ room: "🛋".repeat(10_000) })).room, "🛋".repeat(30));
});

test("check: line breaks and odd spaces in a room name become single spaces", () => {
  assert.equal(checkFrom(JSON.stringify({ room: "\u2028 Top\r\n\t\u00a0floor\u3000\ufeff" })).room, "Top floor");
});

test("check: a room name of only blanks counts as none", () => {
  assert.equal(roomName(checkFrom(JSON.stringify({ room: " \n\u00a0\u2003\t" }))), "Other room");
});

test("check: names full of quotes, markup and control characters survive a reload exactly", () => {
  for (const room of ['"},"cable":true,"x":{"', "</script><script>", "back\\slash\\", "nul\0l", "it’s “mine”", "👩‍👩‍👧 room", "غرفة"]) {
    const store = storage();
    saveCheck(store, { ...attic, room, near: [5] });
    assert.deepEqual(loadCheck(store), { cable: false, room, near: [5], far: [] }, JSON.stringify(room));
  }
});

test("check: a full storage reports the error and keeps the last check", () => {
  const store = storage();
  saveCheck(store, { ...attic, near: [5, 6] });
  store.full = true;
  assert.throws(() => saveCheck(store, { ...attic, room: "Den" }), { name: "QuotaExceededError" });
  assert.deepEqual(loadCheck(store), { cable: false, room: "Attic", near: [5, 6], far: [] });
});

test("check and plan: share one storage without overwriting each other or anything else", () => {
  const store = storage({ "speedtest.history": "[]" });
  saveCheck(store, { ...attic, near: [5] });
  savePlan(store, { download: 500, upload: 20 });
  assert.deepEqual([...store.held.keys()].sort(), ["speedtest.history", PLAN_KEY, CHECK_KEY].sort());
  assert.equal(loadCheck(store).room, "Attic");
  assert.deepEqual(loadPlan(store), { download: 500, upload: 20 });
});

test("check: 3,000 random damaged ones all load as valid, and stay the same when saved again", () => {
  const r = seeded(1);
  for (let i = 0; i < 3000; i++) {
    const text = JSON.stringify(Object.fromEntries(["cable", "room", "near", "far"].filter(() => r.next() < 0.8).map((k) => [k, r.pick(JUNK)])));
    const c = checkFrom(text);
    assert.equal(typeof c.cable, "boolean", text);
    assert.ok(typeof c.room === "string" && c.room.isWellFormed() && c.room === c.room.trim(), text);
    for (const ats of [c.near, c.far]) assert.ok(Array.isArray(ats) && ats.length <= 2 && ats.every(Number.isFinite), text);
    const store = storage();
    saveCheck(store, c);
    assert.deepEqual(loadCheck(store), c, text);
  }
});

// ---- The plan ------------------------------------------------------------

test("plan: storage the browser blocks means no plan", () => {
  assert.deepEqual(loadPlan(blocked), { download: 0, upload: 0 });
});

test("plan: values that would only turn into numbers are refused, and the good one is kept", () => {
  for (const v of ['"500"', "[500]", "true", '"0x1F4"', "{}", "null"]) assert.deepEqual(planFrom(`{"download":${v},"upload":20}`), { download: 0, upload: 20 }, `download: ${v}`);
});

test("plan: the largest speed the form takes is kept", () => {
  assert.deepEqual(planFrom('{"download":1000000,"upload":1e6}'), { download: 1_000_000, upload: 1_000_000 });
});

test("plan: anything over the largest speed is dropped, not cut down to it", () => {
  for (const v of ["1000000.01", "1e7", "1e999"]) assert.deepEqual(planFrom(`{"download":${v},"upload":20}`), { download: 0, upload: 20 }, v);
});

test("plan: a slow plan's decimals are kept", () => {
  assert.deepEqual(planFrom('{"download":0.056,"upload":0.0336}'), { download: 0.056, upload: 0.0336 });
});

test("plan: a backup without one, or with something else in its place, means no plan", () => {
  for (const v of [undefined, null, "500/20", 500, true, [500, 20], () => 5]) assert.deepEqual(cleanPlan(v), { download: 0, upload: 0 }, String(v));
});

test("plan: a __proto__ in storage sets nothing", () => {
  const p = planFrom('{"__proto__":{"download":500,"upload":20}}');
  assert.deepEqual([p.download, p.upload], [0, 0]);
  assert.equal(({} as Partial<Plan>).download, undefined, "no other object changed");
});

test("plan: only the two speeds are written to storage", () => {
  const store = storage();
  savePlan(store, { download: 500, upload: Infinity, account: "12345" } as Plan);
  assert.deepEqual(JSON.parse(store.held.get(PLAN_KEY)!), { download: 500, upload: 0 });
});

test("plan: a cleared plan replaces the saved one", () => {
  const store = storage({ [PLAN_KEY]: '{"download":500,"upload":20}' });
  savePlan(store, { download: 0, upload: 0 });
  assert.deepEqual(loadPlan(store), { download: 0, upload: 0 });
});

test("plan: a full storage reports the error and keeps the last plan", () => {
  const store = storage({ [PLAN_KEY]: '{"download":500,"upload":20}' });
  store.full = true;
  assert.throws(() => savePlan(store, { download: 100, upload: 10 }), { name: "QuotaExceededError" });
  assert.deepEqual(loadPlan(store), { download: 500, upload: 20 });
});

test("plan: 3,000 random damaged ones come out in range, unchanged by a second cleaning", () => {
  const r = seeded(2);
  for (let i = 0; i < 3000; i++) {
    const value = () => (r.next() < 0.5 ? r.pick([...JUNK, NaN, Infinity, -Infinity, -0]) : (r.next() - 0.3) * 10 ** (r.next() * 9));
    const from = Object.freeze({ download: value(), upload: value() });
    const p = cleanPlan(from);
    for (const key of ["download", "upload"] as const) {
      const v = from[key];
      const good = typeof v === "number" && v >= 0.01 && v <= 1_000_000;
      assert.ok(Object.is(p[key], good ? v : 0), `${key} ${String(v)} became ${p[key]}`);
    }
    assert.deepEqual(cleanPlan(p), p);
  }
});

test("plan: a test that moved nothing reached 0% of it, which isn't the same as unknown", () => {
  assert.equal(planText(result(0, 0), { download: 500, upload: 20 }), "You got 0% of the download speed and 0% of the upload speed you pay for.");
});

test("plan: the share of an impossible plan is unknown", () => {
  for (const bad of [0, -0, -500, NaN]) assert.equal(share(result(100), { download: bad, upload: 20 }, "download"), null, `plan of ${bad}`);
});

test("plan: a vanishingly small plan never shows Infinity%", () => {
  const p = planFrom('{"download":5e-324}');
  assert.doesNotMatch(planText(result(94), p) ?? "", /Infinity|NaN/);
});

// ---- The verdict ---------------------------------------------------------

test("verdict: none while either spot is short of tests", () => {
  const some = (n: number) => Array.from({ length: n }, () => result(100));
  for (const [n, f] of [[0, 0], [2, 0], [2, 1], [0, 2], [5, 1]] as const) assert.equal(wifiVerdict(some(n), some(f), attic, NO_PLAN), null, `${n} near, ${f} far`);
});

test("verdict: a room name with markup or replacement patterns is shown as typed", () => {
  for (const room of ["<img src=x onerror=alert(1)>", "&amp;", "$& $1 $$", "%s ${room}", "“quoted”"]) {
    const v = wifiVerdict([result(100), result(100)], [result(10), result(10)], { ...attic, room }, NO_PLAN);
    assert.equal(v?.headline, `Your Wi-Fi loses speed on the way to “${room}”.`);
  }
});

test("verdict: a dead spot is 100% lower", () => {
  assert.deepEqual(wifiVerdict([result(100, 0), result(100, 0)], [result(0, 0), result(0, 0)], attic, NO_PLAN), {
    headline: LOSES, notes: ["Download is 100% lower there: 0.00 Mbps, against 100 by the router.", MOVE, ENTER],
  });
});

test("verdict: nothing at the router is reported as 0% of the plan", () => {
  const v = wifiVerdict([result(0), result(0)], [result(0), result(0)], { ...attic, cable: true }, { download: 500, upload: 20 });
  assert.equal(v?.notes.at(-1), "Even on the cable you got 0% of your plan's download speed. That points to your provider or the router itself, though this site's server can also be the limit.");
});

test("verdict: the largest speeds a saved test can hold read well", () => {
  const v = wifiVerdict([result(1e6, 1e6), result(1e6, 1e6)], [result(5e5, 1e6), result(5e5, 1e6)], attic, { download: 1e6, upload: 1e6 });
  assert.deepEqual(v, {
    headline: LOSES,
    notes: ["Download is 50% lower there: 500,000 Mbps, against 1,000,000 by the router.", MOVE, "You got close to your plan's speed by the router, so your provider looks fine."],
  });
});

test("verdict: the smallest speeds a saved test can hold are still compared", () => {
  const v = wifiVerdict([result(0.04, 0.04), result(0.04, 0.04)], [result(0.04, 0.01), result(0.04, 0.01)], attic, NO_PLAN);
  assert.deepEqual(v, { headline: LOSES, notes: ["Upload is 75% lower there: 0.01 Mbps, against 0.04 by the router.", MOVE, ENTER] });
});

test("verdict: a damaged plan counts as none", () => {
  const v = wifiVerdict([result(100), result(100)], [result(100), result(100)], attic, planFrom('{"download":-500,"upload":"20"}'));
  assert.deepEqual(v, { headline: SAME, notes: [DISTANCE, ENTER] });
});

test("verdict: one broken test among three doesn't decide it", () => {
  const good = [result(500), result(500), result(500)];
  assert.equal(wifiVerdict(good, [result(490), result(0.01), result(495)], attic, NO_PLAN)?.headline, SAME);
});

test("verdict: a room test that ties with one at the router leaves it unclear", () => {
  const v = wifiVerdict([result(100), result(100)], [result(100), result(40)], attic, NO_PLAN);
  assert.deepEqual(v, { headline: VARIED, notes: ["Pause other downloads and streams, then test both spots again.", ENTER] });
});

test("verdict: wild uploads don't hide a clear download loss, and aren't blamed", () => {
  const v = wifiVerdict([result(100, 900), result(100, 1)], [result(50, 2), result(50, 3)], attic, NO_PLAN);
  assert.deepEqual(v, { headline: LOSES, notes: ["Download is 50% lower there: 50.0 Mbps, against 100 by the router.", MOVE, ENTER] });
});

test("verdict: exactly 20% slower is a loss, as only smaller differences are normal", () => {
  assert.equal(wifiVerdict([result(100), result(100)], [result(80), result(80)], attic, NO_PLAN)?.headline, LOSES);
});

test("verdict: 3,000 random checks never show a broken number or a repeated note", () => {
  // The page uses each note as its key, so a repeat would crash it.
  const r = seeded(3);
  for (let i = 0; i < 3000; i++) {
    const s = scene(r);
    const v = wifiVerdict(s.near, s.far, s.check, s.plan)!;
    const input = JSON.stringify(s);
    assert.doesNotMatch([v.headline, ...v.notes].join(" "), /NaN|Infinity|undefined|null|-\d|\de[+-]/, input);
    assert.equal(new Set(v.notes).size, v.notes.length, input);
    for (const [, n] of v.notes.join(" ").matchAll(/(\d+)% lower/g)) assert.ok(+n! >= 20 && +n! <= 100, `${n}% lower: ${input}`);
  }
});

test("verdict: 1,000 random checks read the same in any test order, and leave the tests alone", () => {
  const r = seeded(4);
  for (let i = 0; i < 1000; i++) {
    const s = scene(r);
    const [near, far] = [Object.freeze(s.near) as Result[], Object.freeze(s.far) as Result[]];
    assert.deepEqual(wifiVerdict(near.toReversed(), far.toReversed(), s.check, s.plan), wifiVerdict(near, far, s.check, s.plan), JSON.stringify(s));
  }
});

test("verdict: 1,000 random rooms at least as fast as the router are never said to lose speed", () => {
  const r = seeded(5);
  for (let i = 0; i < 1000; i++) {
    const { near } = scene(r);
    const most = (key: "download" | "upload") => Math.max(...near.map((x) => x[key]));
    const far = [0, 1].map(() => result(most("download") * (1 + r.next()), most("upload") * (1 + r.next())));
    assert.equal(wifiVerdict(near, far, attic, NO_PLAN)?.headline, SAME, JSON.stringify({ near, far }));
  }
});

// ---- Data use ------------------------------------------------------------

test("data use: upload counts even when no download got through", () => {
  // 1,600 Mbps for 10.5 s is 2.1 GB, and 12 hours hold 12 hourly tests.
  assert.equal(dataText(result(0, 1600), 60), "At your last speeds, that's up to 2.1 GB a test, or 25 GB over 12 hours.");
});

test("data use: 20,000 sizes from nothing to 2 TB are all shown to within 5%, or 5 MB", () => {
  const r = seeded(6);
  for (let i = 0; i < 20_000; i++) {
    const n = i < 10_000 ? i / 5000 : 10 ** (r.next() * 5.3 - 2);
    const text = gb(n);
    if (n < 0.01) {
      assert.equal(text, "under 10 MB", `${n} GB`);
      continue;
    }
    const m = /^(\d+(?:\.\d)?) (MB|GB)$/.exec(text);
    assert.ok(m, `${n} GB is shown as ${text}`);
    assert.ok(m[2] === "GB" || +m[1]! < 1000, `${n} GB is shown as ${text}`);
    const shown = m[2] === "GB" ? +m[1]! : +m[1]! / 1000;
    assert.ok(Math.abs(shown - n) <= Math.max(0.005, n * 0.05) + 1e-9, `${n} GB is shown as ${text}`);
  }
});
