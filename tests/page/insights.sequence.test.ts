// "When it's slow" and its report, when things change, repeat or fail while it is open.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Watch } from "../../web/drops.ts";
import type { Found } from "../../web/finder.ts";
import type { Entry } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, found, history, HOUR, result } from "./samples.ts";

// Chrome takes its time zone from here.
process.env.TZ = "America/New_York";
const DAY = 24 * HOUR;
const MINUTE = 60_000;
/** Noon in New York, on a Wednesday. The page's clock starts here on every load. */
const NOON = Date.UTC(2026, 11, 16, 17);
/** Sets that clock, and gives every date the American form, with plain spaces. */
const START = `window.__skew = ${NOON} - Date.now();
  for (const f of ["toLocaleString", "toLocaleTimeString", "toLocaleDateString"]) {
    const real = Date.prototype[f];
    Date.prototype[f] = function (locale, options) { return real.call(this, locale ?? "en-US", options).replaceAll("\\u202f", " "); };
  }`;

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const TIMES = "section[aria-labelledby=times]";
const REPORT = "article[aria-labelledby=report]";
const PERIOD = `${TIMES} select:has(option[value="0"])`;
const NAMES = `${TIMES} select:not(:has(option[value="0"]))`;
const HOURS = `${TIMES} svg[aria-label^="Typical download speed for each hour"]`;
const MONTHS = `${TIMES} svg[aria-label^="Typical download and upload speed for each month"]`;
const MAKE = "Make a report for your provider";
const CLOSE = "Close the report";
const FEW = "More tests would make this report stronger.";

const visit = (entries: Entry[], { before = "", storage, ...more }: PageOptions = {}) =>
  b.page({ ...more, storage: { "speedtest.history": history(entries), ...storage }, before: `${START}; ${before}` });
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
const says = async (p: Page, selector: string) => plain(await p.text(selector));
/** The report's first paragraph: how many tests, from when to when. */
const sum = (p: Page) => says(p, `${REPORT} h3 + p`);
const focused = (p: Page) => p.eval(() => document.activeElement!.textContent!.trim());
const chosen = (p: Page, select: string) => p.eval((s) => document.querySelector<HTMLSelectElement>(s)?.selectedOptions[0]?.text ?? null, select);
/** The cells of the table with this first heading. */
const table = (p: Page, heading: string, inside = TIMES) => p.eval((heading, inside) => {
  const t = [...document.querySelectorAll<HTMLTableElement>(`${inside} table`)].find((t) => t.rows[0]!.cells[0]!.textContent === heading);
  return t ? [...t.tBodies[0]!.rows].map((r) => [...r.cells].map((c) => c.textContent!.replace(/\s+/g, " ").trim())) : null;
}, heading, inside);
const canPrint = (p: Page) => p.eval((s) => ![...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.textContent === "Print or save as PDF")!.disabled, TIMES);
async function speedTest(p: Page, more: Parameters<typeof result>[0]) {
  const had = await p.count("[data-at]");
  await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
  await p.tell("engine", { type: "done", result: result(more) });
  await p.until((n) => document.querySelectorAll("[data-at]").length === n, had + 1);
}
/** What this page gets when another tab saves a changed list. */
async function otherTab(p: Page, entries: Entry[]) {
  await p.eval((v) => {
    localStorage.setItem("speedtest.history", v);
    dispatchEvent(new StorageEvent("storage", { key: "speedtest.history", newValue: v, storageArea: localStorage }));
  }, history(entries));
  await p.settle();
}
async function tab(p: Page, back = false) {
  for (const type of ["keyDown", "keyUp"]) await p.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: back ? 8 : 0 });
  await p.settle();
}

