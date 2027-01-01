// Numbers and dates while things change: live readings that climb, clocks that
// jump, time zones that move, waits that run down, and pages that load again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { axisTicks, dateTime, fileStamp, GAUGE_TICKS, gaugePosition, ms, refusalText, speed } from "../../web/format.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const utc = (iso: string) => Date.parse(`${iso}Z`);

/** Sets the computer's time zone until the test ends; may be called again to travel. */
function zones(t: TestContext): (zone: string) => void {
  const before = process.env.TZ;
  t.after(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
  return (zone) => {
    process.env.TZ = zone;
    assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, zone, "the time zone didn't change");
  };
}

/** Makes `locale` the language of the browser, for code that asks for no other. */
function language(t: TestContext, of: Date | number, locale: string): void {
  const proto = Object.getPrototypeOf(Object(of)) as { toLocaleString(l?: string, o?: object): string };
  const real = proto.toLocaleString;
  t.mock.method(proto, "toLocaleString", function (this: unknown, l?: string, o?: object) {
    return real.call(this, l ?? locale, o);
  });
}

/** Every reading from 0 to past the end of the gauge, finer where it is slow. */
function* climb(): Generator<number> {
  for (let i = 0; i < 12_000; i++) yield i / 1000;
  for (let i = 1200; i < 12_000; i++) yield i / 100;
  for (let i = 120; i < 3000; i++) yield i;
}

// Live readings

for (const [name, show, places] of [
  ["speed", speed, (v: number) => (v < 1 ? 2 : v < 99.95 ? 1 : 0)],
  ["ping", ms, (v: number) => (v < 9.95 ? 1 : 0)],
] as const) {
  test(`a climbing ${name} never reads lower than a moment ago, nor rounds off too much`, () => {
    let last = -1;
    for (const v of climb()) {
      const shown = Number(show(v).replaceAll(",", ""));
      assert.ok(shown >= last, `${v} reads ${shown}, after ${last}`);
      assert.ok(Math.abs(shown - v) <= 0.5 * 10 ** -places(v) + 1e-9, `${v} reads ${shown}`);
      last = shown;
    }
  });

  test(`a ${name} is written the same way in a browser set to German`, (t) => {
    language(t, 1, "de-DE");
    assert.equal(show(12_345.6), "12,346");
  });
}

test("the gauge moves on with every higher reading and never jumps", () => {
  let [lastV, last] = [0, gaugePosition(0)];
  for (const v of climb()) {
    if (v === lastV) continue;
    const at = gaugePosition(v);
    if (v <= 2500) assert.ok(at > last, `${v} is at ${at}, but ${lastV} was at ${last}`);
    // The steepest part is the first: an eighth of the gauge for 5 Mbps.
    assert.ok(at - last <= (v - lastV) / 40 + 1e-9, `from ${lastV} to ${v} it jumps from ${last} to ${at}`);
    [lastV, last] = [v, at];
  }
});

test("a falling reading passes every printed number exactly at its mark", () => {
  assert.deepEqual(GAUGE_TICKS.toReversed().map((v) => [v, gaugePosition(v)]), [
    [2500, 1], [1000, 7 / 8], [500, 6 / 8], [250, 5 / 8], [100, 4 / 8], [50, 3 / 8], [10, 2 / 8], [5, 1 / 8], [0, 0],
  ]);
});

test("bytes that arrive in no time at all pin the gauge at its end", () => {
  assert.equal(gaugePosition(1 / 0), 1);
});

// A chart that grows

test("a chart with no readings yet still has an axis", () => {
  assert.deepEqual(axisTicks(Math.max(...[])), [0, 1]);
});

test("the axis of a growing chart never shrinks and always has 3 to 6 numbers", () => {
  let last = 0;
  for (const max of climb()) {
    if (max === 0) continue;
    const ticks = axisTicks(max);
    const top = ticks.at(-1)!;
    assert.ok(top >= last, `at ${max} the axis shrinks from ${last} to ${top}`);
    assert.ok(top >= max * 0.999, `at ${max} the axis ends at ${top}`);
    assert.ok(ticks.length >= 3 && ticks.length <= 6, `at ${max} the axis has ${ticks}`);
    last = top;
  }
});

test("an axis starts at 0 and has even steps at every size it grows through", () => {
  for (let max = 0.01; max < 100_000; max *= 1.07) {
    const ticks = axisTicks(max);
    assert.equal(ticks[0], 0, `for ${max}`);
    ticks.forEach((v, i) => assert.ok(Math.abs(v - i * ticks[1]!) < ticks[1]! * 1e-5, `for ${max}: ${ticks}`));
  }
});

