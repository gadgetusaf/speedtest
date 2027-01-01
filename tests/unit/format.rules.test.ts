import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GAUGE_TICKS, axisTicks, fileStamp, gaugePosition, ms, refusalText, speed } from "../../web/format.ts";
import { inkOn } from "../../web/site.ts";

// ---- Speeds and pings

for (const [what, value, shown] of [
  ["just below 1 keeps two decimals", 0.994, "0.99"],
  ["exactly 1 has one decimal", 1, "1.0"],
  ["just below the switch to whole numbers", 99.949, "99.9"],
  ["the switch itself never shows 100.0", 99.95, "100"],
  ["rounding up to a thousand adds the comma", 999.5, "1,000"],
] as const) test(`speed: ${what}`, () => assert.equal(speed(value), shown, `speed(${value})`));

test("speed: rounding up to 1 looks the same as 1", () => {
  assert.equal(speed(0.996), "1.0", "speed(0.996)");
});

for (const [what, value, shown] of [
  ["just below the switch to whole numbers", 9.949, "9.9"],
  ["the switch itself shows 10, not 9.9 or 10.0", 9.95, "10"],
  ["above 10, half rounds up", 10.5, "11"],
  ["rounding up to a thousand adds the comma", 999.5, "1,000"],
] as const) test(`ms: ${what}`, () => assert.equal(ms(value), shown, `ms(${value})`));

// ---- Gauge

test("gauge: every labelled stop sits an even step from the last", () => {
  assert.deepEqual(GAUGE_TICKS, [0, 5, 10, 50, 100, 250, 500, 1000, 2500]);
  GAUGE_TICKS.forEach((t, i) => assert.equal(gaugePosition(t), i / 8, `stop ${t}`));
});

test("gauge: between stops the needle moves in proportion", () => {
  // [speed, stops passed, share of the way to the next one]
  for (const [mbps, passed, share] of [[1, 0, 0.2], [6, 1, 0.2], [20, 2, 0.25], [90, 3, 0.8], [400, 5, 0.6], [1750, 7, 0.5]] as const) {
    assert.ok(Math.abs(gaugePosition(mbps) - (passed + share) / 8) < 1e-12, `${mbps} Mbps is at ${gaugePosition(mbps)}`);
  }
});

test("gauge: the needle doesn't jump when a speed passes a stop", () => {
  for (const stop of GAUGE_TICKS.slice(1)) {
    const [below, at, above] = [stop * 0.999, stop, stop * 1.001].map(gaugePosition) as [number, number, number];
    assert.ok(at > below && at - below < 0.001, `just below ${stop}: ${below}, ${at}`);
    assert.ok(above >= at && above - at < 0.001, `just above ${stop}: ${at}, ${above}`);
  }
});

// ---- Chart axes

for (const [what, max, ticks] of [
  ["no tests to show (the largest of nothing)", -Infinity, [0, 1]],
  ["just past 4 steps of 5, the next step is used", 21, [0, 10, 20, 30]],
  ["steps of 2", 7, [0, 2, 4, 6, 8]],
  ["steps of 2.5 rather than a jump to 5", 8.1, [0, 2.5, 5, 7.5, 10]],
  ["steps of 1, just past 4 of them, become 2", 4.1, [0, 2, 4, 6]],
  ["slow links get clean decimals, not 0.30000000000000004", 0.3, [0, 0.1, 0.2, 0.3]],
  ["ten gigabit", 9400, [0, 2500, 5000, 7500, 10000]],
] as const) test(`axis: ${what}`, () => assert.deepEqual(axisTicks(max), ticks, `axisTicks(${max})`));

