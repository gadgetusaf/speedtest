// "When it's slow" and the report for a provider, given damaged, hostile and extreme data.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, found, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const DAY = 24 * HOUR;
/** The page's clock stands still here: a Monday noon. */
const NOW = Date.UTC(2026, 5, 15, 12);
const TIMES = "section[aria-labelledby=times]";
const REPORT = `${TIMES} article`;
const MAKE = "Make a report for your provider";
const WEEK = "7", EVER = "0";

/** A page with a fixed clock, time zone and language. */
async function visit(o: PageOptions = {}): Promise<Page> {
  const p = await b.page({ ...o, before: `Date.now = () => ${NOW} + window.__skew; ${o.before ?? ""}` });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.reload();
  return p;
}
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
const says = async (p: Page, selector: string) => plain(await p.text(selector));
const period = (p: Page, days: string) => p.fill(`${TIMES} select:has(option[value="7"])`, days);
const choose = (p: Page, name: string) => p.fill(`${TIMES} select:not(:has(option[value="7"]))`, name);
/** The choices under "Tests to use"; null if the page doesn't ask. */
const choices = (p: Page) => p.eval((s) => {
  const label = [...document.querySelectorAll(`${s} label`)].find((l) => l.textContent!.trim().startsWith("Tests to use"));
  return label ? [...label.querySelectorAll("option")].map((o) => o.textContent) : null;
}, TIMES);
/** Rows of the table whose first heading is this, also if it's folded away. */
const table = (p: Page, heading: string, inside = TIMES): Promise<string[][] | null> => p.eval((heading, inside) => {
  const t = [...document.querySelectorAll(`${inside} table`)].find((t) => t.querySelector("th")!.textContent!.trim() === heading);
  return t ? [...t.querySelectorAll("tbody tr")].map((r) => [...r.children].map((c) => c.textContent!.replace(/\s+/g, " ").trim())) : null;
}, heading, inside);
const printable = (p: Page) => p.eval((s) => ![...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.textContent!.trim() === "Print or save as PDF")!.disabled, TIMES);
/** Another tab saved this. */
const elsewhere = async (p: Page, key: string, value: string) => {
  await p.eval((k, v) => { localStorage.setItem(k, v); dispatchEvent(new StorageEvent("storage", { key: k })); }, key, value);
  await p.settle();
};
/** A saved test written by hand, so that it can be wrong. */
const raw = (at: number, down: unknown, up: unknown, name?: string) => `1_${at.toString(36)}_${down}_${up}_12,11,17,1,0,20_n_n${name === undefined ? "" : `_${name}`}`;

interface Chart { ticks: { label: string; y: number }[]; bars: { x: number; width: number; top: number; height: number; d: string }[]; width: number; height: number }
const chart = (p: Page, label: string, inside = TIMES): Promise<Chart | null> => p.eval((label, inside) => {
  const svg = document.querySelector<SVGSVGElement>(`${inside} svg[aria-label^="${label}"]`);
  if (!svg) return null;
  const lines = [...svg.querySelectorAll("line")];
  const texts = [...svg.querySelectorAll("text")];
  return {
    ticks: lines.map((l, i) => ({ label: texts[i]!.textContent!, y: +l.getAttribute("y1")! })),
    bars: [...svg.querySelectorAll("path")].map((e) => { const r = e.getBBox(); return { x: r.x + r.width / 2, width: r.width, top: r.y, height: r.height, d: e.getAttribute("d")! }; }),
    width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height,
  };
}, label, inside);
const HOURS = "Typical download speed for each hour", MONTHS = "Typical download and upload speed for each month";

/** The same numbers every run. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const middle = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return (s[Math.floor((n - 1) / 2)]! + s[Math.ceil((n - 1) / 2)]!) / 2; };
/** What is shown is the number, rounded to the digits shown. */
function near(shown: string, exact: number, where: string) {
  assert.match(shown, /^[\d,]+(\.\d+)?$/, where);
  const digits = shown.split(".")[1]?.length ?? 0;
  assert.ok(Math.abs(+shown.replaceAll(",", "") - exact) <= 0.5 * 10 ** -digits + 1e-9 * exact, `${where}: shows ${shown} for ${exact}`);
}