test("each tenfold growth gives the same axis, ten times larger", () => {
  for (const [max, step] of [[0.04, 0.01], [0.4, 0.1], [4, 1], [40, 10], [400, 100], [4000, 1000], [40_000, 10_000]] as const) {
    assert.deepEqual(axisTicks(max), [0, 1, 2, 3, 4].map((i) => +(i * step).toFixed(2)), `for ${max}`);
  }
});

test("axis numbers carry no rounding dust", () => {
  assert.deepEqual(axisTicks(0.3), [0, 0.1, 0.2, 0.3]);
});

test("a peak a hair over a round number doesn't rescale the chart", () => {
  assert.deepEqual(axisTicks(100.00000000000001), [0, 25, 50, 75, 100]);
});

test("changing one chart's axis leaves the next chart's alone", () => {
  for (const [max, want] of [[0, [0, 1]], [94, [0, 25, 50, 75, 100]]] as const) {
    axisTicks(max).reverse().push(-1);
    assert.deepEqual(axisTicks(max), want, `for ${max}`);
  }
});

// Clocks and time zones

for (const [name, zone, moments] of [
  ["skips the hour that spring takes", "America/New_York", [
    ["2026-03-08T06:59:59", "2026-03-08-0159"], ["2026-03-08T07:00:00", "2026-03-08-0300"],
  ]],
  ["repeats the hour that autumn gives back, then goes on", "America/New_York", [
    ["2026-11-01T05:30:00", "2026-11-01-0130"], ["2026-11-01T06:30:00", "2026-11-01-0130"], ["2026-11-01T07:00:00", "2026-11-01-0200"],
  ]],
  ["follows a clock change of half an hour", "Australia/Lord_Howe", [
    ["2024-04-06T14:59:00", "2024-04-07-0159"], ["2024-04-06T15:00:00", "2024-04-07-0130"],
  ]],
  ["leaves out the day Samoa skipped", "Pacific/Apia", [
    ["2011-12-30T09:59:00", "2011-12-29-2359"], ["2011-12-30T10:00:00", "2011-12-31-0000"],
  ]],
  ["goes through a leap day", "Asia/Dhaka", [
    ["2028-02-28T18:00:00", "2028-02-29-0000"], ["2028-02-29T17:59:00", "2028-02-29-2359"], ["2028-02-29T18:00:00", "2028-03-01-0000"],
  ]],
] as const) {
  test(`the date in a file name ${name}`, (t) => {
    zones(t)(zone);
    assert.deepEqual(moments.map(([at]) => [at, fileStamp(utc(at))]), moments);
  });
}

test("at New Year a file gets the year of the visitor, not of Greenwich", (t) => {
  const travel = zones(t);
  travel("Pacific/Kiritimati");
  assert.equal(fileStamp(utc("2026-12-31T10:05:00")), "2027-01-01-0005");
  travel("America/Los_Angeles");
  assert.equal(fileStamp(utc("2027-01-01T07:05:00")), "2026-12-31-2305");
});

test("files saved later sort later by name", (t) => {
  zones(t)("Asia/Tokyo"); // never changes its clocks
  const names = Array.from({ length: 1200 }, (_, i) => fileStamp(utc("2026-08-25T00:00:00") + i * (7 * HOUR + MINUTE)));
  for (let i = 1; i < names.length; i++) assert.ok(names[i]! > names[i - 1]!, `${names[i]} came after ${names[i - 1]}`);
});

test("a file name shows when the test ran, even if the clock was set back since", (t) => {
  zones(t)("Asia/Tokyo");
  t.mock.timers.enable({ apis: ["Date"], now: utc("2001-01-01T00:00:00") });
  assert.equal(fileStamp(utc("2026-12-28T00:30:00")), "2026-12-28-0930");
});

test("a saved test's time follows a laptop that travels while the page is open", (t) => {
  language(t, new Date(), "en-GB");
  const travel = zones(t);
  const at = utc("2026-06-10T22:15:00");
  const seen = ["Europe/London", "Asia/Tokyo", "Europe/London"].map((z) => (travel(z), [dateTime(at), fileStamp(at)]));
  const london = ["10 Jun 2026, 23:15", "2026-06-10-2315"];
  assert.deepEqual(seen, [london, ["11 Jun 2026, 07:15", "2026-06-11-0715"], london]);
});

