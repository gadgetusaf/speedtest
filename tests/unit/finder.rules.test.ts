import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, toBackup, type Saved } from "../../web/backup.ts";
import {
  detailText, type Fault, faultText, type Found, foundText, type Hour, type Kind, loadFound, merge, type Outage, type Place, placeSide, places, placeText,
  providerOutages, providerTroubles, readFinderFile, type Side, since, type Steps, troubles, troubleText,
} from "../../web/finder.ts";
import { NO_PLAN } from "../../web/plan.ts";

const H = 3_600_000;
const T = 500_000 * H;
const hour = (n: number, more: Partial<Hour> = {}): Hour => ({ at: T + n * H, watched: H, rounds: 1000, lost: 0, router: 1000, provider: 1000, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const out = (start: number, ms: number, fault: Fault = "line", more: Partial<Outage> = {}): Outage => ({ start: T + start, end: T + start + ms, fault, ...more });
const found = (more: Partial<Found> = {}): Found => ({ id: "ABC", made: T + 100 * H, outages: [], hours: [hour(0)], ...more });
const read = (more: object = {}) => readFinderFile(JSON.stringify({ app: "speedtest-finder", version: 1, ...found(), ...more }));

/** Lost pings to the router, the provider and the internet, of `sent` each. */
const lost = (router: number, provider: number, all: number, sent = 1000): Steps => [[sent, router, 0], [sent, provider, 0], [sent, all, 0]];
const slow = (router: number, provider: number, all: number, sent = 1000): Steps => [[sent, 0, router], [sent, 0, provider], [sent, 0, all]];
const CALM = lost(0, 0, 0);
const HOME = lost(40, 40, 40);
const LINE = lost(0, 40, 40);
const BEYOND = lost(0, 0, 40);

// ---- Names

test("each kind of outage has its own words", () => {
  const words: [Outage, string][] = [
    [out(0, 1, "home"), "At home: this computer's Wi-Fi or cable, or the router"],
    [out(0, 1, "home", { offline: true }), "At home: the computer had no network"],
    [out(0, 1, "line"), "Modem, line or provider"],
    [out(0, 1, "line", { vpn: true }), "Modem, line or provider"],
    [out(0, 1, "outside"), "After your router"],
    [out(0, 1, "outside", { vpn: true }), "After your router, perhaps the VPN"],
    [out(0, 1, "beyond"), "Provider's network or beyond"],
    [out(0, 1, "unclear"), "Unclear: your router doesn't answer pings"],
    [out(0, 1, "dns"), "Name lookups (DNS)"],
    [out(0, 1, "site"), "The site you're watching"],
  ];
  for (const [o, text] of words) assert.equal(faultText(o), text, JSON.stringify(o));
});

test("each place has its words, and a VPN only takes 'after the router' off the provider", () => {
  const all: [Place, string, Side, Side][] = [
    ["home", "at home", "home", "home"],
    ["line", "on the line to the provider", "provider", "provider"],
    ["beyond", "in the provider's network or beyond", "provider", "provider"],
    ["after", "after the router", "provider", "other"],
    ["inside", "at home or on the line", "other", "other"],
    ["unclear", "unclear where", "other", "other"],
  ];
  for (const [p, text, side, vpn] of all) assert.deepEqual([placeText(p), placeSide(p, false), placeSide(p, true)], [text, side, vpn], p);
});

// ---- Reading a file

test("a finder's id may have 64 letters, digits, - and _, and no more", () => {
  const id = "aZ9-_".padEnd(64, "x");
  assert.equal(read({ id })?.id, id);
  for (const bad of ["", id + "x", "a b", "a\n", "é"]) assert.equal(read({ id: bad }), null, JSON.stringify(bad));
});

const edges: [string, Partial<Hour>, Partial<Hour>[]][] = [
  ["two hours watched", { watched: 2 * H }, [{ watched: 2 * H + 1 }]],
  ["100,000 rounds", { rounds: 100_000 }, [{ rounds: 100_001 }]],
  ["one round", { rounds: 1, router: 1, provider: 1 }, [{ rounds: 0.5, router: 0, provider: 0 }]],
  ["a count as high as its rounds", { lost: 1000, router: 1000, provider: 1000, vpn: 1000 }, [{ lost: 1001 }, { router: 1001 }, { provider: 1001 }, { vpn: 1001 }]],
  ["pings of 100 s", { routerPing: 100_000, internetPing: 100_000 }, [{ routerPing: 100_001 }, { internetPing: 100_001 }]],
];
for (const [name, good, bad] of edges)
  test(`an hour can have ${name}, but nothing past that`, () => {
    for (const b of bad) {
      assert.deepEqual(read({ hours: [hour(0, good), hour(1, b)] })?.hours, [hour(0, good)], JSON.stringify(b));
      assert.equal(read({ outages: [out(0, 1000)], hours: [hour(1, b)] }), null, `only ${JSON.stringify(b)}`); // no hour is left
    }
  });

test("a senseless provider ping is left out, and its hour stays", () => {
  for (const bad of [-1, 100_001, "8", null]) assert.deepEqual(read({ hours: [{ ...hour(0), providerPing: bad }] })?.hours, [hour(0)], String(bad));
  assert.deepEqual(read({ hours: [hour(0, { providerPing: 100_000 })] })?.hours, [hour(0, { providerPing: 100_000 })]);
});

test("lost and slow pings together can be all that were sent, not one more", () => {
  const full: Steps = [[100_000, 0, 0], [10, 10, 0], [10, 4, 6]];
  assert.deepEqual(read({ hours: [hour(0, { steps: full })] })?.hours[0]!.steps, full);
  for (const i of [0, 1, 2]) {
    const steps = CALM.map((s, j) => (i === j ? [10, 4, 7] : s));
    assert.deepEqual(read({ hours: [hour(0, { steps })] })?.hours, [hour(0)], `step ${i}`);
  }
});

test("an outage may end as it starts, and keeps its marks only if they are true", () => {
  const marks = { ...out(5000, 0, "outside"), vpn: true, offline: 1 };
  const f = read({ outages: [marks, { ...out(9000, 5, "home"), vpn: "true", offline: true }] });
  assert.deepEqual(f?.outages, [out(5000, 0, "outside", { vpn: true }), out(9000, 5, "home", { offline: true })]);
});

test("of two entries for the same time in a file, the later one stays, in order of time", () => {
  const f = read({ outages: [out(9000, 1000), out(0, 1000), out(9000, 7000, "beyond")], hours: [hour(3), hour(1, { lost: 1 }), hour(1, { lost: 2 })] });
  assert.deepEqual(f?.outages, [out(0, 1000), out(9000, 7000, "beyond")]);
  assert.deepEqual(f?.hours, [hour(1, { lost: 2 }), hour(3)]);
});

// ---- Merging and periods

test("the first file is taken as it is, and one written at the same moment wins", () => {
  const file = found({ outages: [out(0, 9000, "beyond")] });
  assert.deepEqual(merge(null, file), file);
  assert.deepEqual(merge(found({ outages: [out(0, 5000, "unclear")] }), file).outages, file.outages);
});

test("joined files keep the newest 91 days of hours and 2,000 outages", () => {
  const many = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i);
  const old = found({ made: T, hours: many(2184, 0).map((n) => hour(n)), outages: many(2000, 0).map((n) => out(n * 1000, 1)) });
  const fresh = found({ made: T + 1, hours: many(10, 2184).map((n) => hour(n)), outages: many(3, 2000).map((n) => out(n * 1000, 1)) });
  assert.deepEqual([merge(null, old).hours.length, merge(old, old).hours.length, merge(old, old).outages.length], [2184, 2184, 2000]);
  const m = merge(old, fresh);
  assert.deepEqual([m.hours.length, m.hours[0]!.at, m.hours.at(-1)!.at], [2184, T + 10 * H, T + 2193 * H]);
  assert.deepEqual([m.outages.length, m.outages[0]!.start, m.outages.at(-1)!.start], [2000, T + 3000, T + 2_002_000]);
});

test("a period has what was still going on when it began, not what had just ended", () => {
  const now = T + 8 * 24 * H; // 7 days before is T + 24 h
  const f = found({
    outages: [out(23 * H, H), out(23 * H + 1, H), out(30 * H, 1)],
    hours: [hour(22), hour(23), hour(23.5), hour(24)],
  });
  const week = since(f, 7, now);
  assert.deepEqual(week.outages, f.outages.slice(1));
  assert.deepEqual(week.hours, f.hours.slice(2));
  assert.deepEqual([week.id, week.made], [f.id, f.made]);
  assert.deepEqual(since(f, 0, now), f); // 0 is everything
});

// ---- Totals

test("sums up the outages by side, naming only sides that had one", () => {
  const cases: [Outage[], string][] = [
    [[out(0, 1000, "dns")], "1 outage, 1 s in total. 1 other."],
    [[out(0, 20_000, "home"), out(H, 40_000, "home")], "2 outages, 1 min in total. 2 at home."],
    [[out(0, 1000, "line"), out(H, 1000, "outside"), out(2 * H, 1000, "outside", { vpn: true })], "3 outages, 3 s in total. 2 from the line or provider, 1 other."],
  ];
  for (const [outages, text] of cases) assert.equal(foundText(found({ outages, hours: [hour(0), hour(1, { watched: H / 2 })] })), `Watched for 1 h 30 min: ${text}`);
  for (const hours of [[], [hour(0, { watched: 0 })]]) assert.equal(foundText(found({ hours, outages: [out(0, 1000)] })), "Nothing was watched in this period.");
});

// ---- Pings

test("names the steps that have a ping, with a decimal under 10 ms", () => {
  const say = (more: Partial<Hour>) => detailText(found({ hours: [hour(0, more)] }));
  assert.equal(say({ routerPing: 0.44, internetPing: 10 }), "Typical ping 10 ms to the internet and 0.4 ms to the router, with 0.0% of pings lost.");
  assert.equal(say({ routerPing: 9.9, internetPing: 10.6 }), "Typical ping 11 ms to the internet and 9.9 ms to the router, with 0.0% of pings lost.");
  assert.equal(say({ routerPing: 0, providerPing: 8 }), "Typical ping 12 ms to the internet and 8.0 ms to the provider, with 0.0% of pings lost.");
  assert.equal(say({ routerPing: 0, providerPing: 0 }), "Typical ping 12 ms to the internet, with 0.0% of pings lost.");
  assert.equal(say({ providerPing: 25 }), "Typical ping 12 ms to the internet, 3.0 ms to the router and 25 ms to the provider, with 0.0% of pings lost.");
});

test("typical pings skip hours without one, and loss counts every ping alike", () => {
  const f = found({ hours: [hour(0, { internetPing: 20 }), hour(1, { internetPing: 0, routerPing: 0 }), hour(2, { internetPing: 30, routerPing: 5, rounds: 500, router: 500, provider: 500, lost: 100 })] });
  // 100 of 2,500 lost.
  assert.equal(detailText(f), "Typical ping 25 ms to the internet and 4.0 ms to the router, with 4.0% of pings lost.");
});

test("a step counts as checked from half of the rounds on, and a VPN explains it from more than half", () => {
  const start = "Typical ping 12 ms to the internet and 3.0 ms to the router, with 0.0% of pings lost.";
  const router = " The router didn't answer reliably, so problems at home may be listed as unclear.";
  const provider = " The provider's first step didn't answer reliably, so problems there are listed as after your router.";
  const cases: [Partial<Hour>, string][] = [[{ router: 500, provider: 500 }, ""], [{ router: 499 }, router], [{ provider: 499 }, provider], [{ router: 499, provider: 499 }, router + provider],
    [{ vpn: 500, provider: 100 }, provider], [{ vpn: 501, provider: 100 }, " The finder's computer used a VPN, which hides the provider."]];
  for (const [more, text] of cases) assert.equal(detailText(found({ hours: [hour(0, more)] })), start + text, JSON.stringify(more));
});

test("without hours there is nothing to say about pings, and without any answer no typical one", () => {
  assert.equal(detailText(found({ hours: [] })), "");
  assert.equal(detailText(found({ hours: [hour(0, { internetPing: 0, routerPing: 0, lost: 1000, router: 0 })] })), "The router didn't answer reliably, so problems at home may be listed as unclear.");
});

// ---- Placing: rules from docs/wave-9.md

const placed = (name: string, kind: Kind, hours: Steps[], want: (Place | null)[]) => test(name, () => assert.deepEqual(places(hours, kind), want));

placed("loss is placed from 1% on", "loss", [lost(9, 9, 9), lost(10, 10, 10)], [null, "home"]);
placed("lag is placed from 5% on", "lag", [slow(49, 49, 49), slow(50, 50, 50)], [null, "home"]);
placed("lag is a share of the pings that came back", "lag", [[[1000, 0, 0], [1000, 0, 0], [1000, 500, 25]], [[1000, 0, 0], [1000, 0, 0], [1000, 500, 24]], [[1000, 0, 0], [1000, 0, 0], [1000, 1000, 0]]], ["beyond", null, null]);
placed("an hour is judged from 300 pings on", "loss", [lost(30, 30, 30, 299), lost(30, 30, 30, 300)], [null, "home"]);

// Of 48 lost pings, two thirds are 32.
placed("a step is named from two thirds of the loss on", "loss", [
  lost(32, 48, 48, 1024), lost(31, 48, 48, 1024), // at home
  lost(16, 48, 48, 1024), lost(17, 48, 48, 1024), // on the line
  lost(0, 16, 48, 1024), lost(0, 17, 48, 1024), // beyond
], ["home", "unclear", "line", "unclear", "beyond", "unclear"]);

test("a step that got under half of the pings is no evidence", () => {
  const h = (router: number, provider: number, lostAtHome: number): Steps => [[router, lostAtHome, 0], [provider, 12, 0], [601, 24, 0]];
  assert.deepEqual(places([h(300, 300, 12), h(299, 300, 12), h(300, 299, 0), h(299, 299, 0)], "loss"), ["home", "inside", "after", "unclear"]);
});

test("a step that loses far more than the whole way is no evidence", () => {
  // With 4% lost on the whole way, up to 7% can be luck.
  assert.deepEqual(places([lost(69, 40, 40), lost(71, 40, 40), lost(0, 69, 40), lost(0, 71, 40)], "loss"), ["home", "inside", "line", "after"]);
});

test("a router that loses 0.5% more than the internet in calm hours isn't trusted", () => {
  assert.deepEqual(places([HOME, lost(4, 0, 0)], "loss"), ["home", null]);
  assert.deepEqual(places([HOME, lost(5, 0, 0)], "loss"), ["inside", null]);
});

test("a provider that is slow by itself in calm hours isn't trusted for lag, but is for loss", () => {
  const calm: Steps = [[1000, 0, 0], [1000, 0, 25], [1000, 0, 0]];
  assert.deepEqual(places([slow(0, 400, 400), calm], "lag"), ["after", null]);
  assert.deepEqual(places([LINE, calm], "loss"), ["line", null]);
});

test("only calm hours with enough pings show what to trust", () => {
  // Calm is less than half of what is worth a word.
  assert.deepEqual(places([HOME, lost(200, 0, 4)], "loss"), ["inside", null]);
  assert.deepEqual(places([HOME, lost(200, 0, 5)], "loss"), ["home", null]);
  assert.deepEqual(places([HOME, lost(60, 0, 0, 300)], "loss"), ["inside", null]);
  assert.deepEqual(places([HOME, lost(60, 0, 0, 299)], "loss"), ["home", null]);
});

placed("without a router to trust, half of the loss at the provider names no place", "loss", [lost(200, 20, 40), lost(200, 30, 40), lost(200, 10, 40)], ["unclear", "inside", "beyond"]);

// ---- Hours with trouble

test("an hour with trouble has its time, place, side and share", () => {
  const f = found({ hours: [hour(0, { steps: CALM }), hour(1, { steps: LINE }), hour(2, { steps: slow(80, 80, 80) })] });
  assert.deepEqual(troubles(f, "loss"), [{ at: T + H, place: "line", side: "provider", share: 0.04 }]);
  assert.deepEqual(troubles(f, "lag"), [{ at: T + 2 * H, place: "home", side: "home", share: 0.08 }]);
});

test("loss after the router is the provider's unless a VPN ran for more than half of the hour", () => {
  const steps: Steps = [[1000, 0, 0], [0, 0, 0], [1000, 40, 0]];
  const f = found({ hours: [hour(0, { steps, vpn: 500 }), hour(1, { steps, vpn: 501 })] });
  assert.deepEqual(troubles(f, "loss").map((t) => [t.place, t.side]), [["after", "provider"], ["after", "other"]]);
});

test("earlier hours show what to trust, without being listed", () => {
  const all = found({ hours: [hour(0, { steps: lost(200, 0, 0) }), hour(1, { steps: HOME }), hour(2, { steps: HOME })] });
  const last = { ...all, hours: all.hours.slice(2) };
  assert.deepEqual(troubles(last, "loss", all).map((t) => [t.at, t.place]), [[T + 2 * H, "inside"]]);
  assert.deepEqual(troubles(last, "loss").map((t) => t.place), ["home"]); // alone, nothing speaks against the router
});

test("a period without hours has no trouble in it", () => {
  const all = found({ hours: [hour(0, { steps: LINE })] });
  assert.deepEqual(troubles({ ...all, hours: [] }, "loss", all), []);
});

const NO_LAG = "In none of 4 hours at least 5% of pings took 60 ms longer than usual.";
test("lists places from home outwards, of the hours that could be judged", () => {
  const steps = [lost(20, 40, 40), BEYOND, LINE, HOME, lost(100, 100, 100, 299)];
  const f = found({ hours: [...steps.map((s, i) => hour(i, { steps: s })), hour(5)] });
  // All within one day, so no time of day is named.
  assert.deepEqual(troubleText(f), ["In 4 of 4 hours at least 1% of pings got lost: 1 at home, 1 on the line to the provider, 1 in the provider's network or beyond, 1 unclear where.", NO_LAG]);
});

test("a single hour isn't called '1 hours'", () => {
  for (const steps of [CALM, LINE]) for (const line of troubleText(found({ hours: [hour(0, { steps })] }))) assert.doesNotMatch(line, /\b1 hours\b/);
});

// By this computer's clock, as on the page. The days are in June, away from clock changes.
const timed = (times: [day: number, hour: number][]) => {
  const f = found({ hours: times.map(([d, h]) => hour(0, { at: new Date(2026, 5, d, h).getTime(), steps: BEYOND })) });
  return troubleText(f)[0]!.split("beyond.")[1];
};
test("a time of day is named from three hours, two thirds and two days on", () => {
  const cases: [string, [number, number][], string][] = [
    ["three hours on two days", [[1, 18], [1, 19], [2, 23]], " Mostly evenings."],
    ["only two hours", [[1, 18], [2, 19]], ""],
    ["one day", [[1, 18], [1, 19], [1, 20]], ""],
    ["four of six", [[1, 2], [1, 8], [1, 18], [1, 19], [2, 18], [2, 19]], " Mostly evenings."],
    ["three of five", [[1, 2], [1, 8], [1, 18], [1, 19], [2, 18]], ""],
  ];
  for (const [name, times, want] of cases) assert.equal(timed(times), want, name);
});

test("nights, mornings, afternoons and evenings begin at 0, 6, 12 and 18", () => {
  for (const [i, name] of ["nights", "mornings", "afternoons", "evenings"].entries())
    assert.equal(timed([[1, i * 6], [1, i * 6 + 5], [2, i * 6]]), ` Mostly ${name}.`, name);
});

test("reminds of big downloads only when lag may be on the line", () => {
  const remark = "Slow pings on the line often come from big downloads or uploads at home, not from the provider.";
  const cases: [string, Steps, boolean][] = [
    ["line", slow(0, 80, 80), true],
    ["after", [[1000, 0, 0], [0, 0, 0], [1000, 0, 80]], true],
    ["inside", [[0, 0, 0], [1000, 0, 80], [1000, 0, 80]], true],
    ["home", slow(80, 80, 80), false],
    ["beyond", slow(0, 0, 80), false],
    ["unclear", slow(40, 80, 80), false],
    ["loss on the line", LINE, false],
  ];
  for (const [name, steps, want] of cases) {
    const lines = troubleText(found({ hours: [hour(0, { steps })] }));
    assert.deepEqual(lines.slice(2), want ? [remark] : [], name);
  }
});

// ---- The report for the provider

test("the report counts only trouble after the router, and warns of heavy use only for lag", () => {
  const f = (...steps: Steps[]) => found({ hours: steps.map((s, i) => hour(i, { steps: s })) });
  assert.equal(providerTroubles(f(HOME, LINE, BEYOND, CALM)), "In 2 of 4 hours, at least 1% of pings got lost after the home router.");
  assert.equal(providerTroubles(f(slow(0, 80, 80), slow(80, 80, 80), CALM)), "In 1 of 3 hours, at least 5% of pings took 60 ms longer than usual after the home router. Heavy use at home can cause this too.");
  assert.equal(providerTroubles(f(HOME, slow(80, 80, 80), lost(20, 40, 40))), "");
});

test("the report gives the provider's outages with their total", () => {
  const f = found({ hours: [hour(0), hour(1)], outages: [out(0, 61_000, "line"), out(H, 9000, "home"), out(H + 10_000, 9000, "outside", { vpn: true })] });
  const start = "A program on a computer at home checked the connection every 2 seconds for 2 h";
  assert.deepEqual(providerOutages(f), { text: `${start}. It found 1 outage, 1 min 1 s in total, in which the home router still answered but the internet didn't. For 1 more, 9 s in total, it couldn't tell where the problem was.`, longest: [f.outages[0]] });
  assert.deepEqual(providerOutages({ ...f, outages: f.outages.slice(1, 2) }), { text: `${start} and found no outages beyond the home router.`, longest: [] });
});

test("the report lists the five longest outages, longest first", () => {
  const f = found({ outages: [3, 1, 6, 2, 5, 4].map((s, i) => out(i * H, s * 1000)) });
  assert.deepEqual(providerOutages(f)!.longest.map((o) => (o.end - o.start) / 1000), [6, 5, 4, 3, 2]);
  assert.deepEqual(f.outages.map((o) => (o.end - o.start) / 1000), [3, 1, 6, 2, 5, 4]); // the timeline's order is left alone
});

// ---- Saving

test("results saved by earlier versions still open", () => {
  // Written out, as they are in browsers and backup files already.
  const old = [T, H, 1000, 9, 990, 980, 5, 3.5, 12];
  const saved = { id: "ABC", made: T + 2 * H, outages: [out(0, 5000)], hours: [old, [T + H, ...old.slice(1), 8, 1000, 1, 2, 999, 3, 4, 998, 5, 6]] };
  const first = { at: T, watched: H, rounds: 1000, lost: 9, router: 990, provider: 980, vpn: 5, routerPing: 3.5, internetPing: 12 };
  const store = { getItem: (key: string) => (key === "speedtest.finder" ? JSON.stringify(saved) : null), setItem() {}, removeItem() {} };
  assert.deepEqual(loadFound(store), { ...saved, hours: [first, { ...first, at: T + H, providerPing: 8, steps: [[1000, 1, 2], [999, 3, 4], [998, 5, 6]] }] });
});

test("a backup of results without a provider ping adds nothing where they came from", () => {
  // The finder leaves the ping out when the provider doesn't answer, as behind a VPN.
  const mine = read({ hours: [hour(0, { vpn: 1000, provider: 0, steps: [[1000, 0, 0], [0, 0, 0], [1000, 0, 0]] })] });
  const have: Saved = { entries: [], plan: NO_PLAN, crowded: new Set(), watches: [], found: mine };
  assert.deepEqual(combine(have, restore(toBackup(have), [])!).news, []);
});
