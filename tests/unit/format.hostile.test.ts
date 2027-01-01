// Broken, extreme and malicious input for the number formats and the site's own settings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { axisTicks, dateTime, fileStamp, gaugePosition, ms, refusalText, speed } from "../../web/format.ts";
import { inkOn } from "../../web/site.ts";

/** The same "random" numbers every time (mulberry32). */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** Numbers of every size from 10^low to 10^high. */
function sizes(seed: number, low: number, high: number, count = 3000): number[] {
  const next = seeded(seed);
  return Array.from({ length: count }, () => 10 ** (low + next() * (high - low)));
}
const unformat = (s: string) => Number(s.replaceAll(",", ""));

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

// ---- speed ----

test("speed: the most a link can claim is still grouped, whole and readable", () => {
  assert.deepEqual([1_000_000, 999_999.99, 999.5].map(speed), ["1,000,000", "1,000,000", "1,000"]);
});

test("speed: nothing at all, and the least a link can hold, keep two decimals", () => {
  assert.deepEqual([0, 0.01, 0.05].map(speed), ["0.00", "0.01", "0.05"]);
});

test("speed: a hair under 100 never reads 100.0", () => {
  assert.deepEqual([99.9499, 99.95, 99.99, 100].map(speed), ["99.9", "100", "100", "100"]);
});

test("speed: an absurd number is written out, not in powers of ten", () => {
  assert.equal(speed(1e21), "1,000,000,000,000,000,000,000");
});

test("speed: what is shown is within half of its last digit, at any size", () => {
  for (const v of sizes(1, -3, 6)) {
    const half = v < 1 ? 0.005 : v < 99.95 ? 0.05 : 0.5;
    assert.ok(Math.abs(unformat(speed(v)) - v) <= half * 1.000001, `${v} shown as ${speed(v)}`);
  }
});

test("speed: a faster connection never shows a lower number", () => {
  const all = [...sizes(2, -3, 6), 0.995, 0.9999, 1, 99.94, 99.95, 100, 999.5, 1000].sort((a, b) => a - b);
  for (let i = 1; i < all.length; i++) {
    const [a, b] = [all[i - 1]!, all[i]!];
    assert.ok(unformat(speed(a)) <= unformat(speed(b)), `${a} shows ${speed(a)}, but ${b} shows ${speed(b)}`);
  }
});

// ---- ms ----

test("ms: a hair under 10 never reads 10.0", () => {
  assert.deepEqual([9.94, 9.9499, 9.95, 9.999, 10].map(ms), ["9.9", "9.9", "10", "10", "10"]);
});

test("ms: no jitter, and next to none, read as 0.0 and not as an exponent", () => {
  assert.deepEqual([0, 1e-7, 0.04].map(ms), ["0.0", "0.0", "0.0"]);
});

test("ms: the longest ping a link can claim is grouped", () => {
  assert.deepEqual([999.5, 99_999.5, 100_000].map(ms), ["1,000", "100,000", "100,000"]);
});

test("ms: what is shown is within half of its last digit, at any size", () => {
  for (const v of sizes(4, -3, 5)) {
    assert.ok(Math.abs(unformat(ms(v)) - v) <= (v < 9.95 ? 0.05 : 0.5) * 1.000001, `${v} shown as ${ms(v)}`);
  }
});

// ---- the gauge ----

test("gauge: every printed stop is an even step along the dial", () => {
  const stops = [0, 5, 10, 50, 100, 250, 500, 1000, 2500];
  assert.deepEqual(stops.map(gaugePosition), stops.map((_, i) => i / 8));
});

test("gauge: endless speeds stay on the dial", () => {
  assert.deepEqual([-Infinity, -1e308, 2500.01, 1e308, Infinity].map(gaugePosition), [0, 0, 1, 1, 1]);
});

test("gauge: reading the dial between two stops gives the speed back", () => {
  const stops = [0, 5, 10, 50, 100, 250, 500, 1000, 2500];
  const next = seeded(7);
  for (let i = 0; i < 2000; i++) {
    const v = next() * 2499;
    const at = gaugePosition(v) * 8;
    const from = Math.floor(at);
    const read = stops[from]! + (at - from) * (stops[from + 1]! - stops[from]!);
    assert.ok(Math.abs(read - v) < 1e-6, `${v} reads as ${read}`);
  }
});

