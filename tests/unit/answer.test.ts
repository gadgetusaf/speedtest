import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { answer, type Evidence, loadHome, type OneAnswer, saveHome } from "../../web/answer.ts";
import { diagnose } from "../../web/diagnose.ts";
import { type FromHome, toHash } from "../../web/home/back.ts";
import { site } from "../../web/site.ts";
import { type KeptCheck, loadKept, saveKept, stillCounts } from "../../web/wifi.ts";

afterEach(() => { site.busyPing = true; site.limits = { download: 0, upload: 0 }; });

const NOW = Date.UTC(2026, 11, 30, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lat = (median: number, spikes = 0): Latency => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count: 40 });
const line = (o: Partial<Result> = {}): Result => ({ ping: lat(12), download: 300, upload: 40, downloadPing: lat(15), uploadPing: lat(16), ...o });
const NONE: Evidence = { entries: [], crowded: new Set(), plan: { download: 0, upload: 0 }, watches: [], found: null, wifi: null, home: null };
const PLAN = { download: 300, upload: 40 };
const say = (r: Result, k: Partial<Evidence> = {}) => answer({ at: NOW, result: r }, { ...NONE, ...k }, NOW);
const wifi = (o: Partial<KeptCheck> = {}): KeptCheck => ({ at: NOW - HOUR, cable: false, kind: "lost", headline: "Your Wi-Fi loses speed on the way to “Den”.", ...o });
const home = (o: Partial<FromHome> = {}): FromHome => ({ at: NOW - HOUR, phone: { download: 50, upload: 40 }, line: { download: 300, upload: 40 }, how: "cable", port: 0, crowded: false, busy: false, vpn: false, slow: false, ...o });
const slow = line({ download: 60 });
const tests = (n: number, download: number) => Array.from({ length: n }, (_, i) => ({ at: NOW - (i + 1) * HOUR, result: line({ download }) }));
/** Names someone or something as the cause. */
const blames = (a: OneAnswer) => /likely (what|the Wi-Fi|your (internet line|provider))/.test(a.says);

