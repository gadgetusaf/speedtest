// The list of tests and the provider's report: tests in a background tab, dropouts without
// tests, what joins an open report, and tabs with an older page.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Watch } from "../../web/drops.ts";
import { encode, type Entry } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR, result, watches } from "./samples.ts";

// Chrome takes its time zone from here.
process.env.TZ = "America/New_York";
const DAY = 24 * HOUR;
/** Noon in New York. The page's clock starts here. */
const NOON = Date.UTC(2026, 11, 16, 17);
const START = `window.__skew = ${NOON} - Date.now();`;

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const LIST = "section[aria-labelledby=history]";
const TIMES = "section[aria-labelledby=times]";
const REPORT = "article[aria-labelledby=report]";
const MAKE = "Make a report for your provider";
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
const visit = (storage: Record<string, unknown>) => b.page({ storage, before: START });
const canPrint = (p: Page) => p.eval((s) => ![...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.textContent === "Print or save as PDF")!.disabled, TIMES);
/** So many tests, an hour apart, from `days` ago. */
const some = (n: number, days: number, download: number, name?: string): Entry[] => Array.from({ length: n }, (_, i) => entry(NOON - days * DAY - i * HOUR, { download }, name));
async function speedTest(p: Page, more: Parameters<typeof result>[0]) {
  const had = await p.count("[data-at]");
  await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
  await p.tell("engine", { type: "done", result: result(more) });
  await p.until((n) => document.querySelectorAll("[data-at]").length === n, had + 1);
}

test("tests in a background tab don't change what is usual, or how a room does", async () => {
  const [low, good, kitchen] = [some(24, 1, 200, "Office"), some(5, 3, 900, "Office"), some(2, 4, 500, "Kitchen")];
  const p = await visit({ "speedtest.history": history([...low, ...good, ...kitchen]), "speedtest.hidden": low.map((e) => e.at) });
  assert.match(plain(await p.text(`${LIST} dl`)), /^Usual download 900 Mbps/);
  const rows = () => p.eval((s) => [...document.querySelector<HTMLTableElement>(`${s} table`)!.tBodies[0]!.rows].map((r) => [r.cells[0]!, r.cells[1]!, [...r.cells].at(-1)!].map((c) => c.textContent)), LIST);
  assert.deepEqual(await rows(), [["Office", "900", "5"], ["Kitchen", "500", "2"]]);
  assert.match(await p.text(LIST), /24 tests made with the page in the background are left out here\./);
  await p.close();
  // A room that has no others keeps them.
  const q = await visit({ "speedtest.history": history([...low, ...kitchen]), "speedtest.hidden": low.map((e) => e.at) });
  assert.match(await q.text(LIST), /Office\s+200/);
  assert.doesNotMatch(await q.text(LIST), /left out here/);
  await q.close();
});

test("a time of day in the report comes with the tests it is about", async () => {
  const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour + 5);
  const sure = [14, 13].map((d) => entry(at(d, 9) + 1, { download: 300 }));
  const rest = [15, 14, 13, 12].flatMap((d) => [entry(at(d, 20), { download: 120 }), entry(at(d, 9), { download: 200 })]);
  const open = async (hidden: Entry[]) => {
    const p = await visit({ "speedtest.history": history([...sure, ...rest].sort((a, b) => b.at - a.at)), "speedtest.hidden": hidden.map((e) => e.at) });
    await p.click(MAKE);
    const bars = await p.eval((s) => document.querySelectorAll(`${s} svg[aria-label*="each hour"] path`).length, REPORT);
    const text = plain(await p.text(REPORT));
    await p.close();
    return { bars, text };
  };
  const mixed = await open(rest);
  assert.match(mixed.text, /leave out 8 tests that may read low/);
  assert.match(mixed.text, /usually 120 Mbps, not 200\b.* This compares the tests that may read low, as only those cover enough of the day\./);
  assert.equal(mixed.bars, 2, "mornings and evenings");
  for (const hidden of [[], [...sure, ...rest]]) assert.doesNotMatch((await open(hidden)).text, /This compares/);
});