// ---- chart axes ----

test("axis: a chart with no tests, or impossible ones, still has an axis", () => {
  for (const max of [Math.max(), -5, -0]) assert.deepEqual(axisTicks(max), [0, 1], `${max}`);
});

test("axis: the fastest and slowest speeds a link can hold", () => {
  assert.deepEqual(axisTicks(1_000_000), [0, 250_000, 500_000, 750_000, 1_000_000]);
  assert.deepEqual(axisTicks(0.01), [0, 0.0025, 0.005, 0.0075, 0.01]);
});

test("axis: exact powers of ten don't slip to the next step", () => {
  for (let p = -3; p <= 9; p++) {
    assert.deepEqual(axisTicks(Number(`4e${p}`)), [0, 1, 2, 3, 4].map((n) => Number(`${n}e${p}`)), `4e${p}`);
  }
});

test("axis: rounding noise in the maximum doesn't add an empty step", () => {
  assert.deepEqual(axisTicks(0.1 + 0.2), [0, 0.1, 0.2, 0.3]);
  assert.deepEqual(axisTicks(100.00000000000001), [0, 25, 50, 75, 100]);
  assert.deepEqual(axisTicks(300.00000000000006), [0, 100, 200, 300]);
});

test("axis: the top covers the data without squashing it", () => {
  for (const max of sizes(8, -2, 7)) {
    const top = axisTicks(max).at(-1)!;
    // A twentieth of a percent is far less than a pixel.
    assert.ok(top >= max * 0.9995 && top <= max * 1.5, `${max} gets an axis up to ${top}`);
  }
});

test("axis: steps are 1, 2, 2.5 or 5 times a power of ten, and labels have no rounding noise", () => {
  for (const max of sizes(10, -2, 7)) {
    const ticks = axisTicks(max);
    const [digits, power] = ticks[1]!.toExponential().split("e") as [string, string];
    assert.ok(["1", "2", "2.5", "5"].includes(digits), `${max} gets steps of ${ticks[1]}`);
    // Whole tenths of a step are exact in text, so this is what each label must be.
    const want = ticks.map((_, i) => Number(`${i * Number(digits) * 10}e${Number(power) - 1}`));
    assert.deepEqual(ticks, want, `${max}`);
  }
});

// ---- dates ----

test("file name: uses the visitor's own day, even when it is already next year there", () => {
  const at = Date.UTC(2026, 11, 31, 12, 0);
  assert.equal(inZone("Pacific/Kiritimati", () => fileStamp(at)), "2027-01-01-0200");
  assert.equal(inZone("Pacific/Pago_Pago", () => fileStamp(at)), "2026-12-31-0100");
});

test("file name: a zone 45 minutes off, at a time where every part needs a zero", () => {
  assert.equal(inZone("Asia/Kathmandu", () => fileStamp(Date.UTC(2026, 1, 2, 19, 20))), "2026-02-03-0105");
});

test("file name: a link dated zero, seen from west of Greenwich", () => {
  assert.equal(inZone("America/New_York", () => fileStamp(0)), "1969-12-31-1900");
});

test("file name: any date a link can hold gives a safe name that sorts by time", () => {
  const next = seeded(11);
  const times = Array.from({ length: 2000 }, () => Math.floor(next() * 36 ** 9)).concat(0, 36 ** 9 - 1).sort((a, b) => a - b);
  inZone("UTC", () => {
    let last = "";
    for (const at of times) {
      const name = fileStamp(at);
      const [day, time] = new Date(at).toISOString().split("T") as [string, string];
      assert.equal(name, `${day}-${time.slice(0, 2)}${time.slice(3, 5)}`, `${at}`);
      assert.ok(name >= last, `${name} sorts before ${last}`);
      last = name;
    }
  });
});

test("date: a damaged time says so instead of breaking the page", () => {
  for (const at of [NaN, Infinity, 8.64e15 + 1]) assert.equal(dateTime(at), "Invalid Date", `${at}`);
});

// ---- a visitor whose language writes numbers differently ----