test("a good test has nothing to fix, and no step", () => {
  assert.deepEqual(say(line()), { kind: "fine", says: "Your internet is fine. There's nothing to fix.", reasons: [diagnose(line()).headline], next: null });
});
test("what wasn't measured isn't called fine", () => {
  const a = say(line({ downloadPing: null, uploadPing: null }));
  assert.equal(a.says, "This test found no problem.");
  assert.match(a.reasons[1]!, /couldn't check how ping holds up/);
});
test("one slow test alone blames nobody", () => {
  for (const plan of [NONE.plan, PLAN]) for (const r of [slow, line({ download: 2 }), line({ upload: 0.5 })]) {
    const a = say(r, { plan });
    assert.ok(!blames(a), a.says);
  }
  assert.deepEqual([say(slow, { plan: PLAN }).says, say(slow, { plan: PLAN }).next?.go], ["You get much less than you pay for. It isn't clear yet why.", "wifi"]);
  assert.equal(say(line({ download: 2 })).next?.go, "plan");
});
test("the best evidence decides: a test inside the home before the Wi-Fi check", () => {
  assert.match(say(slow, { plan: PLAN, wifi: wifi() }).says, /^Your Wi-Fi is likely/);
  assert.match(say(slow, { plan: PLAN, wifi: wifi({ kind: "same", cable: true }) }).says, /provider or the router, not your Wi-Fi/);
  const line60 = home({ phone: { download: 400, upload: 200 }, line: { download: 60, upload: 40 } });
  assert.match(say(slow, { plan: PLAN, wifi: wifi(), home: line60 }).says, /your internet line, not your Wi-Fi/);
  assert.match(say(slow, { plan: PLAN, wifi: wifi({ kind: "same", cable: true }), home: home() }).says, /^Your Wi-Fi is likely/);
});
test("evidence that can't tell, or is old, blames nobody", () => {
  for (const k of [
    { wifi: wifi({ kind: "unclear" }) }, { wifi: wifi({ kind: "same" }) }, { wifi: wifi({ at: NOW - 31 * DAY }) }, { wifi: wifi({ at: NOW + 3 * DAY }) },
    { home: home({ at: NOW - 31 * DAY }) }, { home: home({ slow: true }) },
    { home: home({ how: "wifi", phone: { download: 60, upload: 40 }, line: { download: 60, upload: 40 } }) },
    { home: home({ how: "unknown", phone: { download: 400, upload: 200 }, line: { download: 60, upload: 40 } }) },
    { home: home({ vpn: true, phone: { download: 400, upload: 200 }, line: { download: 60, upload: 40 } }) },
  ] as Partial<Evidence>[]) assert.equal(blames(say(slow, { plan: PLAN, ...k })), false, JSON.stringify(k));
});
test("a single slow test among good ones is repeated before anything else is said", () => {
  const a = say(slow, { plan: PLAN, wifi: wifi(), entries: tests(3, 290) });
  assert.equal(a.says, "This test was slower than usual here.");
  assert.equal(a.next?.go, "run");
  assert.notEqual(say(slow, { plan: PLAN, entries: tests(2, 290) }).says, a.says, "two tests don't tell what is usual");
  assert.notEqual(say(slow, { plan: PLAN, entries: tests(3, 62) }).says, a.says, "it is always like this");
  const crowded = tests(3, 290);
  assert.notEqual(say(slow, { plan: PLAN, entries: crowded, crowded: new Set(crowded.map((e) => e.at)) }).says, a.says);
});
test("a busy server is no fault of the line", () => {
  const a = say(slow, { plan: PLAN, wifi: wifi(), crowded: new Set([NOW]) });
  assert.match(a.says, /server was busy/);
  assert.equal(a.kind, "unclear");
});
test("delay when busy, distance and jumps each have their own step", () => {
  assert.match(say(line({ uploadPing: lat(200) })).next!.text, /Smart Queue/);
  assert.match(say(line({ ping: lat(180), downloadPing: lat(185), uploadPing: lat(185) })).next!.text, /VPN/);
  assert.equal(say(line({ ping: lat(12, 8) })).next!.go, "wifi");
  assert.equal(say(line({ ping: lat(12, 8) }), { wifi: wifi() }).next!.go, "walk");
  assert.equal(say(line({ ping: lat(12, 8) }), { wifi: wifi({ kind: "same", cable: true }) }).next!.go, "finder");
});
test("a plan that is delivered isn't blamed on anything else", () => {
  const small = { download: 10, upload: 5 };
  const a = say(line({ download: 9.8, upload: 5 }), { plan: small });
  assert.deepEqual([a.kind, a.next], ["fine", null]);
  assert.equal(say(line({ download: 3, upload: 2 }), { plan: { download: 3, upload: 2 } }).says, "Your plan itself is what limits you.");
});
test("slow twice in a row isn't put down to chance again", () => {
  const entries = [{ at: NOW - HOUR / 2, result: slow }, ...tests(8, 290)];
  assert.match(say(slow, { plan: PLAN, entries, wifi: wifi() }).says, /^Your Wi-Fi is likely/);
  const crawl = line({ download: 3 });
  const a = say(crawl, { entries: [{ at: NOW - HOUR / 2, result: crawl }, ...tests(8, 290)] });
  assert.match(a.says, /slow now, but not in most of your other tests/, "the plan can't be the reason");
  assert.equal(a.next?.go, "wifi");
});
test("a named test is compared with tests of that name", () => {
  const near = tests(6, 290).map((e) => ({ ...e, name: "Desk" }));
  const cellar = tests(3, 62).map((e, i) => ({ ...e, at: NOW - (i + 10) * HOUR, name: "Cellar" }));
  const at = (name: string) => answer({ at: NOW, result: slow, name }, { ...NONE, plan: PLAN, entries: [...near, ...cellar] }, NOW).says;
  assert.match(at("Desk"), /slower than usual here/);
  assert.match(at("Cellar"), /much less than you pay for/);
});
test("between 70 and 90% of a small plan, a faster one isn't the only way", () => {
  const plan = { download: 14, upload: 5 };
  const r = line({ download: 10.5, upload: 5 });
  assert.deepEqual([say(r, { plan }).says, say(r, { plan }).next?.go], ["You get most of what you pay for, but not all.", "wifi"]);
  assert.match(diagnose(r, plan).advice[0]!.detail, /Wi-Fi often takes that much/, "as the details say");
  assert.equal(say(r, { plan, wifi: wifi() }).next?.go, "walk");
  const cable = say(r, { plan, wifi: wifi({ kind: "same", cable: true }) });
  assert.deepEqual([cable.says, cable.next], ["You get most of what you pay for, but not all.", null]);
  assert.equal(say(line({ download: 4 }), { plan: { download: 5, upload: 40 } }).next?.go, "wifi");
});
test("a small plan that fills up still gets the step that helps", () => {
  const a = say(line({ download: 12, upload: 1, uploadPing: lat(500) }), { plan: { download: 12, upload: 1 } });
  assert.equal(a.says, "Your plan itself is what limits you.");
  assert.match(a.next!.text, /Smart Queue/);
});
test("a busy server or a page in the background may cause any trouble, but not a good result", () => {
  const troubles = [line({ uploadPing: lat(200) }), line({ ping: lat(12, 8) }), line({ download: 8 }), slow];
  for (const r of troubles) {
    assert.match(say(r, { plan: PLAN, crowded: new Set([NOW]) }).says, /server was busy/);
    assert.match(say(r, { plan: PLAN, hidden: true }).says, /in the background/);
  }
  assert.equal(say(line(), { crowded: new Set([NOW]), hidden: true }).kind, "fine");
});
test("a satellite's distance isn't blamed on big transfers", () => {
  const r = line({ ping: lat(600), downloadPing: lat(680), uploadPing: lat(670) });
  assert.match(say(r).says, /long way/);
  assert.match(diagnose(r).headline, /600 ms even when idle/);
  assert.deepEqual(diagnose(r).advice.map((a) => a.title), ["Turn off any VPN and test again"]);
  assert.match(say(line({ ping: lat(600), uploadPing: lat(900) })).says, /Big transfers/);
});
test("where busy ping is hidden, its jumps don't count here either", () => {
  site.busyPing = false;
  const r = line({ uploadPing: lat(400, 30) });
  assert.equal(say(r).says, "This test found no problem.");
  assert.deepEqual(diagnose(r).advice, []);
});
test("a result held back by this site's server isn't called fine as a whole", () => {
  site.limits = { download: 10, upload: 0 };
  const a = say(line({ download: 9.8 }));
  assert.deepEqual([a.kind, a.next], ["unclear", null]);
  assert.match(a.reasons[0]!, /all this site's server can deliver/);
  site.limits = { download: 300, upload: 0 };
  assert.equal(say(line(), { plan: { download: 1000, upload: 40 } }).says, "This test found no problem, but it can't show your full speed.");
  assert.equal(say(line()).says, "Your internet is fine. There's nothing to fix.");
});
test("every combination: agrees with the details below it, and is complete", () => {
  let n = 0;
  for (const download of [1, 8, 60, 300]) for (const upload of [0.5, 2, 40]) for (const ping of [lat(12), lat(12, 8), lat(200)])
    for (const busy of [null, lat(ping.median + 3), lat(ping.median + 250)]) for (const plan of [NONE.plan, PLAN, { download: 60, upload: 0 }])
      for (const w of [null, wifi(), wifi({ kind: "same", cable: true }), wifi({ kind: "unclear" })]) for (const h of [null, home(), home({ phone: { download: 900, upload: 900 }, line: { download, upload } })]) {
        n++;
        const r = line({ download, upload, ping, downloadPing: busy, uploadPing: busy });
        const a = say(r, { plan, wifi: w, home: h });
        const d = diagnose(r, plan);
        const about = JSON.stringify({ r, plan, w, h, a });
        assert.ok(a.says.endsWith("."), about);
        for (const t of [a.says, ...a.reasons, a.next?.text ?? "."]) assert.doesNotMatch(t, /undefined|NaN|Infinity|null|\s\s/, about);
        if (blames(a)) assert.ok(w || h, `blame without evidence: ${about}`);
        if (a.kind === "fine") assert.ok(d.ratings.every((x) => x.level !== "Poor") && !(d.busy && d.busy.added >= 60), `fine, but the details disagree: ${about}`);
        if (a.kind !== "fine") assert.ok(a.next || /plan itself/.test(a.says), `no step: ${about}`);
        if (/not your Wi-Fi|not because of Wi-Fi/.test(a.says)) assert.ok(h?.phone.download === 900 || w?.kind === "same", about);
      }
  assert.ok(n > 3000);
});
test("the kept home test is read as strictly as the link", () => {
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) };
  assert.equal(loadHome(store), null);
  const h = home({ at: Date.UTC(2026, 11, 1) });
  saveHome(store, toHash(h));
  assert.deepEqual(loadHome(store), h);
  for (const bad of ["x", "#inside=1_zz", "null", `${toHash(h)}x`]) {
    saveHome(store, bad);
    assert.equal(loadHome(store), null, bad);
  }
});
test("the plan isn't the limit while the other direction gets far less than it", () => {
  const a = say(line({ download: 40, upload: 0.95 }), { plan: { download: 100, upload: 1 } });
  assert.equal(a.says, "You get much less than you pay for. It isn't clear yet why.");
  assert.match(a.reasons[0]!, /40% of the download/);
});
test("all of a small plan arrives, so Wi-Fi isn't to blame", () => {
  assert.equal(say(line({ download: 3.95, upload: 0.98 }), { plan: { download: 4, upload: 1 }, wifi: wifi() }).says, "Your plan itself is what limits you.");
});

test("earlier tests on mobile data don't tell what is usual at home", () => {
  const entries = tests(4, 300);
  assert.match(say(slow, { plan: PLAN, entries }).says, /slower than usual here/);
  assert.match(say(slow, { plan: PLAN, entries, mobile: new Set(entries.map((e) => e.at)) }).says, /much less than you pay for/);
});

test("a kept Wi-Fi check counts no more once one of its tests was on mobile data", () => {
  let text = "";
  saveKept({ setItem: (_, v) => void (text = v) }, wifi({ tests: [1, 2, 3, 4] }));
  const k = loadKept({ getItem: () => text })!;
  assert.deepEqual(k.tests, [1, 2, 3, 4]);
  assert.equal(stillCounts(k, new Set([9])), k);
  assert.equal(stillCounts(k, new Set([3])), null);
  assert.ok(stillCounts(wifi(), new Set([3])), "an older one doesn't say");
});