test("names full of markup are shown as they are, and make no elements", async () => {
  const names = ["<img src=x onerror=hit=1>", "</option></select><i id=hit>", "<script>hit=1</script>", "{@html hit}", "&lt;b&gt; &amp;", `" autofocus onfocus="hit=1`].map((n) => n.slice(0, 30));
  const es = names.flatMap((n, i) => Array.from({ length: i ? 1 : 2 }, (_, j) => entry(NOW - (i * 10 + j + 1) * HOUR, {}, n)));
  const p = await visit({ storage: { "speedtest.history": history(es) } });
  assert.deepEqual(await choices(p), ["All", ...names.toSorted()]);
  assert.ok((await says(p, TIMES)).includes(`For tests named “${names[0]}”, as you have most of those.`));
  await p.click(MAKE);
  assert.ok((await says(p, REPORT)).includes(`Includes tests named ${names.map((n) => `“${n}”`).join(", ")}, so differences may come from the place, not the time.`), await says(p, REPORT));
  for (const n of names) {
    await choose(p, n);
    assert.ok((await says(p, REPORT)).includes(`${n === names[0] ? "2 tests" : "1 test"} named “${n}”, `), n);
  }
  assert.deepEqual(await p.eval((s) => [(window as any).hit === undefined, document.querySelectorAll(`#hit, ${s} :is(img, script, i[id])`).length], TIMES), [true, 0]);
  await p.close();
});

test("names that mean something to the program are only names", async () => {
  const names = ["All", "undefined", "__proto__", "constructor", "0", "null"];
  // As many tests as its place in the list, and one without a name.
  const es = [entry(NOW - 100 * HOUR), ...names.flatMap((n, i) => Array.from({ length: i + 1 }, (_, j) => entry(NOW - (i * 10 + j + 1) * HOUR, {}, n)))];
  const p = await visit({ storage: { "speedtest.history": history(es) } });
  await p.click(MAKE);
  assert.match(await says(p, REPORT), /^Internet speed report 22 tests, /);
  for (const [i, n] of names.entries()) {
    // Picked by its place: the first choice is the page's own "All".
    await p.eval((s, n) => {
      const e = document.querySelector<HTMLSelectElement>(`${s} select`)!;
      e.selectedIndex = [...e.options].findLastIndex((o) => o.text === n);
      e.dispatchEvent(new Event("change", { bubbles: true }));
    }, TIMES, n);
    await p.settle();
    const text = await says(p, REPORT);
    assert.ok(text.startsWith(`Internet speed report ${i + 1} ${i ? "tests" : "test"} named “${n}”, `), `${n}: ${text.slice(0, 90)}`);
    assert.ok(!text.includes("Includes tests named"), n);
  }
  await p.close();
});

test("a test with a damaged name counts, but offers no name", async () => {
  const bad = ["%", "%E0%A4%A", "%ED%A0%BD", "%20%C2%A0%0A", ""];
  const p = await visit({ storage: { "speedtest.history": bad.map((n, i) => raw(NOW - (i + 1) * HOUR, 100, 10, n)) } });
  assert.equal(await choices(p), null);
  await p.click(MAKE);
  assert.match(await says(p, REPORT), /^Internet speed report 5 tests, Jun 15, 2026, 7:00 AM to Jun 15, 2026, 11:00 AM \(UTC\)\. Mbps/);
  // One far too long is cut between characters.
  await elsewhere(p, "speedtest.history", JSON.stringify([raw(NOW - HOUR, 100, 10, encodeURIComponent("🏠".repeat(5000)))]));
  assert.deepEqual(await choices(p), ["All", "🏠".repeat(30)]);
  await p.close();
});

test("tests that measured nothing give zeros, not nonsense", async () => {
  const zero = { median: 0, min: 0, max: 0, jitter: 0, spikes: 0, count: 1 };
  // Two parts of the day in two months, so that every comparison has a go.
  const es = [0, 31].flatMap((m) => Array.from({ length: 24 }, (_, i) => entry(NOW - (m + (i >> 1)) * DAY - (i % 2) * 6 * HOUR, { download: 0, upload: 0, ping: zero })));
  const p = await visit({ storage: { "speedtest.history": history(es), "speedtest.plan": { download: 100, upload: 0 } } });
  await p.click(MAKE);
  await period(p, EVER);
  assert.deepEqual(await table(p, "Mbps", REPORT), [["Download", "100", "0.00 (0%)", "0.00", "48 of 48"], ["Upload", "–", "0.00", "0.00", "–"]]);
  const text = await says(p, TIMES);
  assert.ok(text.includes("Typical ping: 0.0 ms."), text);
  assert.ok(text.includes("No slow time of day stands out. Download is about the same. Upload is about the same. Compared: mornings, afternoons."), text);
  assert.ok(text.includes("No clear change from May to June."), text);
  assert.doesNotMatch(text, /NaN|Infinity|undefined|null/);
  for (const [name, bars] of [[HOURS, 2], [MONTHS, 4]] as const) {
    const c = (await chart(p, name))!;
    assert.deepEqual(c.ticks.map((t) => t.label), ["0", "1"], name);
    assert.equal(c.bars.length, bars, name);
    for (const x of c.bars) { assert.doesNotMatch(x.d, /NaN|Infinity/, name); assert.equal(x.height, 0, name); }
  }
  await p.close();
});