const abroad = (locale: string, code: string): unknown =>
  JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import * as f from ${JSON.stringify(new URL("../../web/format.ts", import.meta.url).href)};
    console.log(JSON.stringify(${code}));`], { encoding: "utf8", env: { ...process.env, LC_ALL: locale, LANG: locale, TZ: "UTC" } }));

test("abroad: numbers match the English text around them, whatever the visitor's language", () => {
  const got = abroad("de_DE.UTF-8", `[f.speed(1434.9), f.speed(9.44), f.ms(1234), f.fileStamp(0)]`);
  assert.deepEqual(got, ["1,435", "9.4", "1,234", "1970-01-01-0000"]);
});

test("abroad: dates follow the visitor's language", () => {
  assert.match(abroad("de_DE.UTF-8", `f.dateTime(Date.UTC(2026, 11, 28, 21, 30))`) as string, /^28\.12\.2026\D+21:30$/);
});

// ---- refusals ----

const GENERIC = "The server can't run a test right now. Try again in about 5 minutes.";

test("refusal: a reason this page doesn't know is never shown, whatever it holds", () => {
  for (const reason of ["", "<img src=x onerror=alert(1)>", "Pay at evil.example", "\u202Eylruoh", "x".repeat(100_000)]) {
    assert.equal(refusalText({ reason, retryAfter: 300 }), GENERIC, JSON.stringify(reason.slice(0, 40)));
  }
});

test("refusal: reasons named after parts of every object are just unknown", () => {
  for (const reason of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    assert.equal(refusalText({ reason, retryAfter: 300 }), GENERIC, reason);
  }
});

test("refusal: a broken wait doesn't leak into messages that don't need one", () => {
  for (const retryAfter of [NaN, Infinity, -1, 1e300]) {
    assert.equal(refusalText({ reason: "busy", retryAfter }),
      "This server is busy with other tests, and squeezing yours in would give a wrong result. Try again in a minute.", `${retryAfter}`);
    assert.equal(refusalText({ reason: "client_busy", retryAfter }),
      "Your network is already running several tests here, and they'd slow each other down. Try again when they finish.", `${retryAfter}`);
  }
});

const hourly = (wait: string) => `Your network has run a lot of tests recently. You can run another in about ${wait}.`;

test("refusal: seconds and fractions round up to a whole minute, never to none", () => {
  for (const retryAfter of [0.001, 1, 59.9]) assert.equal(refusalText({ reason: "hourly", retryAfter }), hourly("1 minute"), `${retryAfter}`);
});

test("refusal: minutes turn into hours without 60 minutes or 1 hours", () => {
  const cases: [number, string][] = [[3540, "59 minutes"], [3541, "1 hour"], [5340, "1 hour"], [5341, "2 hours"], [86_400, "24 hours"]];
  for (const [retryAfter, wait] of cases) assert.equal(refusalText({ reason: "hourly", retryAfter }), hourly(wait), `${retryAfter}`);
});

test("refusal: the wait it names is close to the real one, and grows with it", () => {
  let last = 0;
  for (const retryAfter of sizes(12, Math.log10(60), 6).sort((a, b) => a - b)) {
    const text = refusalText({ reason: "daily", retryAfter });
    const m = /^This site has reached its data limit for today\. It resets in about (\d+) (minute|hour)s?\.$/.exec(text);
    assert.ok(m, `${retryAfter}: ${text}`);
    const says = Number(m[1]) * (m[2] === "hour" ? 3600 : 60);
    // Rounded up to a minute, and then, from an hour, to the nearest hour.
    assert.ok(Math.abs(says - retryAfter) <= (m[2] === "hour" ? 1860 : 60), `${retryAfter} s: ${text}`);
    assert.ok(says >= last, `${retryAfter} s says less than a shorter wait: ${text}`);
    last = says;
  }
});

// ---- how the site is set up ----

let copies = 0;
/** A fresh copy of site.ts on a page with these tags; none at all without `tags`. */
async function siteWith(tags?: Record<string, string>): Promise<typeof import("../../web/site.ts")> {
  const before = Object.getOwnPropertyDescriptor(globalThis, "document");
  const querySelector = (selector: string) => {
    const name = /^meta\[name="([^"]+)"\]$/.exec(selector)?.[1];
    return name !== undefined && tags && Object.hasOwn(tags, name) ? { content: tags[name] } : null;
  };
  if (tags) Object.defineProperty(globalThis, "document", { value: { querySelector }, configurable: true });
  else delete (globalThis as { document?: unknown }).document;
  try {
    return await import(`../../web/site.ts?hostile=${copies++}`);
  } finally {
    if (before) Object.defineProperty(globalThis, "document", before);
    else delete (globalThis as { document?: unknown }).document;
  }
}
/** What applyAccent sets on a page with this accent. */
async function styled(accent: string): Promise<Record<string, string>> {
  const set: Record<string, string> = {};
  const { applyAccent } = await siteWith({ accent });
  applyAccent({ setProperty: (k: string, v: string) => { set[k] = v; } } as unknown as CSSStyleDeclaration);
  return set;
}
const USUAL = { name: "Speed test", accent: "", busyPing: true, limits: { download: 0, upload: 0 }, log: "", linkDays: 0, homes: false, longTest: false, shortcut: "" };

test("site: works in a worker, where there is no page to read", async () => {
  assert.deepEqual((await siteWith()).site, USUAL);
});

test("site: a page that lost its tags gets the usual look", async () => {
  assert.deepEqual((await siteWith({})).site, USUAL);
});

test("site: an empty name falls back to the usual one", async () => {
  assert.equal((await siteWith({ "application-name": "" })).site.name, "Speed test");
});

test("site: a name full of markup and emoji is kept as plain text, unchanged", async () => {
  const name = `</title><script>alert("1")</script> & Joe's 👩‍👩‍👧`;
  assert.deepEqual((await siteWith({ "application-name": name, accent: "", "busy-ping": "show" })).site, { ...USUAL, name });
});

