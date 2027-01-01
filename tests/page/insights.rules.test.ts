// "When it's slow", its two charts and the provider report: what they promise, and both sides of each limit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Fault, Found, Hour, Outage } from "../../web/finder.ts";
import type { Entry } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, found, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const DAY = 24 * HOUR;
const utc = (month: number, day: number, hour = 9, minute = 5, year = 2026) => Date.UTC(year, month - 1, day, hour, minute);
/** The page's clock stands still here, a Monday at noon. */
const NOW = utc(6, 15, 12, 0);
const TOOL = "section[aria-labelledby=times]";
const REPORT = `${TOOL} article`;
const PERIOD = `${TOOL} label:has(option[value="7"]) select`;
const NAMES = `${TOOL} label:has(option[value=""]) select`;
const CHART = { hours: `${TOOL} svg[aria-label*="each hour"]`, months: `${TOOL} svg[aria-label*="each month"]` };

interface Setup { entries?: Entry[]; watches?: Watch[]; found?: Found; plan?: object; crowded?: number[]; hidden?: number[]; shared?: number[]; zone?: string; dark?: boolean }
async function visit(o: Setup): Promise<Page> {
  // The zone and language count from the next page on, so a light one comes first.
  const p = await b.page({
    path: "/privacy", open: ["times"], dark: o.dark,
    before: `Date.now = () => ${NOW} + window.__skew;`,
    storage: {
      "speedtest.history": history((o.entries ?? []).toSorted((x, y) => y.at - x.at)),
      ...(o.watches && { "speedtest.watches": watches(o.watches) }), ...(o.found && { "speedtest.finder": found(o.found) }),
      ...(o.plan && { "speedtest.plan": o.plan }), ...(o.crowded && { "speedtest.crowded": o.crowded }),
      ...(o.hidden && { "speedtest.hidden": o.hidden }), ...(o.shared && { "speedtest.shared": o.shared }),
    },
  });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: o.zone ?? "UTC" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.send("Page.navigate", { url: new URL("/", p.url).href });
  await p.ready();
  return p;
}
/** Changes the saved tests as another tab would, which is quicker than a new page. */
async function put(p: Page, entries: Entry[], crowded: number[] = []): Promise<void> {
  await p.eval((h, c) => {
    localStorage.setItem("speedtest.history", h);
    localStorage.setItem("speedtest.crowded", JSON.stringify(c));
    dispatchEvent(new StorageEvent("storage", { key: "speedtest.history" }));
  }, history(entries.toSorted((x, y) => y.at - x.at)), crowded);
  await p.settle();
}
/** Checks all cases at once, each on its own page, to save time. */
const each = <T>(cases: readonly T[], check: (c: T) => Promise<void>) => Promise.all(cases.map(check));
const report = (p: Page) => p.click("Make a report for your provider", TOOL);
const tidy = (s: string) => s.replace(/\s+/g, " ").trim();
/** Every visible paragraph. */
const says = async (p: Page, inside: string): Promise<string[]> =>
  (await p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} p`)].filter((e) => e.checkVisibility()).map((e) => e.innerText), inside)).map(tidy);
/** The body of the table whose first heading is this; null if there is none. */
const table = async (p: Page, first: string, inside = TOOL): Promise<string[][] | null> => {
  const rows = await p.eval((s, first) => {
    const t = [...document.querySelectorAll(`${s} table`)].find((t) => t.querySelector("th")!.textContent === first);
    return t ? [...t.querySelectorAll("tbody tr")].map((r) => [...r.children].map((c) => c.textContent!)) : null;
  }, inside, first);
  return rows && rows.map((r) => r.map(tidy));
};
const printable = (p: Page) => p.eval((s) => ![...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.textContent === "Print or save as PDF")!.disabled, TOOL);
const labels = (p: Page, chart: string) => p.eval((s) => [...document.querySelectorAll(`${s} text`)].map((t) => t.textContent!), chart);
/** Points at a chart, x pixels from its left edge, and returns what appears over it. */
async function point(p: Page, chart: string, x: number): Promise<string> {
  const at = await p.eval((s) => {
    const e = document.querySelector(s)!;
    e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect();
    return { x: r.x, y: r.y + r.height / 2 };
  }, chart);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x + x, y: at.y });
  await p.settle();
  return tidy(await p.eval((s) => (document.querySelector(s)!.nextElementSibling as HTMLElement | null)?.innerText ?? "", chart));
}
const textAt = (p: Page, chart: string, label: string) => p.eval((s, label) => {
  const r = [...document.querySelectorAll(`${s} text`)].find((t) => t.textContent === label)!.getBoundingClientRect();
  return r.x + r.width / 2 - document.querySelector(s)!.getBoundingClientRect().x;
}, chart, label);
const watch = (start: number, end: number, drops: Drop[] = []): Watch => ({ start, end, pings: 100, usual: 12, paused: 0, drops });
const drop = (start: number, seconds: number, kind: Drop["kind"] = "dropout"): Drop => ({ kind, start, end: start + seconds * 1000, ...(kind === "spike" && { worst: 400 }) });
const outage = (start: number, seconds: number, fault: Fault, more: Partial<Outage> = {}): Outage => ({ start, end: start + seconds * 1000, fault, ...more });
const hour = (at: number, more: Partial<Hour> = {}): Hour =>
  ({ at, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 2, internetPing: 12, ...more });

test("tests left out because others were testing are counted, and with none left there is no chart", async () => {
  const es = [1, 2, 3].map((d) => entry(utc(6, d)));
  const start = "This site's server can have slow times too.";
  const p = await visit({ entries: [entry(utc(6, 1))] });
  for (const [n, note, chart] of [
    [0, start, 1],
    [1, `${start} 1 test made while others were testing is left out here.`, 1],
    [2, `${start} 2 tests made while others were testing are left out here.`, 1],
    [3, `${start} 3 tests made while others were testing are left out here.`, 0],
  ] as const) {
    await put(p, es, es.slice(0, n).map((e) => e.at));
    assert.ok((await says(p, TOOL)).includes(note), `${n} left out: ${await p.text(TOOL)}`);
    assert.equal(await p.count(CHART.hours), chart, `${n} left out`);
  }
  await p.close();
});

test("the report opens with how many tests, from when to when, and asks for more below five", async () => {
  const es = [10, 11, 12, 13, 14].map((d) => entry(utc(6, d)));
  const last = "Jun 14, 2026, 9:05 AM (UTC).";
  const p = await visit({ entries: [entry(utc(6, 1))] });
  await report(p);
  for (const [n, crowded, text] of [
    [1, 0, `1 test, Jun 14, 2026, 9:05 AM to ${last} More tests would make this report stronger.`],
    [4, 1, `4 tests, Jun 11, 2026, 9:05 AM to ${last} 1 of 4 ran while others were testing on the same server, which can lower results. More tests would make this report stronger.`],
    [5, 0, `5 tests, Jun 10, 2026, 9:05 AM to ${last}`],
  ] as const) {
    await put(p, es.slice(-n), es.slice(-crowded || 5).map((e) => e.at));
    assert.equal((await says(p, REPORT))[0], text, `${n} tests`);
  }
  await p.close();
});

test("hours and dates are the visitor's own, and an hour shows its typical speeds", async () => {
  // 20:40 in UTC is 5:40 the next morning in Tokyo.
  const es = [[11, 100, 10], [12, 900, 90], [13, 300, 20]].map(([d, download, upload]) => entry(utc(6, d!, 20, 40), { download, upload }));
  const p = await visit({ entries: [...es, entry(utc(6, 13, 15, 0), { download: 50, upload: 5 })], zone: "Asia/Tokyo" });
  assert.deepEqual(await table(p, "Hour"), [["12 AM", "50.0", "5.0", "1"], ["5 AM", "300", "20.0", "3"]]);
  await report(p);
  assert.match((await says(p, REPORT))[0]!, /^4 tests, Jun 12, 2026, 5:40 AM to Jun 14, 2026, 5:40 AM \(Asia\/Tokyo\)\./);
  assert.equal((await table(p, "Time", REPORT))![0]![0], "Jun 14, 2026, 12:00 AM");
  await p.close();
});

test("a period holds what is less than that many days old, and starts at 30 days", async () => {
  const ages = { 7: [7 * DAY - 1, 7 * DAY + 1], 30: [30 * DAY - 1, 30 * DAY + 1] };
  const p = await visit({ entries: [...ages[7], ...ages[30]].map((a, i) => entry(NOW - a, { download: 101 + i })) });
  await report(p);
  const speeds = async () => (await table(p, "Time", REPORT))?.map((r) => r[1]);
  assert.equal(await p.eval((s) => document.querySelector<HTMLSelectElement>(s)!.selectedOptions[0]!.text, PERIOD), "Last 30 days");
  assert.deepEqual(await speeds(), ["101", "102", "103"], "30 days");
  await p.fill(PERIOD, "7");
  assert.deepEqual(await speeds(), ["101"], "7 days");
  await p.fill(PERIOD, "0");
  assert.deepEqual(await speeds(), ["101", "102", "103", "104"], "all");
  await p.close();
});

test("a period without tests says so and can't be printed", async () => {
  // The finder has results, but none from the last 30 days.
  const p = await visit({ entries: [entry(NOW - 40 * DAY)], found: { id: "f", made: NOW, hours: [hour(NOW - 40 * DAY)], outages: [] } });
  await report(p);
  assert.deepEqual(await says(p, REPORT), ["No tests in this period."]);
  assert.equal(await printable(p), false);
  await p.fill(PERIOD, "0");
  assert.match((await says(p, REPORT))[0]!, /^1 test, /);
  assert.equal(await printable(p), true);
  await p.close();
});

test("a test at exactly 70% of the plan isn't under it, and a missing plan leaves dashes", async () => {
  const hint = "Enter your plan's speeds under “All the numbers” to include them.";
  const entries = [350, 349.99, 351, 1000].map((download, i) => entry(utc(6, 10 + i), { download, upload: 41 + i }));
  await each([
    [{ download: 500, upload: 0 }, ["Download", "500", "351 (70%)", "350", "1 of 4"], ["Upload", "–", "42.5", "41.0", "–"], false],
    [{ download: 0, upload: 50 }, ["Download", "–", "351", "350", "–"], ["Upload", "50.0", "42.5 (85%)", "41.0", "0 of 4"], false],
    [{ download: 0, upload: 0 }, ["Download", "–", "351", "350", "–"], ["Upload", "–", "42.5", "41.0", "–"], true],
  ] as const, async ([plan, down, up, hinted]) => {
    const p = await visit({ entries, plan });
    await report(p);
    assert.deepEqual(await table(p, "Mbps", REPORT), [down, up], JSON.stringify(plan));
    assert.equal((await says(p, REPORT)).includes(hint), hinted, JSON.stringify(plan));
    await p.close();
  });
});

test("a chosen name narrows everything, until no test has that name", async () => {
  const MIXED = "Tests with different names are mixed here; pick one name for a fairer comparison.";
  const entries = [entry(utc(6, 10), { download: 100 }, "Office"), entry(utc(6, 11), { download: 200 }, "Attic"), entry(utc(6, 12, 20), { download: 300 }, "Attic")];
  const p = await visit({ entries });
  assert.deepEqual(await p.eval((s) => [...document.querySelector<HTMLSelectElement>(s)!.options].map((o) => o.text), NAMES), ["All", "Attic", "Office"]);
  assert.match((await says(p, TOOL)).join("\n"), new RegExp(MIXED));
  assert.match((await says(p, TOOL)).join("\n"), /For tests named “Attic”, as you have most of those\./);
  await p.fill(NAMES, "Attic");
  await report(p);
  assert.doesNotMatch((await says(p, TOOL)).join("\n"), /mixed here|as you have most|Includes tests/);
  assert.deepEqual((await table(p, "Hour"))!.map((r) => r[1]), ["200", "300"]);
  assert.match((await says(p, REPORT))[0]!, /^2 tests named “Attic”, Jun 11, /);
  assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[1]), ["200", "300"]);
  // Another tab renames them.
  await put(p, entries.map((e) => ({ ...e, name: e.name === "Attic" ? "Loft" : e.name! })));
  assert.equal(await p.eval((s) => document.querySelector<HTMLSelectElement>(s)!.selectedOptions[0]!.text, NAMES), "All");
  assert.match((await says(p, REPORT))[0]!, /^3 tests, Jun 10, /);
  await p.close();
});

test("the report warns of mixed places, also when some tests have no name", async () => {
  const warning = (names: string) => `Includes tests named ${names}, so differences may come from the place, not the time.`;
  const p = await visit({ entries: [entry(utc(6, 1))] });
  await report(p);
  for (const [names, expected] of [
    [["Desk", "Desk"], ""], [["", ""], ""], [["", "Desk"], warning("“Desk”")], [["Attic", "Desk"], warning("“Attic”, “Desk”")],
  ] as const) {
    await put(p, names.map((n, i) => entry(utc(6, 14 - i), {}, n)));
    const first = (await says(p, REPORT))[0]!;
    assert.equal(first.match(/Includes .* not the time\./)?.[0] ?? "", expected, `${names}: ${first}`);
  }
  await p.close();
});

test("pointing at the hour chart names the hour, its speed and its tests", async () => {
  const p = await visit({ entries: [entry(utc(6, 10, 0), { download: 9.44 }), entry(utc(6, 10, 23), { download: 1200 }), entry(utc(6, 11, 23), { download: 1300 })] });
  // The hours share the space between the axis labels and the right edge.
  const [first, sixth] = [await textAt(p, CHART.hours, "12 AM"), await textAt(p, CHART.hours, "6 AM")];
  const slot = (sixth - first) / 6;
  assert.equal(await point(p, CHART.hours, 1), "12 AM to 1 AM 9.4 Mbps, 1 test", "left of the first hour");
  assert.equal(await point(p, CHART.hours, first + slot * 5), "5 AM to 6 AM No tests");
  assert.equal(await point(p, CHART.hours, await p.eval((s) => document.querySelector(s)!.getBoundingClientRect().width - 1, CHART.hours)), "11 PM to 12 AM 1,250 Mbps, 2 tests", "right of the last hour");
  await p.close();
});

test("the axis of the hour chart is round and reaches the fastest hour", async () => {
  const p = await visit({ entries: [entry(utc(6, 1))] });
  for (const [download, ticks] of [
    [7600, ["0", "2,000", "4,000", "6,000", "8,000"]],
    [10_000, ["0", "2,500", "5,000", "7,500", "10K"]],
    [0, ["0", "1"]],
  ] as const) {
    await put(p, [entry(utc(6, 10), { download })]);
    assert.deepEqual((await labels(p, CHART.hours)).filter((t) => !/M$/.test(t)), ticks, `${download} Mbps`);
  }
  await p.close();
});

test("months get a chart from the second on, and only the latest twelve are shown", async () => {
  const month = (i: number) => entry(utc(5 - i, 10), { download: 100 + i, upload: 10 + i }); // May 2026 and back
  const p = await visit({ entries: [entry(utc(6, 1))] });
  for (const n of [1, 2, 13]) {
    await put(p, Array.from({ length: n }, (_, i) => month(i)));
    const rows = await table(p, "Month");
    if (n === 1) assert.equal(rows, null);
    if (n === 2) assert.deepEqual(rows, [["Apr 26", "101", "11.0", "1"], ["May 26", "100", "10.0", "1"]]);
    if (n === 13) {
      assert.equal(rows!.length, 12);
      assert.deepEqual([rows![0], rows![11]], [["Jun 25", "111", "21.0", "1"], ["May 26", "100", "10.0", "1"]]);
    }
  }
  await p.close();
});

test("a narrow month chart labels every third month, always with the latest", async () => {
  const p = await visit({ entries: Array.from({ length: 12 }, (_, i) => entry(utc(5 - i, 10))) });
  const all = ["Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26", "Apr 26", "May 26"];
  const shown = async () => (await labels(p, CHART.months)).filter((t) => /^[A-Z]/.test(t));
  assert.deepEqual(await shown(), all, "wide");
  await p.resize(375);
  await p.until((s) => document.querySelector(s)!.getBoundingClientRect().width < 400, CHART.months);
  await p.until((s) => document.querySelectorAll(`${s} text`).length < 12, CHART.months);
  assert.deepEqual(await shown(), ["Aug 25", "Nov 25", "Feb 26", "May 26"], "phone");
  await p.close();
});

test("pointing at the month chart names the month, and nothing beside the months", async () => {
  const p = await visit({ entries: [entry(utc(4, 10), { download: 90, upload: 9 }), entry(utc(5, 10), { download: 940, upload: 0.5 }), entry(utc(5, 11), { download: 960, upload: 0.6 })] });
  const [april, may] = [await textAt(p, CHART.months, "Apr 26"), await textAt(p, CHART.months, "May 26")];
  assert.equal(await point(p, CHART.months, april), "Apr 26, 1 test Down 90.0, up 9.0");
  assert.equal(await point(p, CHART.months, may), "May 26, 2 tests Down 950, up 0.55");
  assert.equal(await point(p, CHART.months, may + (may - april)), "", "right of the last month");
  assert.equal(await point(p, CHART.months, 5), "", "on the axis labels");
  await p.close();
});

test("the report lists the five longest dropouts, and then five slow downloads instead of ten", async () => {
  const entries = Array.from({ length: 11 }, (_, i) => entry(utc(6, 1 + i), { download: 111 - i, upload: 20 }));
  const w = (kind: Drop["kind"]) => [
    watch(utc(6, 12, 0, 0), utc(6, 12, 2, 0), [30, 5, 65].map((s, i) => drop(utc(6, 12, 0, 10 + i), s, kind))),
    watch(utc(6, 13, 0, 0), utc(6, 13, 1, 0), [10, 60, 20].map((s, i) => drop(utc(6, 13, 0, 10 + i), s, kind))),
  ];
  const slow = Array.from({ length: 11 }, (_, i) => `${101 + i}`);
  await each([
    ["dropout", "Watched for 3 h: 6 dropouts (3 min 10 s in total) and no lag spikes.",
      [["Jun 12, 2026, 12:12 AM", "1 min 5 s"], ["Jun 13, 2026, 12:11 AM", "1 min"], ["Jun 12, 2026, 12:10 AM", "30 s"], ["Jun 13, 2026, 12:12 AM", "20 s"], ["Jun 13, 2026, 12:10 AM", "10 s"]], 5],
    ["spike", "Watched for 3 h: no dropouts and 6 lag spikes.", null, 10],
  ] as const, async ([kind, text, longest, rows]) => {
    const p = await visit({ entries, watches: w(kind) });
    await report(p);
    assert.ok((await says(p, REPORT)).includes(text), `${kind}: ${await p.text(REPORT)}`);
    assert.deepEqual(await table(p, "Longest dropouts", REPORT), longest, kind);
    assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[1]), slow.slice(0, rows), kind);
    await p.close();
  });
});

test("without speed tests the report still has the provider's outages, and only those", async () => {
  const at = utc(6, 14, 8, 0);
  const lossy = hour(at + HOUR, { lost: 90, steps: [[1800, 0, 0], [1800, 90, 0], [1800, 90, 0]] });
  const calm = hour(at, { steps: [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]] });
  const p = await visit({ found: { id: "f", made: NOW, hours: [calm, lossy], outages: [
    outage(at, 600, "home"), outage(at + 1e6, 90, "line"), outage(at + 2e6, 500, "outside", { vpn: true }), outage(at + 3e6, 300, "dns"),
  ] } });
  assert.ok((await says(p, TOOL)).includes("Run some tests to see when your connection is slow."));
  await report(p);
  assert.deepEqual(await says(p, REPORT), [
    "No speed tests in this period. Times are in UTC.",
    "A program on a computer at home checked the connection every 2 seconds for 2 h. It found 1 outage, 1 min 30 s in total, in which the home router still answered but the internet didn't. For 1 more, 8 min 20 s in total, it couldn't tell where the problem was.",
    "In 1 of 2 hours, at least 1% of pings got lost after the home router.",
  ]);
  assert.deepEqual(await table(p, "Longest outages", REPORT), [["Jun 14, 2026, 8:16 AM", "Modem, line or provider", "1 min 30 s"]]);
  assert.equal(await printable(p), true);
  await p.close();
});

test("opening the report moves the focus to its title, and closing it back to the button", async () => {
  const p = await visit({ entries: [entry(utc(6, 14))] });
  const focused = () => p.eval(() => document.activeElement!.textContent!.trim());
  await report(p);
  assert.equal(await focused(), "Internet speed report");
  assert.equal(await p.eval((s) => document.getElementById(document.querySelector(s)!.getAttribute("aria-labelledby")!)!.textContent, REPORT), "Internet speed report");
  assert.doesNotMatch(await p.text(TOOL), /Make a report/);
  await p.click("Close the report", TOOL);
  assert.equal(await p.count(REPORT), 0);
  assert.equal(await focused(), "Make a report for your provider");
  await p.close();
});

test("with a report open only the report prints, in light colors", async () => {
  const p = await visit({ entries: [entry(utc(6, 14), { ping: { ...result().ping, median: 9.94, min: 9 } }), entry(utc(6, 13), { ping: { ...result().ping, median: 9.96, min: 9 } })], dark: true });
  await report(p);
  const look = async () => ({ page: tidy(await p.text("body")), report: tidy(await p.text(REPORT)), scheme: await p.eval(() => getComputedStyle(document.documentElement).colorScheme) });
  const hint = "Enter your plan's speeds under “All the numbers” to include them.";
  assert.ok((await look()).report.includes(hint));
  await p.send("Emulation.setEmulatedMedia", { media: "print", features: [{ name: "prefers-color-scheme", value: "dark" }] });
  const paper = await look();
  assert.equal(paper.page, paper.report);
  assert.equal(paper.scheme, "light");
  assert.ok(!paper.report.includes(hint), "a hint for the screen isn't for the provider");
  assert.match(paper.report, /^Internet speed report 2 tests, .* Typical ping: 10 ms\. .* Measured in a web browser at 127\.0\.0\.1:\d+, 3 to 8 seconds each way over 5 connections\./);
  await p.click("Close the report", TOOL);
  assert.match((await look()).page, /Month by month/, "without a report the page itself prints");
  await p.close();
});

test("dropouts in the period are in the report, even if the monitor was started just before it", async () => {
  // Watched for 12 hours, as long as the monitor allows. It broke when 11 of them were in the last 7 days.
  const start = NOW - 7 * DAY - HOUR;
  const p = await visit({ entries: [entry(utc(6, 14))], watches: [watch(start, start + 12 * HOUR, [drop(start + 11 * HOUR, 90)])] });
  await report(p);
  const seen = async (days: string) => { await p.fill(PERIOD, days); return table(p, "Longest dropouts", REPORT); };
  const [all, week] = [await seen("0"), await seen("7")];
  await p.close();
  const row = [["Jun 8, 2026, 10:00 PM", "1 min 30 s"]];
  assert.deepEqual(all, row, "all tests");
  assert.deepEqual(week, row, "last 7 days");
});

test("tests that others slowed don't count against the provider, and are marked among the slowest", async () => {
  const es = [30, 480, 490].map((download, i) => entry(utc(6, 14 - i), { download }));
  const p = await visit({ entries: es, crowded: [es[0]!.at], plan: { download: 500, upload: 0 } });
  await report(p);
  assert.deepEqual((await table(p, "Mbps", REPORT))![0], ["Download", "500", "485 (97%)", "480", "0 of 2"]);
  const text = (await says(p, REPORT)).join("\n");
  assert.match(text, /^3 tests, .* 1 of 3 ran while others were testing/);
  assert.match(text, /These figures leave out 1 test that may read low for one of the reasons above\./);
  assert.match(text, /No test was under 70% of it\./);
  assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[0]), ["Jun 14, 2026, 9:05 AM Others were testing", "Jun 13, 2026, 9:05 AM", "Jun 12, 2026, 9:05 AM"]);
  // With nothing else to go by, they do count.
  await put(p, es, es.map((e) => e.at));
  assert.equal((await table(p, "Mbps", REPORT))![0]![4], "1 of 3");
  assert.doesNotMatch((await says(p, REPORT)).join("\n"), /These figures/);
  await p.close();
});

test("tests in the background or over one connection don't count against the provider either", async () => {
  const es = [30, 40, 480].map((download, i) => entry(utc(6, 14 - i), { download }));
  const p = await visit({ entries: es, plan: { download: 500, upload: 0 }, hidden: [es[0]!.at], shared: [es[1]!.at] });
  await report(p);
  assert.deepEqual((await table(p, "Mbps", REPORT))![0], ["Download", "500", "480 (96%)", "480", "0 of 1"]);
  const text = (await says(p, REPORT)).join("\n");
  assert.match(text, /1 of 3 ran with the page in the background/);
  assert.match(text, /1 of 3 ran over a single connection/);
  assert.match(text, /leave out 2 tests that may read low/);
  assert.match(text, /over 5 connections, or one where noted\./);
  assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[0]!.endsWith("May read low")), [true, true, false]);
  await p.close();
});

test("what a helper's link shows above the page doesn't print with the report", async () => {
  const p = await visit({ entries: [entry(utc(6, 14))] });
  await p.eval(() => { location.hash = "#help=damaged"; });
  await p.until(() => document.querySelector("[aria-label='Help from someone else']"));
  await report(p);
  await p.send("Emulation.setEmulatedMedia", { media: "print" });
  assert.equal(tidy(await p.text("body")), tidy(await p.text(REPORT)));
  await p.close();
});

test("the report fits the smallest phones", async () => {
  const p = await visit({ entries: [entry(utc(6, 14), { download: 1200 }), entry(utc(6, 13), { download: 1100 })], plan: { download: 1000, upload: 40 } });
  await p.resize(320);
  await report(p);
  assert.equal(await p.eval(() => document.documentElement.scrollWidth), 320);
  await p.close();
});