test("with the keyboard only: the report opens, closes and opens again, and focus is never lost", async () => {
  const p = await visit([entry(NOON - HOUR)]);
  await p.eval((name) => [...document.querySelectorAll("button")].find((x) => x.textContent === name)!.focus(), MAKE);
  for (const round of ["first", "second"]) {
    await p.key("Enter");
    assert.equal(await focused(p), "Internet speed report", `${round} time opened`);
    await tab(p, true);
    assert.equal(await focused(p), CLOSE, `${round} time, one step back`);
    await p.key("Enter");
    assert.equal(await focused(p), MAKE, `${round} time closed`);
    assert.equal(await p.count(REPORT), 0, `${round} time closed`);
  }
  await p.close();
});

test("a report left open while the computer sleeps keeps its period; a new one starts from now", async () => {
  const p = await visit([entry(NOON - 29 * DAY)]);
  const all = `1 test, Nov 17, 2026, 12:00 PM to Nov 17, 2026, 12:00 PM (America/New_York). ${FEW}`;
  await p.click(MAKE, TIMES);
  assert.equal(await sum(p), all);
  await p.skew(2 * DAY);
  await p.fill(PERIOD, "7");
  assert.equal(await sum(p), "No tests in this period.");
  await p.fill(PERIOD, "30");
  assert.equal(await sum(p), all, "after two days asleep");
  await p.click(CLOSE, TIMES);
  await p.click(MAKE, TIMES);
  assert.equal(await sum(p), "No tests in this period.", "made again after two days");
  assert.equal(await canPrint(p), false, "nothing to print");
  await p.close();
});

test("tests dated in the future, from when the clock was wrong, count only in All tests", async () => {
  const p = await visit([entry(NOON + 3 * DAY, { download: 11 }), entry(NOON - DAY, { download: 400 })]);
  await p.click(MAKE, TIMES);
  for (const [days, slowest] of [["7", ["400"]], ["30", ["400"]], ["0", ["11.0", "400"]]] as const) {
    await p.fill(PERIOD, days);
    assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[1]), slowest, `period ${days}`);
  }
  await p.close();
});

test("a test run after the clock was put back doesn't turn the report's dates around", async () => {
  const p = await visit([entry(NOON - HOUR)]);
  try {
    await p.skew(-DAY);
    await speedTest(p, { download: 300 });
    await p.click(MAKE, TIMES);
    await p.fill(PERIOD, "0");
    assert.match(await sum(p), /^2 tests, Dec 15, 2026, 12:0\d PM to Dec 16, 2026, 11:00 AM \(America\/New_York\)\./);
  } finally {
    await p.close();
  }
});

test("a new test joins an open report only once it has the chosen name", async () => {
  const p = await visit([entry(NOON - DAY, { download: 200 }, "Desk"), entry(NOON - 2 * DAY, { download: 90 }, "Attic")]);
  await p.click(MAKE, TIMES);
  await p.fill(NAMES, "Desk");
  await p.fill(PERIOD, "0");
  const one = `1 test named “Desk”, Dec 15, 2026, 12:00 PM to Dec 15, 2026, 12:00 PM (America/New_York). ${FEW}`;
  assert.equal(await sum(p), one);
  await speedTest(p, { download: 100 });
  assert.equal(await sum(p), one, "with a new test that has no name");
  assert.equal(await chosen(p, NAMES), "Desk");
  await p.fill(".meter input[list]", "Desk");
  assert.match(await sum(p), /^2 tests named “Desk”, Dec 15, 2026, 12:00 PM to Dec 16, 2026, 12:0\d PM /);
  assert.deepEqual((await table(p, "Mbps", REPORT))![0], ["Download", "–", "150", "100", "–"]);
  await p.close();
});