test("site: only the exact word hides busy ping; a damaged setting leaves it shown", async () => {
  assert.equal((await siteWith({ "busy-ping": "hide" })).site.busyPing, false);
  for (const v of ["", "show", "hidden", "false", "hide;"]) assert.equal((await siteWith({ "busy-ping": v })).site.busyPing, true, JSON.stringify(v));
});

test("accent: a good color sets the button, its text and its edge, and nothing else", async () => {
  assert.deepEqual(await styled("#ffd400"), { "--accent": "#ffd400", "--accent-ink": "#000000", "--accent-edge": "var(--axis)" });
  assert.deepEqual(await styled("#000080"), { "--accent": "#000080", "--accent-ink": "#ffffff", "--accent-edge": "var(--axis)" });
});

const BAD_ACCENTS: Record<string, string[]> = {
  "CSS after a good color": ["#0a7d4f;background:url(//evil.example)", "#0a7d4f}", "#0a7d4f "],
  "CSS before a good color": ["url(//evil.example)#0a7d4f", " #0a7d4f"],
  "a good color on one line of several": ["#0a7d4f\n", "#0a7d4f\n}body{display:none}", "x\n#0a7d4f"],
  "a color of the wrong length": ["", "#", "#fff", "#0a7d4", "#0a7d4f80"],
  "digits that aren't hex, or only look like it": ["#gggggg", "#0a7d4g", "#００７７ff", "#0a7d4\u0435", "0a7d4ff"],
};
for (const [what, accents] of Object.entries(BAD_ACCENTS)) {
  test(`accent: ${what} leaves the usual look alone`, async () => {
    for (const accent of accents) assert.deepEqual(await styled(accent), {}, JSON.stringify(accent));
  });
}

// ---- text on the accent ----

/** Contrast of a color with black or white, from the WCAG definition. */
function contrast(rgb: number[], ink: string): number {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return ink === "#ffffff" ? 1.05 / (light + 0.05) : (light + 0.05) / 0.05;
}
const hex = (rgb: number[]) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

test("ink: text on any color at all meets the 4.5 to 1 needed to read it", () => {
  const next = seeded(13);
  for (let i = 0; i < 5000; i++) {
    const rgb = [0, 0, 0].map(() => Math.floor(next() * 256));
    const ink = inkOn(hex(rgb));
    assert.ok(contrast(rgb, ink) >= 4.5, `${ink} on ${hex(rgb)} is only ${contrast(rgb, ink)}`);
  }
});

test("ink: greys change from white to black text once, at the exact middle", () => {
  for (let v = 0; v < 256; v++) assert.equal(inkOn(hex([v, v, v])), v <= 0x75 ? "#ffffff" : "#000000", hex([v, v, v]));
});
