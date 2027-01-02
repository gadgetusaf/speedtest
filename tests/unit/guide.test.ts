// The "What's wrong?" guide: every choice, with and without evidence.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Fault, Found, Hour } from "../../web/finder.ts";
import { type Choice, CHOICES, guide, type Known } from "../../web/guide.ts";
import type { Entry } from "../../web/record.ts";
import { site } from "../../web/site.ts";
import { type KeptCheck, kindOf, loadKept, NEW_CHECK, saveKept, wifiVerdict } from "../../web/wifi.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 29, 12).getTime();
const ping = (median: number, spikes = 0) => ({ median, min: median, max: spikes ? 900 : median, jitter: 0, spikes, count: 20 });
const entry = (ago: number, download = 300, upload = 40, o: { idle?: number; busy?: number; spikes?: number } = {}): Entry =>
  ({ at: NOW - ago, result: { ping: ping(o.idle ?? 12, o.spikes), download, upload, downloadPing: ping(o.busy ?? o.idle ?? 14), uploadPing: ping(o.busy ?? o.idle ?? 14) } });
const days = (n: number, make: (ago: number) => Entry) => Array.from({ length: n }, (_, i) => make((i + 1) * DAY));
const known = (o: Partial<Known> = {}): Known => ({ entries: [], crowded: new Set(), plan: { download: 0, upload: 0 }, watches: [], found: null, wifi: null, now: NOW, ...o });
const check = (kind: KeptCheck["kind"], o: Partial<KeptCheck> = {}): KeptCheck => ({ at: NOW - DAY, cable: false, kind, headline: `the ${kind} headline`, ...o });
const watch = (drops: Drop[], o: Partial<Watch> = {}): Watch => ({ start: NOW - 5 * HOUR, end: NOW - HOUR, pings: 7000, usual: 12, paused: 0, drops, ...o });
const dropped = (ago: number, offline?: true): Drop => ({ kind: "dropout", start: NOW - ago, end: NOW - ago + 5000, ...(offline && { offline }) });
const hour = (i: number, steps: Hour["steps"] = [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]]): Hour =>
  ({ at: NOW - (i + 1) * HOUR, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 1, internetPing: 12, steps });
const finder = (faults: Fault[], hours = Array.from({ length: 48 }, (_, i) => hour(i)).reverse()): Found =>
  ({ id: "a", made: NOW, hours, outages: faults.map((fault, i) => ({ start: NOW - (i + 2) * HOUR, end: NOW - (i + 2) * HOUR + 60_000, fault })) });
const plan = { download: 500, upload: 40 };
afterEach(() => { site.busyPing = true; site.limits = { download: 0, upload: 0 }; });