test("the largest numbers that can be saved still fit the charts and the report", async () => {
  const slow = { median: 100_000, min: 100_000, max: 100_000, jitter: 0, spikes: 0, count: 1 };
  const p = await visit({ width: 320, storage: {
    "speedtest.history": history([entry(NOW - HOUR, { download: 1e6, upload: 1e6, ping: slow }), entry(NOW - 31 * DAY - HOUR, { download: 1e6, upload: 0.01, ping: slow })]),
    "speedtest.plan": { download: 1e6, upload: 1e6 },
  } });
  await p.click(MAKE);
  assert.deepEqual(await table(p, "Mbps", REPORT), [["Download", "1,000,000", "1,000,000 (100%)", "1,000,000", "0 of 1"], ["Upload", "1,000,000", "1,000,000 (100%)", "1,000,000", "0 of 1"]]);
  assert.ok((await says(p, REPORT)).includes("Typical ping: 100,000 ms."));
  for (const name of [HOURS, MONTHS]) {
    const c = (await chart(p, name))!;
    assert.deepEqual(c.ticks.map((t) => t.label), ["0", "250K", "500K", "750K", "1000K"], name);
    assert.ok(Math.abs(Math.min(...c.bars.map((x) => x.top)) - c.ticks.at(-1)!.y) < 0.01, `${name}: the highest bar ends at the top line`);
  }
  assert.deepEqual(await table(p, "Month"), [["May 26", "1,000,000", "0.01", "1"], ["Jun 26", "1,000,000", "1,000,000", "1"]]);
  await p.close();
});

test("a plan that makes no sense is left out of the report, one direction at a time", async () => {
  const p = await visit({ storage: { "speedtest.history": history([entry(NOW - HOUR, { download: 50, upload: 30 })]) } });
  const hint = "Enter your plan's speeds under “All the numbers” to include them.";
  for (const [saved, down, up] of [
    ['{"download":"500","upload":40}', "–", "40.0"], ['{"download":100,"upload":-40}', "100", "–"], ['{"download":1e999,"upload":[40]}', "–", "–"],
    ['{"download":1000001,"upload":true}', "–", "–"], ["[500,40]", "–", "–"], ['"500"', "–", "–"], ['{"download":500,"upl', "–", "–"],
  ] as const) {
    await p.eval((v) => localStorage.setItem("speedtest.plan", v), saved);
    await p.reload();
    await p.click(MAKE);
    const rows = (await table(p, "Mbps", REPORT))!;
    const want = (name: string, plan: string, got: number) =>
      [name, plan, `${got}.0${plan === "–" ? "" : ` (${Math.round((got / +plan) * 100)}%)`}`, `${got}.0`, plan === "–" ? "–" : got / +plan < 0.7 ? "1 of 1" : "0 of 1"];
    assert.deepEqual(rows, [want("Download", down, 50), want("Upload", up, 30)], saved);
    assert.equal((await says(p, REPORT)).includes(hint), down === "–" && up === "–", saved);
  }
  await p.close();
});

test("junk among the marks of busy tests leaves out only real tests", async () => {
  const es = [1, 2, 3, 4].map((h) => entry(NOW - h * HOUR, { download: h * 100 }, h === 1 ? "Desk" : "Attic"));
  const at = es.map((e) => e.at);
  const p = await visit({ storage: { "speedtest.history": history(es), "speedtest.crowded": [at[0], at[0], `${at[1]}`, at[2]! + 0.5, -at[2]!, null, [at[2]], { at: at[3] }, NOW + DAY, true] } });
  assert.ok((await says(p, TIMES)).includes("1 test made while others were testing is left out here."), await says(p, TIMES));
  assert.deepEqual((await table(p, "Hour"))!.map((r) => r[1]), ["400", "300", "200"]);
  // The report keeps the test, and says so.
  await p.click(MAKE);
  const text = await says(p, REPORT);
  assert.ok(text.includes("4 tests, ") && text.includes("1 of 4 ran while others were testing on the same server"), text);
  // It was a test at the desk, so the attic's are all there.
  await choose(p, "Attic");
  assert.ok(!(await says(p, TIMES)).includes("others were testing"), await says(p, TIMES));
  await p.close();
});