test("the report has the monitor's dropouts when the period has no speed test", async () => {
  const start = NOON - DAY;
  const watch: Watch = { start, end: start + 2 * HOUR, pings: 7000, usual: 12, paused: 0, drops: [1, 2, 3].map((n) => ({ kind: "dropout", start: start + n * 60_000, end: start + n * 60_000 + 5000 })) };
  const p = await visit({ "speedtest.history": history([entry(NOON - 60 * DAY)]), "speedtest.watches": watches([watch]) });
  await p.click(MAKE);
  const text = plain(await p.text(REPORT));
  assert.match(text, /No speed tests in this period\. Times are in America\/New_York\. Dropouts .*3 dropouts.* Longest dropouts Lasted/);
  assert.equal(await canPrint(p), true);
  await p.close();
});

test("a test that ends while the report is open joins it, whatever the period", async () => {
  const p = await visit({ "speedtest.history": history([entry(NOON - HOUR), entry(NOON - 2 * HOUR), entry(NOON + DAY)]) });
  await p.click(MAKE);
  const first = () => p.text(`${REPORT} h3 + p`);
  for (const [i, days] of ["30", "7"].entries()) {
    await p.fill(`${TIMES} select:has(option[value="0"])`, days);
    assert.match(await first(), new RegExp(`^${2 + i} tests`), `${days} days`);
    await p.skew(60_000);
    await speedTest(p, { download: 77 + i });
    assert.match(await first(), new RegExp(`^${3 + i} tests`), `${days} days, after one more`);
    assert.match(await p.text(REPORT), new RegExp(`${77 + i}\\.0`));
  }
  await p.close();
});

const ping = { median: 12, min: 10, max: 30, jitter: 1, spikes: 0, count: 50, low: 11, high: 19 };
/** How many numbers each saved test has for the idle ping. Older pages read only those with six. */
const numbers = async (p: Page) => (await p.saved<string[]>("speedtest.history")).map((t) => t.split("_")[4]!.split(",").length);

test("tests are saved as tabs with an older page can read them, and keep the range of ping", async () => {
  const before = { ...entry(NOON - HOUR, { ping }), name: "Attic" };
  const p = await visit({ "speedtest.history": JSON.stringify([encode(before, true)]) });
  assert.deepEqual(await numbers(p), [6], "one saved in the other form, as soon as the page opens");
  await speedTest(p, { ping: { ...ping, low: 10.5 } });
  assert.deepEqual(await numbers(p), [6, 6]);
  // The older tab saves what it can read, and one more test.
  await p.eval((t) => localStorage.setItem("speedtest.history", JSON.stringify([t, ...JSON.parse(localStorage.getItem("speedtest.history")!)])), encode(entry(NOON - 2 * HOUR)));
  await p.reload();
  assert.equal(await p.count("[data-at]"), 3);
  for (const [at, range] of [[before.at, "11 to 19 ms"], [NOON - 2 * HOUR, ""]] as const) {
    await p.eval((at) => document.querySelector<HTMLElement>(`[data-at="${at}"]`)!.click(), at);
    await p.settle();
    assert.equal(/Usually (11 to 19 ms)/.exec(await p.eval(() => document.body.textContent!))?.[1] ?? "", range);
    assert.match(await p.text("#opened"), /Saved result/);
  }
  await p.close();
});

test("a range that arrives from another tab after its test is put to it", async () => {
  const p = await visit({ "speedtest.history": history([entry(NOON - 2 * HOUR)]) });
  const save = (key: string, value: string) => p.eval((key, v) => {
    localStorage.setItem(key, v);
    dispatchEvent(new StorageEvent("storage", { key, newValue: v, storageArea: localStorage }));
  }, key, value);
  const one = entry(NOON - HOUR, { ping });
  await save("speedtest.history", JSON.stringify([encode(one, true, true)]));
  await save("speedtest.ranges", JSON.stringify([[one.at, 11, 19]]));
  await p.settle();
  await p.eval(() => document.querySelector<HTMLElement>("[data-at]")!.click());
  await p.settle();
  assert.match(await p.eval(() => document.body.textContent!), /Usually 11 to 19 ms/);
  await p.close();
});