test("renaming the last test of the chosen name goes back to all tests, in the list and in the report", async () => {
  const desk = entry(NOON - DAY, {}, "Desk");
  const p = await visit([desk, entry(NOON - 2 * DAY, {}, "Attic")]);
  await p.click(MAKE, TIMES);
  await p.fill(NAMES, "Desk");
  await p.eval((at) => document.querySelector<HTMLElement>(`[data-at="${at}"]`)!.click(), desk.at);
  await p.until(() => document.querySelector(".meter input[list]"));
  await p.fill(".meter input[list]", "Office");
  assert.equal(await chosen(p, NAMES), "All");
  assert.deepEqual(await p.eval((s) => [...document.querySelector<HTMLSelectElement>(s)!.options].map((o) => o.text), NAMES), ["All", "Attic", "Office"]);
  assert.equal(await sum(p), `2 tests, Dec 14, 2026, 12:00 PM to Dec 15, 2026, 12:00 PM (America/New_York). Includes tests named “Office”, “Attic”, so differences may come from the place, not the time. ${FEW}`);
  await p.close();
});

test("deleting a test changes an open report, and Undo brings the same report back", async () => {
  const p = await visit([entry(NOON - HOUR, { download: 30 }), entry(NOON - DAY, { download: 300 }), entry(NOON - 2 * DAY, { download: 500 })]);
  await p.click(MAKE, TIMES);
  const was = await p.text(REPORT);
  await p.click("Delete test from Dec 16, 2026, 11:00 AM");
  assert.deepEqual((await table(p, "Mbps", REPORT))![0], ["Download", "–", "400", "300", "–"]);
  assert.equal(await focused(p), "Undo", "the report doesn't take the focus");
  await p.click("Undo");
  assert.equal(await p.text(REPORT), was);
  await p.close();
});

test("with every test deleted, an open report still has the finder's outages", async () => {
  const at = NOON - 5 * HOUR;
  const f: Found = {
    id: "home", made: NOON - HOUR, outages: [{ start: at, end: at + 90_000, fault: "line" }],
    hours: [{ at, watched: HOUR, rounds: 1800, lost: 45, router: 1800, provider: 1800, vpn: 0, routerPing: 1, internetPing: 12 }],
  };
  const p = await visit([entry(NOON - HOUR)], { storage: { "speedtest.finder": found(f) } });
  await p.click(MAKE, TIMES);
  assert.match(await sum(p), /^1 test, /);
  await p.click("Delete all");
  assert.equal(await sum(p), "No speed tests in this period. Times are in America/New_York.");
  assert.deepEqual(await table(p, "Longest outages", REPORT), [["Dec 16, 2026, 7:00 AM", "Modem, line or provider", "1 min 30 s"]]);
  assert.equal(await canPrint(p), true);
  assert.match(await says(p, TIMES), /Run some tests to see when your connection is slow\./);
  assert.equal(await p.count(HOURS), 0, "no empty chart");
  await p.close();
});

test("without anything left, the row goes, and Undo brings it back ready for a new report", async () => {
  const p = await visit([entry(NOON - HOUR)]);
  await p.click(MAKE, TIMES);
  await p.click("Delete all");
  assert.equal(await p.count(TIMES), 0);
  await p.click("Undo");
  await p.click(MAKE, TIMES);
  assert.equal(await focused(p), "Internet speed report");
  assert.match(await sum(p), /^1 test, Dec 16, 2026, 11:00 AM /);
  await p.close();
});

test("an open report follows the drop monitor, longest dropout first", async () => {
  const p = await visit(Array.from({ length: 11 }, (_, i) => entry(NOON - (i + 1) * HOUR, { download: 100 + i })));
  await p.click(MAKE, TIMES);
  assert.doesNotMatch(await says(p, REPORT), /Dropouts/);
  assert.equal((await table(p, "Time", REPORT))!.length, 10);
  await p.click("Start watching");
  const start = NOON - 20 * MINUTE;
  const watch: Watch = { start, end: start + 10 * MINUTE, pings: 300, usual: 12, paused: 0, drops: [{ kind: "dropout", start: start + MINUTE, end: start + MINUTE + 5000 }] };
  await p.tell("monitor", { watch });
  assert.match(await says(p, REPORT), /Dropouts Watched for 10 min: 1 dropout \(5 s in total\) and no lag spikes\./);
  await p.tell("monitor", { watch: { ...watch, end: start + 15 * MINUTE, drops: [...watch.drops, { kind: "spike", start: start + 8 * MINUTE, end: start + 14 * MINUTE, worst: 900 }, { kind: "dropout", start: start + 12 * MINUTE, end: start + 13 * MINUTE + 5000 }] } });
  assert.match(await says(p, REPORT), /Dropouts Watched for 15 min: 2 dropouts \(1 min 10 s in total\) and 1 lag spike\./);
  assert.deepEqual(await table(p, "Longest dropouts", REPORT), [["Dec 16, 2026, 11:52 AM", "1 min 5 s"], ["Dec 16, 2026, 11:41 AM", "5 s"]]);
  assert.deepEqual((await table(p, "Time", REPORT))!.map((r) => r[1]), ["100", "101", "102", "103", "104"], "makes room for the dropouts");
  await p.close();
});

