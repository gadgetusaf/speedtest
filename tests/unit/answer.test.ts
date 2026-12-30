import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { answer, type Evidence, loadHome, type OneAnswer, saveHome } from "../../web/answer.ts";
import { diagnose } from "../../web/diagnose.ts";
import { type FromHome, toHash } from "../../web/home/back.ts";
import type { KeptCheck } from "../../web/wifi.ts";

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