test("axis: at any size, a few even bands from 0, at least half filled", () => {
  for (let max = 0.05; max < 50_000; max *= 1.037) {
    const ticks = axisTicks(max);
    const step = ticks[1]!;
    const say = `axisTicks(${max}) is ${ticks}`;
    assert.ok(ticks.length >= 3 && ticks.length <= 6, say);
    ticks.forEach((t, i) => assert.ok(Math.abs(t - i * step) < step * 1e-5, say));
    // The code allows a thousandth of a step, which nobody can see.
    assert.ok(ticks.at(-1)! >= max - step * 0.0011 && max > ticks.at(-1)! / 2, say);
  }
});

// ---- Dates

function inZone<T>(zone: string, run: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

for (const [what, zone, at, stamp] of [
  ["the example in its description", "UTC", Date.UTC(2026, 11, 28, 9, 30), "2026-12-28-0930"],
  ["every short part is padded, and January is 01", "UTC", Date.UTC(2027, 0, 2, 3, 4), "2027-01-02-0304"],
  ["midnight is 0000", "UTC", Date.UTC(2026, 9, 10), "2026-10-10-0000"],
  ["west of UTC it is still last year", "America/New_York", Date.UTC(2027, 0, 1, 4, 5), "2026-12-31-2305"],
  ["east of UTC, with a half-hour zone, it is already next month", "Asia/Kolkata", Date.UTC(2026, 1, 28, 20, 0), "2026-03-01-0130"],
] as const) test(`file name time: ${what}`, () => assert.equal(inZone(zone, () => fileStamp(at)), stamp, `${at} in ${zone}`));

for (const [locale, shown] of [["en_US", "Dec 28, 2026, 9:30 AM | 1,435 | 1,234"], ["de_DE", "28.12.2026, 09:30 | 1,435 | 1,234"]] as const) {
  // The locale is fixed when node starts, so this needs a node of its own.
  test(`a ${locale} visitor sees their own date style, and numbers in the page's English`, () => {
    const code = `const f = await import(${JSON.stringify(new URL("../../web/format.ts", import.meta.url).href)});
      console.log([f.dateTime(${Date.UTC(2026, 11, 28, 9, 30, 45)}), f.speed(1434.9), f.ms(1234)].join(" | "));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8", env: { ...process.env, LC_ALL: `${locale}.UTF-8`, TZ: "UTC", NODE_OPTIONS: "" },
    });
    assert.equal(out.trim().replace(/\s/g, " "), shown); // newer versions put a narrow space before AM
  });
}

// ---- Refusals

test("refusal: a busy server asks for a minute's patience, whatever the wait it sent", () => {
  for (const retryAfter of [30, 7200]) {
    assert.equal(refusalText({ reason: "busy", retryAfter }),
      "This server is busy with other tests, and squeezing yours in would give a wrong result. Try again in a minute.", `retryAfter ${retryAfter}`);
  }
});

test("refusal: too many tests on one network blames that network, not the server", () => {
  assert.equal(refusalText({ reason: "client_busy", retryAfter: 30 }),
    "Your network is already running several tests here, and they'd slow each other down. Try again when they finish.");
});

for (const [what, reason, retryAfter, text] of [
  ["one second is a minute, never 0 minutes", "hourly", 1, "Your network has run a lot of tests recently. You can run another in about 1 minute."],
  ["59 minutes are still minutes", "hourly", 59 * 60, "Your network has run a lot of tests recently. You can run another in about 59 minutes."],
  ["a second more is an hour, not 60 minutes", "daily", 59 * 60 + 1, "This site has reached its data limit for today. It resets in about 1 hour."],
  ["89 minutes are nearest to 1 hour", "daily", 89 * 60, "This site has reached its data limit for today. It resets in about 1 hour."],
  ["90 minutes round up to 2 hours", "daily", 90 * 60, "This site has reached its data limit for today. It resets in about 2 hours."],
  ["right after midnight UTC it is a whole day", "daily", 86_399, "This site has reached its data limit for today. It resets in about 24 hours."],
  ["a reason this page doesn't know still gives a wait", "maintenance", 600, "The server can't run a test right now. Try again in about 10 minutes."],
] as const) test(`refusal: ${what}`, () => assert.equal(refusalText({ reason, retryAfter }), text, `${reason}, ${retryAfter} s`));

// ---- Site setup

let copies = 0;
/** A fresh copy of site.ts, on a page with these meta tags. */
async function siteWith(tags: Record<string, string>): Promise<typeof import("../../web/site.ts")> {
  const before = Object.getOwnPropertyDescriptor(globalThis, "document");
  const querySelector = (selector: string) => {
    const name = /^meta\[name="([^"]+)"\]$/.exec(selector)?.[1] ?? "";
    return Object.hasOwn(tags, name) ? { content: tags[name] } : null;
  };
  Object.defineProperty(globalThis, "document", { value: { querySelector }, configurable: true, writable: true });
  try {
    return await import(`../../web/site.ts?rules=${++copies}`);
  } finally {
    if (before) Object.defineProperty(globalThis, "document", before);
    else delete (globalThis as { document?: unknown }).document;
  }
}

function styles(applyAccent: (style: CSSStyleDeclaration) => void): Record<string, string> {
  const set: Record<string, string> = {};
  applyAccent({ setProperty: (k: string, v: string) => { set[k] = v; } } as unknown as CSSStyleDeclaration);
  return set;
}

test("site: the page as shipped has every tag, set to the usual look", async () => {
  const html = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  const tags = Object.fromEntries([...html.matchAll(/<meta name="([^"]+)" content="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
  assert.deepEqual([tags["application-name"], tags["accent"], tags["busy-ping"]], ["Speed test", "", "show"]);
  assert.deepEqual((await siteWith(tags)).site, { name: "Speed test", accent: "", busyPing: true, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" });
});

test("site: the owner's name, color and hidden busy ping are used as written", async () => {
  const name = `Joe's "Fast" <b>&co 🚀`;
  const { site } = await siteWith({ "application-name": name, accent: "#0a7d4f", "busy-ping": "hide" });
  assert.deepEqual(site, { name, accent: "#0a7d4f", busyPing: false, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" });
});

test("site: a page without the tags, or with an empty name, falls back to the usual", async () => {
  const usual = { name: "Speed test", accent: "", busyPing: true, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" };
  assert.deepEqual((await siteWith({})).site, usual, "no tags");
  assert.deepEqual((await siteWith({ "application-name": "" })).site, usual, "empty name");
});

test("accent: a dark color gets white text and a visible edge", async () => {
  const { applyAccent } = await siteWith({ accent: "#0a7d4f" });
  assert.deepEqual(styles(applyAccent), { "--accent": "#0a7d4f", "--accent-ink": "#ffffff", "--accent-edge": "var(--axis)" });
});

test("accent: with none set, the stylesheet's own colors are left alone", async () => {
  assert.deepEqual(styles((await siteWith({ accent: "" })).applyAccent), {});
});

test("accent: anything but a whole six-digit color is ignored", async () => {
  for (const accent of ["#fa0", "0a7d4f", "#0a7d4", "#0a7d4f0", "#0a7d4g", "red", "#0a7d4f;color:red", " #0a7d4f"]) {
    assert.deepEqual(styles((await siteWith({ accent })).applyAccent), {}, `accent ${JSON.stringify(accent)}`);
  }
});

test("button text: the closest call between white and black goes to the clearer one", () => {
  // Contrast with white and black: 4.61 and 4.56 on #757575, 4.54 and 4.62 on #767676.
  assert.equal(inkOn("#757575"), "#ffffff", "#757575");
  assert.equal(inkOn("#767676"), "#000000", "#767676");
});

test("button text: green counts as brighter than red, and red than blue", () => {
  for (const [color, ink] of [["#00bb00", "#000000"], ["#bb0000", "#ffffff"], ["#ff0000", "#000000"], ["#0000ff", "#ffffff"]] as const) {
    assert.equal(inkOn(color), ink, color);
  }
});
