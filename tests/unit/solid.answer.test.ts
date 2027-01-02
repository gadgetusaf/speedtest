// The answer, the guide, the ratings and "What to try" say the same of the same tests.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { LoadError } from "../../engine/index.ts";
import type { Latency, Result } from "../../engine/index.ts";
import { answer, type Evidence, failText } from "../../web/answer.ts";
import { optionText } from "../../web/compare.ts";
import { diagnose } from "../../web/diagnose.ts";
import { apart } from "../../web/format.ts";
import { type Choice, guide } from "../../web/guide.ts";
import type { FromHome } from "../../web/home/back.ts";
import { site } from "../../web/site.ts";
import type { KeptCheck } from "../../web/wifi.ts";

afterEach(() => { site.limits = { download: 0, upload: 0 }; });

const NOW = new Date(2026, 11, 31, 12).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const lat = (median: number, spikes = 0): Latency => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count: 40 });
const line = (o: Partial<Result> = {}): Result => ({ ping: lat(12), download: 300, upload: 40, downloadPing: lat(15), uploadPing: lat(16), ...o });
const NONE: Evidence = { entries: [], crowded: new Set(), plan: { download: 0, upload: 0 }, watches: [], found: null, wifi: null, home: null };
const say = (r: Result, k: Partial<Evidence> = {}, name?: string) => answer({ at: NOW, result: r, ...(name && { name }) }, { ...NONE, ...k }, NOW);
/** The guide, after three such tests. */
const ask = (choice: Choice, r: Result, k: Partial<Evidence> = {}, name?: string, marks?: "hidden" | "shared") => {
  const entries = [1, 2, 3].map((d) => ({ at: NOW - d * DAY, result: r, ...(name && { name }) }));
  const ats = new Set(entries.map((e) => e.at));
  return guide(choice, { ...NONE, ...k, entries, now: NOW, ...(marks && { unsure: { hidden: new Set(), shared: new Set(), [marks]: ats } }) });
};
const all = (a: { says: string; reasons?: string[]; evidence?: string[]; next: { text: string } | null }) => [a.says, ...(a.reasons ?? a.evidence ?? []), a.next?.text].join(" ");
const same = (download: number, upload: number, o: Partial<KeptCheck> = {}): KeptCheck => ({ at: NOW - HOUR, cable: true, kind: "same", headline: "“Living room” is about as fast as the cable.", near: { download, upload }, ...o });
const lost = (download: number, upload: number, o: Partial<KeptCheck> = {}): KeptCheck => same(download, upload, { kind: "lost", headline: "Your Wi-Fi loses speed on the way to “Den”.", ...o });
const home = (o: Partial<FromHome> = {}): FromHome => ({ at: NOW - HOUR, phone: { download: 30, upload: 40 }, line: { download: 60, upload: 40 }, how: "cable", port: 0, crowded: false, busy: false, vpn: false, slow: false, ...o });