/** Choice, what is known, what it says, and where the button leads. */
const CASES: [string, Choice, Partial<Known>, RegExp, string][] = [
  ["slow, no tests", "slow", {}, /no recent test/, "run"],
  ["slow, only old tests", "slow", { entries: [entry(40 * DAY, 5)], plan }, /no recent test/, "run"],
  ["slow, only tests with others on the server", "slow", { entries: [entry(DAY, 5)], crowded: new Set([NOW - DAY]), plan }, /no recent test/, "run"],
  ["slow, under the plan", "slow", { entries: days(3, (a) => entry(a, 100)), plan }, /isn't clear yet/, "wifi"],
  ["slow, under the plan, bad Wi-Fi", "slow", { entries: days(3, (a) => entry(a, 100)), plan, wifi: check("lost") }, /^Your Wi-Fi is likely/, "wifi"],
  ["slow, under the plan, on a cable too", "slow", { entries: days(3, (a) => entry(a, 100)), plan, wifi: check("same", { cable: true }) }, /^Likely your provider or the router/, "times"],
  ["slow, under the plan, fine Wi-Fi but no cable", "slow", { entries: days(3, (a) => entry(a, 100)), plan, wifi: check("same") }, /isn't clear yet/, "wifi"],
  ["slow, an old Wi-Fi check", "slow", { entries: days(3, (a) => entry(a, 100)), plan, wifi: check("lost", { at: NOW - 31 * DAY }) }, /isn't clear yet/, "wifi"],
  ["slow, small speeds without a plan", "slow", { entries: days(3, (a) => entry(a, 8)) }, /may be what you pay for/, "plan"],
  ["slow, small speeds as paid for", "slow", { entries: days(3, (a) => entry(a, 9, 5)), plan: { download: 10, upload: 5 } }, /^Likely the plan itself/, "plan"],
  ["slow, but fast", "slow", { entries: days(3, (a) => entry(a, 480)), plan }, /tests look fine/, "device"],
  ["room, nothing", "room", {}, /nothing here shows it yet/, "wifi"],
  ["room, lost", "room", { wifi: check("lost") }, /^Likely the Wi-Fi in that room/, "walk"],
  ["room, same", "room", { wifi: check("same") }, /found no loss/, "device"],
  ["room, unclear", "room", { wifi: check("unclear") }, /no clear answer/, "wifi"],
  ["drops, nothing", "drops", {}, /Nothing has watched/, "monitor"],
  ["drops, none seen", "drops", { watches: [watch([])] }, /No drop has been seen/, "monitor"],
  ["drops, seen by the page", "drops", { watches: [watch([dropped(2 * HOUR)])] }, /can't tell where/, "finder"],
  ["drops, this device", "drops", { watches: [watch([dropped(2 * HOUR, true), dropped(3 * HOUR, true)])] }, /^Likely this device's own/, "walk"],
  ["drops, at home", "drops", { found: finder(["home", "home", "line"]) }, /^Likely at home/, "finder"],
  ["drops, provider", "drops", { found: finder(["line", "beyond", "home"]) }, /^Likely the line or your provider/, "times"],
  ["drops, mixed", "drops", { found: finder(["line", "home"]) }, /don't all come from one place/, "finder"],
  ["drops, the finder wins over the monitor", "drops", { found: finder(["line"]), watches: [watch([dropped(2 * HOUR, true)])] }, /^Likely the line/, "times"],
  ["drops, the finder saw none in two days", "drops", { found: finder([]) }, /saw no outage/, "monitor"],
  ["drops, the finder only just began", "drops", { found: finder([], [hour(1)]), watches: [watch([dropped(2 * HOUR)])] }, /can't tell where/, "finder"],
  ["calls, nothing", "calls", {}, /no recent test/, "run"],
  ["calls, spikes", "calls", { entries: days(4, (a) => entry(a, 300, 40, { spikes: 6 })) }, /often means weak or crowded Wi-Fi/, "wifi"],
  ["calls, spikes on a cable too", "calls", { entries: days(4, (a) => entry(a, 300, 40, { spikes: 6 })), wifi: check("same", { cable: true }) }, /points away from Wi-Fi/, "finder"],
  ["calls, one test with spikes in five", "calls", { entries: [entry(HOUR, 300, 40, { spikes: 6 }), ...days(4, (a) => entry(a))] }, /show no reason/, "monitor"],
  ["calls, big transfers", "calls", { entries: days(4, (a) => entry(a, 300, 40, { busy: 200 })) }, /^Likely big transfers/, "run"],
  ["calls, far away", "calls", { entries: days(4, (a) => entry(a, 300, 40, { idle: 600 })) }, /^Likely the distance/, "run"],
  ["times, too few", "times", { entries: days(2, (a) => entry(a)) }, /aren't enough tests/, "repeat"],
  ["times, slow evenings", "times", { entries: [...days(4, (a) => entry(a)), ...days(4, (a) => entry(a - 8 * HOUR, 90))] }, /^Yes, it is slower/, "times"],
  ["times, none slow", "times", { entries: [...days(4, (a) => entry(a)), ...days(4, (a) => entry(a - 8 * HOUR))] }, /no slow time of day/, "repeat"],
  ["slow, but only in the evenings", "slow", { entries: [...days(4, (a) => entry(a)), ...days(4, (a) => entry(a - 8 * HOUR, 90))] }, /only at some times/, "times"],
  ["times, other rooms in the evening", "times", { entries: [...days(4, (a) => entry(a)), ...days(4, (a) => ({ ...entry(a - 8 * HOUR, 90), name: "Attic" }))] }, /aren't enough tests/, "repeat"],
  ["calls, too slow an upload", "calls", { entries: days(4, (a) => entry(a, 100, 0.5)) }, /^Likely the speed: your upload is too slow/, "run"],
  ["slow, small speeds without a plan, bad Wi-Fi", "slow", { entries: days(3, (a) => entry(a, 8)), wifi: check("lost") }, /^Your Wi-Fi is likely/, "walk"],
  ["app, nothing", "app", {}, /can't judge other sites/, "run"],
  ["app, fine", "app", { entries: days(3, (a) => entry(a)) }, /may be that site or app/, "device"],
  ["app, slow", "app", { entries: days(3, (a) => entry(a, 3)) }, /connection itself is slow, at 3\.0 Mbps/, "run"],
];

describe("guide", () => {
  for (const [name, choice, k, says, go] of CASES) test(name, () => {
    const a = guide(choice, known(k));
    assert.match(a.says, says);
    assert.equal(a.next.go, go);
    assert.ok(a.next.text && a.next.button);
    if (/likely/i.test(a.says)) assert.ok(a.evidence.length && /[A-Z][a-z]{2} \d/.test(a.evidence.join()), "a culprit needs evidence with a date");
  });
  test("a full line makes ping jump too, and that isn't blamed on Wi-Fi", () => {
    const k = known({ entries: days(4, (d) => entry(d, 300, 40, { busy: 200, spikes: 6 })), wifi: check("lost") });
    for (const c of ["calls", "slow", "app"] as const) assert.match(guide(c, k).says, /Likely big transfers/, c);
  });
  test("trouble with delay isn't called fine when everything feels slow, or one app does", () => {
    const far = known({ entries: days(4, (d) => entry(d, 300, 40, { idle: 600, busy: 680 })) });
    for (const c of ["calls", "slow", "app"] as const) assert.match(guide(c, far).says, /Likely the distance/, c);
    const jumpy = known({ entries: days(4, (d) => entry(d, 300, 40, { spikes: 6 })) });
    assert.deepEqual([guide("slow", jumpy).next.go, guide("app", jumpy).next.go], ["wifi", "wifi"]);
  });
  test("only a slow upload is called slow, not the download beside it", () => {
    assert.match(guide("app", known({ entries: days(3, (a) => entry(a, 300, 1)) })).says, /itself is slow, at 1\.0 Mbps up\./);
  });
  test("between 70 and 90% of a small plan, Wi-Fi may take the rest", () => {
    const k = { entries: days(3, (a) => entry(a, 8, 5)), plan: { download: 10, upload: 5 } };
    const a = guide("slow", known(k));
    assert.match(a.says, /most of what you pay for/);
    assert.match(a.evidence.join(), /80% of the download/);
    assert.equal(a.next.go, "wifi");
    assert.equal(guide("slow", known({ ...k, wifi: check("lost") })).next.go, "walk");
    assert.equal(guide("slow", known({ ...k, wifi: check("same", { cable: true }) })).says, "You get most of what you pay for, but not all.");
  });
  test("a watched site that was down is no drop, and unclear drops aren't said to be from several places", () => {
    const only = guide("drops", known({ found: finder(["site", "site"]) }));
    assert.match(only.says, /saw no outage/);
    assert.match(only.evidence.join(), /no outages.*Not counted: 2 times/);
    assert.match(guide("drops", known({ found: finder(["site", "home"]) })).says, /^Likely at home/);
    assert.match(guide("drops", known({ found: finder(["unclear", "dns"]) })).says, /isn't clear where/);
  });
  test("one bad hour in days of watching names nobody", () => {
    const hours = Array.from({ length: 48 }, (_, i) => hour(i, i === 5 ? [[1800, 0, 200], [1800, 0, 220], [1800, 0, 220]] : undefined)).reverse();
    assert.match(guide("calls", known({ found: finder([], hours), entries: days(4, (d) => entry(d, 300, 40, { busy: 200 })) })).says, /^Likely big transfers/);
  });
  test("a server that is too slow itself doesn't make a line look fine", () => {
    site.limits = { download: 10, upload: 0 };
    assert.match(guide("slow", known({ entries: days(3, (a) => entry(a, 9.8)) })).says, /can't deliver enough/);
  });
  test("every choice has an answer when nothing is known, and names no culprit", () => {
    for (const c of Object.keys(CHOICES) as Choice[]) {
      const a = guide(c, known());
      assert.doesNotMatch(a.says, /likely/i, c);
      assert.deepEqual(a.evidence, [], c);
    }
  });
  test("lag that the finder placed comes before a guess from tests", () => {
    const bad = (i: number): Hour => hour(i, i % 4 === 0 ? [[1800, 0, 200], [1800, 0, 220], [1800, 0, 220]] : undefined);
    const a = guide("calls", known({ found: finder([], Array.from({ length: 48 }, (_, i) => bad(i)).reverse()), entries: days(4, (d) => entry(d, 300, 40, { idle: 600 })) }));
    assert.match(a.says, /^Likely at home/);
    assert.match(a.evidence[0]!, /slow pings in 12 of 48 hours/);
  });
  test("the server's own limit isn't blamed on anyone", () => {
    site.limits = { download: 100, upload: 0 };
    assert.match(guide("slow", known({ entries: days(3, (a) => entry(a, 98)), plan })).says, /tests look fine/);
    assert.match(guide("slow", known({ entries: days(3, (a) => entry(a, 98)), plan })).evidence[0]!, /at least 98/);
  });
  test("where busy ping is hidden, it never speaks of it as measured", () => {
    site.busyPing = false;
    const a = guide("calls", known({ entries: days(4, (d) => entry(d, 300, 40, { busy: 400 })) }));
    assert.match(a.says, /can't measure ping while your connection is busy/);
    assert.match(a.next.text, /finder lag/);
    const old = entry(DAY);
    old.result.uploadPing = ping(400, 18);
    assert.match(guide("calls", known({ entries: [old] })).says, /can't measure ping while/, "nor of jumps in it");
  });
  test("a check's kind is read from its verdict", () => {
    const r = (download: number) => ({ ...entry(0, download).result });
    const kind = (near: number[], far: number[]) => kindOf(wifiVerdict(near.map(r), far.map(r), { ...NEW_CHECK, room: "Your Wi-Fi loses speed" }, { download: 0, upload: 0 })!);
    assert.deepEqual([kind([300, 300], [100, 100]), kind([300, 300], [300, 300]), kind([300, 300], [100, 310])], ["lost", "same", "unclear"]);
  });
  test("the last Wi-Fi check is kept, and damaged ones are as good as none", () => {
    let text = "";
    const store = { getItem: () => text, setItem: (_: string, v: string) => void (text = v) };
    saveKept(store, check("lost"));
    assert.deepEqual(loadKept(store), check("lost"));
    for (text of ["", "{", "null", "3", "{}", '{"at":1,"kind":"x","headline":"a"}', '{"at":"1","kind":"lost","headline":"a"}', '{"at":1,"kind":"lost"}']) assert.equal(loadKept(store), null, text);
  });
});

test("tests on mobile data say nothing about the home", () => {
  const away = days(3, (a) => entry(a, 20, 5));
  const mobile = new Set(away.map((e) => e.at));
  const ask = (c: Choice, o: Partial<Known> = {}) => guide(c, known({ entries: away, mobile, plan, ...o }));
  assert.match(guide("slow", known({ entries: away, plan })).says, /much less than you pay for/);
  for (const c of ["slow", "calls", "app"] as const) assert.match(ask(c).says, /ran on mobile data/, c);
  const home = days(3, (a) => entry(a - HOUR, 480));
  assert.match(ask("slow", { entries: [...away, ...home] }).says, /tests look fine/);
});
test("unsteady tests on a cable aren't blamed on the Wi-Fi", () => {
  const jumpy = days(3, (a) => ({ ...entry(a, 300, 40, { spikes: 6 }), name: "On a cable" }));
  const a = guide("calls", known({ entries: jumpy }));
  assert.match(a.says, /isn't this device's Wi-Fi/);
  assert.equal(a.next.go, "finder");
  assert.match(guide("calls", known({ entries: [...jumpy, entry(HOUR, 300, 40, { spikes: 6 })] })).says, /crowded Wi-Fi/);
});