test("times on the page jump with the clocks in spring", (t) => {
  language(t, new Date(), "en-GB");
  zones(t)("Europe/Berlin");
  assert.deepEqual(["2026-03-29T00:59:59", "2026-03-29T01:00:00"].map((at) => dateTime(utc(at))), ["29 Mar 2026, 01:59", "29 Mar 2026, 03:00"]);
});

test("times on the page are in the language of the browser", (t) => {
  language(t, new Date(), "de-DE");
  zones(t)("Europe/Berlin");
  assert.equal(dateTime(utc("2026-12-28T08:30:00")), "28.12.2026, 09:30");
});

test("the page and the file name agree on the time all through a clock change", (t) => {
  language(t, new Date(), "en-GB");
  zones(t)("Europe/London");
  for (let at = utc("2026-10-24T20:00:00"); at < utc("2026-10-25T06:00:00"); at += 10 * MINUTE) {
    const [, day, time] = /^(\d+) Oct 2026, (\d\d:\d\d)$/.exec(dateTime(at)) ?? [];
    assert.equal(fileStamp(at), `2026-10-${day}-${time?.replace(":", "")}`, new Date(at).toISOString());
  }
});

// Waiting after a refusal

/** The wait a message promises, in seconds. */
function promised(text: string): number {
  const m = /in about (?:(1) (minute|hour)|(\d+) (minute|hour)s)\.$/.exec(text);
  assert.ok(m && m[3] !== "1", `no proper wait in: ${text}`);
  return Number(m[1] ?? m[3]) * ((m[2] ?? m[4]) === "hour" ? 3600 : 60);
}

test("asking again as a wait runs down never gives a longer wait", () => {
  let last = Infinity;
  for (let left = 86_400; left >= 1; left--) {
    const wait = promised(refusalText({ reason: "daily", retryAfter: left }));
    assert.ok(wait <= last, `with ${left} s left it says ${wait} s, after ${last} s`);
    last = wait;
  }
});

test("someone who waits as told within the hour is never too early", () => {
  for (let left = 1; left <= 3600; left++) {
    const wait = promised(refusalText({ reason: "hourly", retryAfter: left }));
    assert.ok(wait >= left && wait < left + 60, `with ${left} s left it says ${wait} s`);
  }
});

test("a wait of hours is right to within half an hour, and the minute it rounds up", () => {
  for (let left = 3601; left <= 86_400; left++) {
    const wait = promised(refusalText({ reason: "daily", retryAfter: left }));
    assert.ok(Math.abs(wait - left) < 1800 + 60, `with ${left} s left it says ${wait} s`);
  }
});

test("minutes turn into an hour, never 60 minutes", () => {
  assert.deepEqual([3540, 3541, 3600].map((s) => promised(refusalText({ reason: "hourly", retryAfter: s })) / 60), [59, 60, 60]);
  assert.match(refusalText({ reason: "hourly", retryAfter: 3541 }), /about 1 hour\.$/);
});

for (const [when, reason, retryAfter, want] of [
  ["the hourly limit, a second before it lifts", "hourly", 1, "Your network has run a lot of tests recently. You can run another in about 1 minute."],
  ["the daily limit, reached right at midnight", "daily", 86_400, "This site has reached its data limit for today. It resets in about 24 hours."],
  ["a reason newer than this page", "maintenance", 600, "The server can't run a test right now. Try again in about 10 minutes."],
] as const) {
  test(`whole message for ${when}`, () => assert.equal(refusalText({ reason, retryAfter }), want));
}

for (const [reason, want] of [
  ["busy", "This server is busy with other tests, and squeezing yours in would give a wrong result. Try again in a minute."],
  ["client_busy", "Your network is already running several tests here, and they'd slow each other down. Try again when they finish."],
] as const) {
  test(`"${reason}" ends when other tests do, so it promises no set time`, () => {
    for (const retryAfter of [1, 30, 7200]) assert.equal(refusalText({ reason, retryAfter }), want, `with ${retryAfter} s`);
  });
}

// Loading and reloading the page

type Site = typeof import("../../web/site.ts");
const shipped = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
let loads = 0;

/** The page as the server sends it with these settings: see brandPage in server/brand.go. */
function branded(settings: Record<string, string>): string {
  let html = shipped;
  for (const [name, content] of Object.entries(settings)) {
    const tag = new RegExp(`(<meta name="${name}" content=")[^"]*`);
    assert.match(html, tag, `web/index.html has no ${name}`);
    html = html.replace(tag, (_, start: string) => start + content);
  }
  return html;
}