test("a check that showed full speed is no proof against the provider for a much slower test", () => {
  const plan = { download: 100, upload: 20 };
  const r = line({ download: 25, upload: 19 });
  const entries = [{ at: NOW - HOUR / 2, result: r }, ...[1, 2, 3].map((d) => ({ at: NOW - d * DAY, result: line({ download: 95, upload: 19 }) }))];
  for (const a of [say(r, { plan, wifi: same(95, 19) }, "Bedroom"), say(r, { plan, wifi: same(95, 19), entries })]) {
    assert.match(a.says, /It isn't clear yet why/);
    assert.equal(a.next?.go, "wifi");
  }
  const g = ask("slow", r, { plan, wifi: same(95, 19) });
  assert.match(g.says, /It isn't clear yet/);
  assert.equal(g.next.go, "wifi");
  // It still is where this test fits the check, where the cable itself got too little, and for older checks.
  for (const [download, near] of [[60, same(65, 19)], [25, same(40, 19)], [25, { ...same(1, 1), near: undefined }]] as const) {
    const now = line({ download, upload: 19 });
    assert.match(say(now, { plan, wifi: near }).says, /provider or the router, not your Wi-Fi/, `${download}`);
    assert.match(ask("slow", now, { plan, wifi: near }).says, /^Likely your provider or the router/, `${download}`);
  }
});

test("Wi-Fi isn't cleared by a small upload that arrives while the download is lost on the way", () => {
  const a = say(line({ download: 40, upload: 0.95 }), { plan: { download: 100, upload: 1 }, wifi: lost(95, 0.96) });
  assert.equal(a.says, "Your Wi-Fi is likely what slows you down.");
  assert.equal(a.next?.go, "walk");
});

test("without a connection nobody is told to reload the page, which would lose it", () => {
  assert.equal(failText(new LoadError("x"), false), "You're offline, so the test couldn't start. Try again once you're connected.");
  assert.match(failText(new LoadError("x"), true), /reload the page/);
});

test("a home test that shows too little reaching the home doesn't blame only the Wi-Fi", () => {
  const plan = { download: 300, upload: 40 };
  const r = line({ download: 30 });
  const a = say(r, { plan, home: home() });
  assert.match(all(a), /^Too little reaches your home, and your Wi-Fi loses more of it\..*Only 20% of the download you pay for reached your home then\./);
  assert.equal(a.next?.go, "times");
  for (const o of [{ how: "unknown" }, { crowded: true }, { busy: true }, { vpn: true }, { port: 70 }, { line: { download: 290, upload: 40 } }] as Partial<FromHome>[])
    assert.match(say(r, { plan, home: home(o) }).says, /^Your Wi-Fi is likely/, JSON.stringify(o));
  assert.match(say(r, { plan, home: home(), link: "cable" }).says, /isn't this device's Wi-Fi/);
  site.limits = { download: 62, upload: 0 };
  assert.match(say(r, { plan, home: home() }).says, /^Your Wi-Fi is likely/, "this site's server held the line's test back");
  site.limits = { download: 0, upload: 0 };
  const jumpy = say(line({ download: 30, ping: lat(12, 8) }), { plan, home: home() });
  assert.match(jumpy.says, /unsteady, and it's likely the Wi-Fi/, "spikes aren't about speed");
});

test("a check without a cable that was slow at the router too leads to a cable, not to the same check", () => {
  const plan = { download: 300, upload: 40 };
  const r = line({ download: 60 });
  const wifi = same(60, 40, { cable: false, headline: "“Bedroom” is about as fast as beside the router." });
  for (const a of [say(r, { plan, wifi }, "Bedroom"), ask("slow", r, { plan, wifi }, "Bedroom")]) {
    assert.match(all(a), /^It's slow beside your router too.*by the router, that check got only 20% of the download.*with a cable/);
  }
  assert.match(say(r, { plan, wifi, link: "cable" }).says, /isn't this device's Wi-Fi/);
  assert.doesNotMatch(say(r, { plan, wifi }, "By the router").says, /in this room/);
  assert.match(say(r, { plan, wifi: { ...wifi, near: { download: 290, upload: 40 } } }).says, /isn't clear yet why/);
});

test("70 to 89% of a plan is most of it, also after a check with a cable", () => {
  for (const [got, plan] of [[10.5, 14], [4, 5.5]] as const) {
    const r = line({ download: got, upload: 5 });
    const k = { plan: { download: plan, upload: 5 }, wifi: same(got, 5) };
    const [a, g] = [say(r, k), ask("slow", r, k)];
    for (const x of [a, g]) {
      assert.equal(x.says, "You get most of what you pay for, but not all.");
      assert.match(all(x), /A little less than the plan is common\..*as fast as the cable/);
      assert.doesNotMatch(all(x), /Wi-Fi often|faster plan/);
    }
    assert.deepEqual([a.kind, a.next, g.next.go], ["unclear", null, "plan"]);
  }
  const own = home({ phone: { download: 200, upload: 200 }, line: { download: 10.5, upload: 5 } });
  assert.match(say(line({ download: 10.5, upload: 5 }), { plan: { download: 14, upload: 5 }, home: own }).says, /^You get most/);
  assert.match(ask("slow", line({ download: 13.5, upload: 5 }), { plan: { download: 14, upload: 5 }, wifi: same(13.5, 5) }).says, /^Likely the plan itself/);
});

test("no speed is suggested for the router where this site's server was the limit", () => {
  const start = () => /start at about (.*), then test again\.$/.exec(diagnose(line({ download: 950, upload: 40, uploadPing: lat(120) })).advice[0]!.detail)![1];
  assert.equal(start(), "855 Mbps down and 36.0 up");
  site.limits = { download: 1000, upload: 0 };
  assert.equal(start(), "36.0 Mbps up and 90% of your plan's download");
  site.limits = { download: 0, upload: 42 };
  assert.equal(start(), "855 Mbps down and 90% of your plan's upload");
  site.limits = { download: 1000, upload: 42 };
  assert.equal(start(), "90% of your plan's speeds");
});

test("calls are only said to stutter where their rating isn't good", () => {
  let good = 0;
  for (const busy of [73, 90, 149, 150, 200, 400]) for (const o of [{}, { download: 3 }, { download: 12, upload: 1 }]) for (const link of [null, "mobile"] as const) {
    const r = line({ ...o, uploadPing: lat(busy) });
    const d = diagnose(r, undefined, link);
    const [calls, games] = [d.ratings[1]!, d.ratings[2]!];
    const texts = [say(r, { link }), { says: d.headline, reasons: [], next: null }].map(all);
    for (const t of texts) {
      assert.match(t, /stutter/);
      assert.equal(/calls and games( may)? stutter/.test(t), busy >= 150, `${busy}: ${t}`);
      if (calls.level === "Good") { good++; assert.doesNotMatch(t, /calls and games( may)? stutter/); }
    }
    assert.notEqual(games.level, "Good");
  }
  assert.ok(good > 0);
});

test("tests on a cable aren't put down to the Wi-Fi in the guide either", () => {
  const CABLE = "On a cable";
  const plan = { download: 500, upload: 40 };
  const r = line({ download: 100 });
  for (const wifi of [null, lost(480, 40), lost(100, 40, { cable: false }), same(480, 40)]) {
    const [a, g] = [say(r, { plan, wifi }, CABLE), ask("slow", r, { plan, wifi }, CABLE)];
    assert.equal(g.says, a.says);
    assert.match(g.says, /it isn't this device's Wi-Fi/);
    assert.deepEqual([g.next.go, a.next?.go], ["finder", "finder"]);
  }
  assert.equal(ask("slow", r, { plan, wifi: same(100, 40) }, CABLE).next.go, "times", "a check that fits knows more");
  assert.equal(ask("slow", r, { plan }, CABLE, "hidden").next.go, "run", "tests that may be off come first");
  assert.doesNotMatch(ask("slow", r, { plan, wifi: lost(480, 40) }, "By the router").says, /likely/, "nor does a room's loss explain tests at the router");
  const most = ask("slow", line({ download: 8, upload: 5 }), { plan: { download: 10, upload: 5 } }, CABLE);
  assert.equal(most.says, "You get most of what you pay for, but not all.");
  assert.doesNotMatch(all(most), /Wi-Fi/);
});

test("tests that may all be off blame neither the line nor the Wi-Fi in the guide", () => {
  const [full, jumpy, far] = [line({ uploadPing: lat(120) }), line({ ping: lat(12, 8) }), line({ ping: lat(200), downloadPing: lat(205), uploadPing: lat(205) })];
  for (const c of ["calls", "slow", "app"] as const) {
    assert.match(ask(c, full).says, /Likely big transfers/);
    assert.match(ask(c, jumpy).says, /weak or crowded Wi-Fi/);
    for (const r of [full, jumpy]) for (const [marks, go] of [["hidden", "run"], ["shared", "finder"]] as const) {
      const g = ask(c, r, {}, undefined, marks);
      assert.match(g.says, /it isn't clear yet\.$/, `${c}, ${marks}`);
      assert.doesNotMatch(all(g), /[Ll]ikely|Smart Queue|crowded Wi-Fi/);
      assert.equal(g.next.go, go);
    }
    assert.match(ask(c, far, {}, undefined, "shared").says, /Likely the distance/, "that shows without any load");
  }
  // One test that counts is enough to go by.
  const entries = [1, 2].map((d) => ({ at: NOW - d * DAY, result: full }));
  assert.match(guide("calls", { ...NONE, entries, now: NOW, unsure: { hidden: new Set([entries[0]!.at]), shared: new Set() } }).says, /^Likely big transfers/);
});

test("after a test over one connection, the answer sends nobody to the router's settings", () => {
  const shared = { shared: true };
  assert.equal(say(line({ uploadPing: lat(120) }), shared).next, null);
  assert.equal(say(line({ download: 3, uploadPing: lat(120) }), { ...shared, plan: { download: 3, upload: 40 } }).next, null);
  assert.match(say(line({ ping: lat(200), downloadPing: lat(205), uploadPing: lat(205) }), shared).next!.text, /VPN/);
});

test("a name or date written from right to left doesn't turn the numbers after it around", (t) => {
  const e = { at: NOW, result: line({ download: 480, upload: 20 }) };
  assert.match(optionText({ ...e, name: "סלון" }), /, \u2068סלון\u2069: 480 \/ 20\.0 Mbps$/);
  assert.doesNotMatch(optionText({ ...e, name: "Küche 🏠" }), /[\u2068\u2069]/);
  const real = Date.prototype.toLocaleString;
  for (const locale of ["he", "ar", "ar-EG", "fa"]) {
    t.mock.method(Date.prototype, "toLocaleString", function (this: Date, _: undefined, o: Intl.DateTimeFormatOptions) { return real.call(this, locale, o); });
    assert.match(optionText(e), /^\u2068[^\u2068\u2069]+\u2069: 480 \/ 20\.0 Mbps$/, locale);
    t.mock.restoreAll();
  }
  for (const s of ["مطبخ", "ﷺ", "𞤀", "a ש"]) assert.equal(apart(s), `\u2068${s}\u2069`);
});