test("with every test marked as busy, there is nothing to draw but still a report", async () => {
  const es = [1, 2, 3].map((d) => entry(NOW - d * 20 * DAY, {}, "Desk"));
  const p = await visit({ storage: { "speedtest.history": history(es), "speedtest.crowded": es.map((e) => e.at) } });
  assert.equal(await chart(p, HOURS), null);
  assert.equal(await chart(p, MONTHS), null);
  const text = await says(p, TIMES);
  assert.ok(text.includes("3 tests made while others were testing are left out here."), text);
  assert.ok(!text.includes("as you have most of those"), text);
  await p.click(MAKE);
  await period(p, EVER);
  assert.ok((await says(p, REPORT)).includes("3 of 3 ran while others were testing"));
  assert.equal((await table(p, "Time", REPORT))!.length, 3);
  const c = (await chart(p, HOURS, REPORT))!;
  assert.deepEqual([c.bars.length, c.ticks.map((t) => t.label)], [0, ["0", "1"]]);
  await p.close();
});

for (const [how, before, had] of [
  ["blocked", `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("no", "SecurityError"); } });`, 0],
  ["full", `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };`, 1],
] as const) {
  test(`with storage ${how}, a new test is still in the report`, async () => {
    const p = await visit({ storage: { "speedtest.history": history([entry(NOW - HOUR, { download: 100 })]) }, before });
    assert.equal(await p.count(TIMES), had, "the row is there only if there is a test");
    await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
    await p.tell("engine", { type: "done", result: result({ download: 300 }) });
    await p.until((s) => document.querySelector(s), TIMES);
    // Blocked storage also forgets which rows were open.
    await p.eval(() => { for (const d of document.querySelectorAll<HTMLDetailsElement>("details.layer")) d.open = true; });
    await p.eval((s) => { const d = document.querySelector<HTMLDetailsElement>(`${s} details`)!; if (!d.open) d.querySelector("summary")!.click(); }, TIMES);
    await p.click(MAKE);
    assert.ok((await says(p, REPORT)).startsWith(`Internet speed report ${had ? "2 tests" : "1 test"}, `), await says(p, REPORT));
    assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[1]), had ? ["100", "300"] : ["300"]);
    await p.close();
  });
}

test("tests from the first and the last moment that can be saved are dated", async () => {
  const last = 36 ** 9 - 1; // in the year 5188
  const p = await visit({ storage: { "speedtest.history": history([entry(0, { download: 10 }), entry(last, { download: 20 })]) } });
  assert.deepEqual(await table(p, "Month"), [["Jan 70", "10.0", "41.0", "1"], ["Apr 88", "20.0", "41.0", "1"]]);
  await p.click(MAKE);
  // Neither is in the last week: one is long ago, the other hasn't been yet.
  await period(p, WEEK);
  assert.equal(await says(p, REPORT), "Internet speed report No tests in this period.");
  assert.equal(await printable(p), false);
  await period(p, EVER);
  assert.match(await says(p, REPORT), /^Internet speed report 2 tests, Jan 1, 1970, 12:00 AM to Apr \d+, 5188, \d+:\d+ [AP]M \(UTC\)\./);
  assert.equal(await printable(p), true);
  await p.close();
});

test("the report's dates run forward after the clock was set back", async () => {
  // This test was saved while the clock was a year ahead.
  const p = await visit({ storage: { "speedtest.history": history([entry(NOW + 365 * DAY)]) } });
  await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
  await p.tell("engine", { type: "done", result: result() });
  await p.until(() => document.querySelectorAll("[data-at]").length === 2);
  await p.click(MAKE);
  await period(p, EVER);
  const text = await says(p, REPORT);
  assert.ok(text.includes("2 tests, Jun 15, 2026, 12:00 PM to Jun 15, 2027, 12:00 PM (UTC)."), text);
  await p.close();
});