function setPage(html: string | undefined): void {
  if (html === undefined) return void Reflect.deleteProperty(globalThis, "document");
  const metas = [...html.matchAll(/<meta name="([^"]*)" content="([^"]*)">/g)].map(([, name, content]) => ({ name, content }));
  const querySelector = (s: string) => metas.find((m) => s === `meta[name="${m.name}"]`) ?? null;
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector } });
}

/** Loads the page anew. The document stays until the test ends. */
async function load(t: TestContext, html: string | undefined): Promise<Site> {
  const before = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "document", before);
    else Reflect.deleteProperty(globalThis, "document");
  });
  setPage(html);
  return import(`../../web/site.ts?sequence=${++loads}`) as Promise<Site>;
}

function styles() {
  const set: Record<string, string> = {};
  return { set, style: { setProperty: (k: string, v: string) => void (set[k] = v) } as unknown as CSSStyleDeclaration };
}

const usual = { name: "Speed test", accent: "", busyPing: true, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" };

test("the page as shipped has the usual look", async (t) => {
  assert.deepEqual((await load(t, shipped)).site, usual);
});

test("a page without any of the settings, such as an old saved one, still works", async (t) => {
  assert.deepEqual((await load(t, "<title>Speed test</title>")).site, usual);
});

test("where there is no page at all, as in a worker, the usual settings hold", async (t) => {
  const { site, applyAccent } = await load(t, undefined);
  assert.deepEqual(site, usual);
  const { set, style } = styles();
  applyAccent(style);
  assert.deepEqual(set, {});
});

test("a name left empty falls back to the usual one", async (t) => {
  assert.equal((await load(t, branded({ "application-name": "" }))).site.name, "Speed test");
});

test("a reload picks up new settings, and another drops them again", async (t) => {
  const mine = branded({ "application-name": "Lab net", accent: "#0a7d4f", "busy-ping": "hide" });
  assert.deepEqual((await load(t, shipped)).site, usual, "first load");
  assert.deepEqual((await load(t, mine)).site, { name: "Lab net", accent: "#0a7d4f", busyPing: false, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" }, "after setting them");
  assert.deepEqual((await load(t, shipped)).site, usual, "after removing them");
});

test("an open page keeps its settings when its tags change under it", async (t) => {
  const { site } = await load(t, branded({ "application-name": "Lab net", accent: "#0a7d4f", "busy-ping": "hide" }));
  setPage(shipped);
  assert.deepEqual({ ...site }, { name: "Lab net", accent: "#0a7d4f", busyPing: false, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" });
});

test("applying the site's color twice gives the same look as once", async (t) => {
  const { applyAccent } = await load(t, branded({ accent: "#0a7d4f" }));
  const { set, style } = styles();
  const want = { "--accent": "#0a7d4f", "--accent-ink": "#ffffff", "--accent-edge": "var(--axis)" };
  applyAccent(style);
  assert.deepEqual(set, want, "once");
  applyAccent(style);
  assert.deepEqual(set, want, "twice");
});

test("after a reload with a light color, the text on it turns dark", async (t) => {
  const { set, style } = styles();
  (await load(t, branded({ accent: "#000080" }))).applyAccent(style);
  assert.equal(set["--accent-ink"], "#ffffff", "on navy");
  (await load(t, branded({ accent: "#ffd400" }))).applyAccent(style);
  assert.deepEqual([set["--accent"], set["--accent-ink"]], ["#ffd400", "#000000"], "on yellow");
});

test("a damaged color leaves the look as it was, not half changed", async (t) => {
  for (const accent of ["#0a7d4", "#0a7d4f0", "0a7d4f", "#0a7d4g", "#0a7d4f;color:red", " #0a7d4f"]) {
    const { set, style } = styles();
    (await load(t, branded({ accent }))).applyAccent(style);
    assert.deepEqual(set, {}, `for "${accent}"`);
  }
});

test("as a color fades from black to white, its text changes once, at the readable moment", async (t) => {
  const { inkOn } = await load(t, shipped);
  const grays = Array.from({ length: 256 }, (_, v) => `#${v.toString(16).padStart(2, "0").repeat(3)}`);
  // White on #757575 has a contrast of 4.6, black 4.56; one step lighter it is the other way round.
  const changes = grays.filter((g, i) => i > 0 && inkOn(g) !== inkOn(grays[i - 1]!));
  assert.deepEqual([inkOn("#000000"), changes, inkOn("#ffffff")], ["#ffffff", ["#767676"], "#000000"]);
});