test("a test that ran beside others is told apart as soon as it finishes", async () => {
  const p = await visit([entry(NOON - DAY, { download: 400 })]);
  await p.click(MAKE, TIMES);
  await p.fill(PERIOD, "0");
  await speedTest(p, { download: 5, crowded: true });
  assert.match(await sum(p), /^2 tests, .* \(America\/New_York\)\. 1 of 2 ran while others were testing on the same server, which can lower results\. More tests/);
  assert.match(await says(p, TIMES), /This site's server can have slow times too\. 1 test made while others were testing is left out here\./);
  assert.deepEqual(await table(p, "Hour"), [["12 PM", "400", "41.0", "1"]], "the slow one isn't blamed on the hour");
  await p.close();
});

test("hours follow the clock on the wall through both changes of daylight saving", async () => {
  const p = await visit([
    entry(Date.UTC(2026, 10, 1, 6, 30), { download: 300 }), // 1:30 again
    entry(Date.UTC(2026, 10, 1, 5, 30), { download: 100 }), // 1:30
    entry(Date.UTC(2026, 2, 8, 7, 30), { download: 70 }), // 3:30, an hour after
    entry(Date.UTC(2026, 2, 8, 6, 30), { download: 200 }), // 1:30
  ]);
  assert.deepEqual(await table(p, "Hour"), [["1 AM", "200", "41.0", "3"], ["3 AM", "70.0", "41.0", "1"]]);
  await p.close();
});

test("months are the visitor's own, also after a reload in another time zone", async () => {
  // 10 PM on November 30 and 1 AM on December 1 in New York; both in December in Tokyo.
  const p = await visit([entry(Date.UTC(2026, 11, 1, 6), { download: 80 }), entry(Date.UTC(2026, 11, 1, 3), { download: 60 })]);
  assert.deepEqual(await table(p, "Month"), [["Nov 26", "60.0", "41.0", "1"], ["Dec 26", "80.0", "41.0", "1"]]);
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
  await p.reload();
  assert.equal(await p.count(MONTHS), 0, "one month needs no chart");
  assert.deepEqual(await table(p, "Hour"), [["12 PM", "60.0", "41.0", "1"], ["3 PM", "80.0", "41.0", "1"]]);
  await p.close();
});

test("a report made after travelling names the time zone its times are in", async () => {
  const p = await visit([entry(NOON - HOUR)]);
  try {
    await p.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
    await p.click(MAKE, TIMES);
    assert.equal(await sum(p), `1 test, Dec 17, 2026, 1:00 AM to Dec 17, 2026, 1:00 AM (Asia/Tokyo). ${FEW}`);
  } finally {
    await p.close();
  }
});

test("after a reload, the name in the list is the one the texts and charts are for", async () => {
  const p = await visit([entry(NOON - HOUR, { download: 70 }, "Desk"), entry(NOON - 3 * HOUR, { download: 50 }, "Attic")]);
  await p.fill(NAMES, "Desk");
  assert.deepEqual(await table(p, "Hour"), [["11 AM", "70.0", "41.0", "1"]]);
  await p.click(MAKE, TIMES);
  await p.reload();
  assert.equal(await p.count(REPORT), 0);
  const name = await chosen(p, NAMES);
  const rows = { All: [["9 AM", "50.0", "41.0", "1"], ["11 AM", "70.0", "41.0", "1"]], Desk: [["11 AM", "70.0", "41.0", "1"]] }[name!];
  assert.deepEqual(await table(p, "Hour"), rows, `the list says ${name}`);
  await p.close();
});

test("charts fit when their row is first opened, and again when the phone is turned", async () => {
  const p = await visit([entry(NOON - DAY), entry(NOON - 40 * DAY)], { open: [], width: 360 });
  await p.eval(() => document.querySelector<HTMLElement>("#times")!.click());
  await p.click(MAKE, TIMES);
  for (const width of [360, 740, 360]) {
    await p.resize(width);
    // Drawn for the width it has, or its bars and text would be stretched or cut off.
    await p.until((s) => {
      const all = [...document.querySelectorAll<SVGSVGElement>(s)];
      return all.length === 3 && all.every((e) => {
        const box = e.getBoundingClientRect();
        return box.width > 200 && Math.abs(e.viewBox.baseVal.width - box.width) <= 1
          && [...e.querySelectorAll("path")].every((x) => { const r = x.getBoundingClientRect(); return r.width > 1 && r.left >= box.left && r.right <= box.right; });
      });
    }, `${HOURS}, ${MONTHS}`);
    assert.equal(await p.eval(() => document.documentElement.scrollWidth - innerWidth), 0, `sideways scroll at ${width}`);
  }
  await p.close();
});

test("the value under the pointer changes with the tests, and goes when the pointer leaves", async () => {
  const late = [13, 37].map((h) => entry(NOON - h * HOUR, { download: 300 })); // 11 PM
  // Always three tests, so that nothing on the page moves under the pointer.
  const early = [3, 27, 51].map((h) => entry(NOON - h * HOUR, { download: 100 })); // 9 AM
  const p = await visit([early[0]!, ...late]);
  const tip = async () => plain(await p.eval((s) => (document.querySelector(s)!.nextElementSibling as HTMLElement | null)?.innerText ?? "", HOURS));
  const spot = await p.eval((s) => {
    const e = document.querySelector(s)!;
    e.scrollIntoView({ block: "center" });
    const r = [...e.querySelectorAll("path")].at(-1)!.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, HOURS);
  const move = async (x: number, y: number) => { await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); await p.settle(); };
  await move(spot.x, spot.y);
  assert.equal(await tip(), "11 PM to 12 AM 300 Mbps, 2 tests");
  await otherTab(p, [early[0]!, late[0]!, early[1]!]);
  assert.equal(await tip(), "11 PM to 12 AM 300 Mbps, 1 test");
  await otherTab(p, early);
  assert.equal(await tip(), "11 PM to 12 AM No tests");
  await move(2, 2);
  assert.equal(await tip(), "");
  await p.close();
});

test("closing the row keeps the report for later, but the page then prints as usual", async () => {
  const p = await visit([entry(NOON - HOUR)]);
  await p.click(MAKE, TIMES);
  await p.fill(PERIOD, "7");
  const seen = async () => {
    await p.send("Emulation.setEmulatedMedia", { media: "print" });
    const v = await p.eval((s) => ["h1", ".meter", "#history", s].map((x) => document.querySelector(x)!.checkVisibility()), REPORT);
    await p.send("Emulation.setEmulatedMedia", { media: "" });
    return v;
  };
  assert.deepEqual(await seen(), [false, false, false, true], "only the report");
  await p.eval(() => document.querySelector<HTMLElement>("#times")!.click());
  assert.deepEqual(await seen(), [true, true, true, false], "row closed");
  await p.eval(() => document.querySelector<HTMLElement>("#times")!.click());
  assert.equal(await chosen(p, PERIOD), "Last 7 days");
  assert.match(await sum(p), /^1 test, Dec 16, 2026, 11:00 AM /);
  await p.close();
});