const watch = (start: number, drops: object[], more = {}) => ({ start, end: start + HOUR, pings: 1800, usual: 12, paused: 0, drops, ...more }) as any;
const drop = (start: number, s: number, more = {}) => ({ kind: "dropout", start, end: start + s * 1000, ...more });

test("dropouts dated after today aren't in the last 7 days", async () => {
  const later = NOW + 365 * DAY;
  const p = await visit({ storage: {
    "speedtest.history": history([entry(NOW - HOUR), entry(later)]),
    "speedtest.watches": watches([watch(later, [drop(later + 60_000, 90)]), watch(NOW - 2 * HOUR, [drop(NOW - 1.5 * HOUR, 30)])]),
  } });
  await p.click(MAKE);
  await period(p, WEEK);
  assert.deepEqual(await table(p, "Time", REPORT), [["Jun 15, 2026, 11:00 AM", "480", "41.0", "12"]]);
  assert.deepEqual(await table(p, "Longest dropouts", REPORT), [["Jun 15, 2026, 10:30 AM", "30 s"]]);
  await p.close();
});

test("outages dated after today aren't in the last 7 days", async () => {
  const later = NOW + 365 * DAY;
  const hour = (at: number) => ({ at, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 2, internetPing: 12 });
  const p = await visit({ storage: {
    "speedtest.finder": found({ id: "a", made: NOW, outages: [{ start: NOW - 3 * HOUR, end: NOW - 3 * HOUR + 20_000, fault: "line" }, { start: later, end: later + 40_000, fault: "line" }], hours: [hour(NOW - 3 * HOUR), hour(later)] }),
  } });
  await p.click(MAKE);
  await period(p, WEEK);
  const rows = await table(p, "Longest outages", REPORT);
  await p.close();
  assert.deepEqual(rows, [["Jun 15, 2026, 9:00 AM", "Modem, line or provider", "20 s"]]);
});

test("two watches that saw the same dropout don't upset the report", async () => {
  const same = NOW - 5 * HOUR;
  const p = await visit({ storage: {
    "speedtest.history": history([entry(NOW - HOUR)]),
    "speedtest.watches": watches([watch(same - 60_000, [drop(same, 40)]), watch(same - 120_000, [drop(same, 50)]), watch(NOW - 60 * DAY, [drop(NOW - 60 * DAY + 1000, 45)])]),
  } });
  await p.click(MAKE);
  assert.equal(await p.count(REPORT), 1, "the report opens");
  const both = [["Jun 15, 2026, 7:00 AM", "50 s"], ["Jun 15, 2026, 7:00 AM", "40 s"]];
  for (const [days, rows] of [[WEEK, both], [EVER, [both[0], ["Apr 16, 2026, 12:00 PM", "45 s"], both[1]]], [WEEK, both]] as const) {
    await period(p, days);
    assert.deepEqual(await table(p, "Longest dropouts", REPORT), rows, `period ${days}`);
  }
  await p.close();
});

test("only outages that make sense reach the provider, and an older finder's file claims no more than it knows", async () => {
  const at = NOW - 10 * HOUR;
  const o = (i: number, more: object) => ({ start: at + i * 600_000, end: at + i * 600_000 + (i + 1) * 1000, fault: "line", ...more }) as any;
  const p = await visit({ storage: { "speedtest.finder": found({
    id: "old-1", made: NOW,
    outages: [
      o(9, {}), o(10, { fault: "outside" }), o(11, { fault: "outside", vpn: true }), o(12, { fault: "home" }), o(13, { fault: "toString" }), o(14, { fault: "<b>line</b>" }),
      o(15, { end: at }), o(16, { start: `${at}` }), o(17, { end: null }), o(18, { start: -1 }), o(19, { fault: "beyond" }), null as any,
    ],
    // No steps, as before finders sent them; the second and third are damaged.
    hours: [{ watched: HOUR }, { watched: 3 * HOUR }, { watched: HOUR, lost: 2000 }].map((h, i) => ({ at: at + i * HOUR, rounds: 1800, lost: 900, router: 1800, provider: 1800, vpn: 0, routerPing: 2, internetPing: 12, ...h })),
  }) } });
  await p.click(MAKE);
  assert.equal(await says(p, `${REPORT} p:nth-of-type(2)`), "A program on a computer at home checked the connection every 2 seconds for 1 h. It found 3 outages, 41 s in total, in which the home router still answered but the internet didn't. For 1 more, 12 s in total, it couldn't tell where the problem was.");
  assert.deepEqual((await table(p, "Longest outages", REPORT))!.map((r) => r.slice(1)), [["Provider's network or beyond", "20 s"], ["After your router", "11 s"], ["Modem, line or provider", "10 s"]]);
  assert.doesNotMatch(await says(p, REPORT), /pings/, "nothing about lost or slow pings");
  assert.equal(await printable(p), true);
  await p.close();
});

test("the open report survives another tab wrecking the saved tests, and their return", async () => {
  const good = history([0, 1, 2].flatMap((m) => [entry(NOW - m * 31 * DAY - HOUR, {}, "Desk"), entry(NOW - m * 31 * DAY - 2 * HOUR)]));
  const p = await visit({ storage: { "speedtest.history": good } });
  await choose(p, "Desk");
  await p.click(MAKE);
  await period(p, EVER);
  const [whole, slow] = [await says(p, REPORT), await says(p, `${TIMES} .screen`)];
  assert.match(whole, /^Internet speed report 3 tests named “Desk”, /);
  // The pointer rests on the last month, which is about to go.
  await p.eval((s) => { const e = document.querySelector(s)!, r = e.getBoundingClientRect(); e.dispatchEvent(new PointerEvent("pointermove", { clientX: r.left + 46 + 120 * 2.5, clientY: r.top + 50, bubbles: true })); }, `${TIMES} svg[aria-label^="${MONTHS}"]`);
  await p.settle();
  assert.ok((await says(p, TIMES)).includes("Jun 26, 1 test"), "the pointer is on June");
  await elsewhere(p, "speedtest.history", history([1, 2].map((m) => entry(NOW - m * 31 * DAY - 2 * HOUR))));
  assert.ok(!(await says(p, TIMES)).includes("Jun 26, 1 test"), "June is gone");
  assert.equal(await choices(p), null);
  assert.match(await says(p, REPORT), /^Internet speed report 2 tests, Apr 14, 2026, /, "the name that was picked is gone too");
  for (const bad of ["not json", "{}", "[1,null,{}]", good.slice(0, -5)]) {
    await elsewhere(p, "speedtest.history", bad);
    assert.equal(await p.count(TIMES), 0, `${bad}: without tests the row goes away`);
    await elsewhere(p, "speedtest.history", good);
    assert.equal(await p.count(REPORT), 0, `${bad}: the report was closed with it`);
    assert.deepEqual(await choices(p), ["All", "Desk"], bad);
  }
  await choose(p, "Desk");
  assert.equal(await says(p, `${TIMES} .screen`), `${slow} ${MAKE}`);
  await p.click(MAKE);
  await period(p, EVER);
  assert.equal(await says(p, REPORT), whole);
  await p.close();
});

test("any history: every bar is as tall as its value on the axis, and stays in the chart", async () => {
  const p = await visit({ storage: { "speedtest.history": history([entry(NOW)]) } });
  for (let seed = 1; seed <= 30; seed++) {
    const r = random(seed);
    if (seed === 16) await p.resize(320);
    const top = 10 ** (r() * 7 - 1); // 0.1 to 1,000,000
    const mbps = () => (r() < 0.1 ? 0 : +(r() * top).toFixed(2));
    const es = Array.from({ length: 1 + Math.floor(r() * 60) }, (_, i) => entry(NOW - Math.floor(r() * 500 * DAY) - i, { download: mbps(), upload: mbps() })).sort((a, b) => b.at - a.at);
    await elsewhere(p, "speedtest.history", history(es));
    const by = (key: (d: Date) => number) => [...Map.groupBy(es, (e) => key(new Date(e.at)))].sort((a, b) => a[0] - b[0]);
    const hours = by((d) => d.getUTCHours());
    const months = by((d) => d.getUTCFullYear() * 12 + d.getUTCMonth()).slice(-12);
    const typical = (g: typeof es, key: "download" | "upload") => middle(g.map((e) => e.result[key]));
    const rows = (await table(p, "Hour"))!;
    assert.equal(rows.length, hours.length, `seed ${seed}`);
    for (const [i, [h, g]] of hours.entries()) {
      assert.deepEqual([rows[i]![0], rows[i]![3]], [`${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`, `${g.length}`], `seed ${seed}`);
      near(rows[i]![1]!, typical(g, "download"), `seed ${seed}, hour ${h}, down`);
      near(rows[i]![2]!, typical(g, "upload"), `seed ${seed}, hour ${h}, up`);
    }
    const values: [string, number[]][] = [[HOURS, hours.map(([, g]) => typical(g, "download"))]];
    if (months.length > 1) values.push([MONTHS, months.flatMap(([, g]) => [typical(g, "download"), typical(g, "upload")])]);
    else assert.equal(await chart(p, MONTHS), null, `seed ${seed}: one month is nothing to compare`);
    for (const [name, vs] of values) {
      const c = (await chart(p, name))!;
      const where = `seed ${seed}, ${name}`;
      assert.equal(c.bars.length, vs.length, where);
      const label = c.ticks.at(-1)!.label;
      const max = parseFloat(label.replaceAll(",", "")) * (label.endsWith("K") ? 1000 : 1);
      assert.ok(c.ticks.every((t) => t.y >= 0 && t.y <= c.height), `${where}: a line of the axis is outside`);
      const tall = c.ticks[0]!.y - c.ticks.at(-1)!.y;
      for (const [i, x] of c.bars.entries()) {
        assert.ok(Math.abs(x.height - (vs[i]! / max) * tall) < 0.1, `${where}, bar ${i}: ${x.height} px for ${vs[i]} of ${max} in ${tall} px`);
        assert.ok(x.x - x.width / 2 >= 0 && x.x + x.width / 2 <= c.width && x.top >= 0, `${where}, bar ${i} is outside`);
        if (i) assert.ok(x.x - x.width / 2 >= c.bars[i - 1]!.x + c.bars[i - 1]!.width / 2, `${where}, bar ${i} covers the one before`);
      }
    }
  }
  await p.close();
});

test("any history: the report's figures are those of the tests in its period", async () => {
  const p = await visit({ storage: { "speedtest.history": history([entry(NOW)]), "speedtest.plan": { download: 300, upload: 30 } } });
  await p.click(MAKE);
  for (let seed = 1; seed <= 25; seed++) {
    const r = random(seed * 1000);
    const all = Array.from({ length: 1 + Math.floor(r() * 40) }, (_, i) => {
      const median = +(r() * 80).toFixed(2);
      return entry(NOW - Math.floor((r() * 60 - 3) * DAY) - i, { download: +(r() * 600).toFixed(2), upload: +(r() * 60).toFixed(2), ping: { median, min: 0, max: 100, jitter: 1, spikes: 0, count: 20 } });
    }).sort((a, b) => b.at - a.at);
    await elsewhere(p, "speedtest.history", history(all));
    for (const days of [7, 30, 0]) {
      const where = `seed ${seed}, ${days} days`;
      await period(p, `${days}`);
      const es = all.filter((e) => !days || (e.at <= NOW && e.at > NOW - days * DAY));
      const text = await says(p, REPORT);
      if (!es.length) { assert.equal(text, "Internet speed report No tests in this period.", where); continue; }
      assert.ok(text.startsWith(`Internet speed report ${es.length} ${es.length === 1 ? "test" : "tests"}, `), `${where}: ${text.slice(0, 60)}`);
      assert.equal(text.includes("More tests would make this report stronger."), es.length < 5, where);
      const rows = (await table(p, "Mbps", REPORT))!;
      for (const [i, key, plan] of [[0, "download", 300], [1, "upload", 30]] as const) {
        const v = es.map((e) => e.result[key]);
        const [usual, share] = rows[i]![2]!.split(" ");
        near(usual!, middle(v), `${where}, usual ${key}`);
        assert.equal(share, `(${Math.round((middle(v) / plan) * 100)}%)`, `${where}, ${key}`);
        near(rows[i]![3]!, v.toSorted((a, b) => a - b)[0]!, `${where}, slowest ${key}`);
        assert.equal(rows[i]![4], `${v.filter((x) => x / plan < 0.7).length} of ${es.length}`, `${where}, ${key}`);
      }
      near(text.match(/Typical ping: (\S+) ms\./)![1]!, middle(es.map((e) => e.result.ping.median)), `${where}, ping`);
      const slowest = es.toSorted((a, b) => a.result.download - b.result.download).slice(0, 10);
      const listed = (await table(p, "Time", REPORT))!;
      assert.equal(listed.length, slowest.length, where);
      for (const [i, e] of slowest.entries()) near(listed[i]![1]!, e.result.download, `${where}, slowest ${i}`);
    }
  }
  await p.close();
});
