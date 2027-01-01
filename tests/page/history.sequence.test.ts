// The list of tests and "Compare two tests": things that happen twice, out of order,
// at once or halfway, clocks that jump, and where the focus goes.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toBackup } from "../../web/backup.ts";
import { NO_PLAN } from "../../web/plan.ts";
import type { Entry } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const LIST = "section[aria-labelledby=history]";
const STATUS = `${LIST} p[role=status]`;
const FILE = `${LIST} input[type=file]`;
const UNSAVED = "This browser won't let the page save anything, so these will be gone when you close it.";
const T = Date.UTC(2026, 5, 10, 12);
/** Newest first, an hour apart: 100 Mbps, 200, 300… */
const some = (n: number): Entry[] => Array.from({ length: n }, (_, i) => entry(T - i * HOUR, { download: (i + 1) * 100 }));
const stored = (es: Entry[]) => ({ "speedtest.history": history(es) });
const file = (es: Entry[]) => toBackup({ entries: es, plan: NO_PLAN, crowded: new Set(), watches: [], found: null });

const listed = (p: Page): Promise<number[]> => p.eval(() => [...document.querySelectorAll<HTMLElement>("[data-at]")].map((a) => +a.dataset.at!));
const row = (p: Page, at: number): Promise<string> => p.eval((at) => document.querySelector(`[data-at="${at}"]`)?.closest("tr")?.innerText ?? "", at);
const says = async (p: Page) => (await p.text(STATUS)).replace(/\s+/g, " ").trim();
/** Picks a backup and waits for what the page says about it. */
async function restore(p: Page, content: string, expected: string, when = "after picking a file") {
  await p.upload(FILE, content);
  const end = performance.now() + 3000;
  while ((await says(p)) !== expected && performance.now() < end) await p.settle();
  assert.equal(await says(p), expected, when);
}
/** What has the focus: a test's time, or a button's words. */
const focused = (p: Page): Promise<number | string> => p.eval(() => {
  const e = document.activeElement as HTMLElement;
  return e.dataset.at ? +e.dataset.at : e === document.body ? "nothing" : e.innerText.trim();
});
const focusDelete = (p: Page, at: number) => p.eval((at) => document.querySelector(`[data-at="${at}"]`)!.closest("tr")!.querySelector("button")!.focus(), at);
async function remove(p: Page, at: number) {
  await p.eval((at) => document.querySelector(`[data-at="${at}"]`)!.closest("tr")!.querySelector("button")!.click(), at);
  await p.settle();
}
/** Another tab saves something. The browser itself tells the page. */
const otherTab = (p: Page, key: string, value: string) => p.eval((key, value) => new Promise<void>((done) => {
  const f = document.createElement("iframe");
  f.hidden = true;
  document.body.append(f);
  addEventListener("storage", () => setTimeout(() => { f.remove(); done(); }), { once: true });
  f.contentWindow!.localStorage.setItem(key, value);
}), key, value);
const start = (p: Page) => p.eval(() => document.querySelector<HTMLElement>("section[aria-label=Test] button")!.click());
/** Finishes the test that is running and returns its time. */
async function finish(p: Page, download: number): Promise<number> {
  const old = await listed(p);
  await p.tell("engine", { type: "done", result: result({ download }) });
  await p.until((n) => document.querySelectorAll("[data-at]").length > n, old.length);
  return (await listed(p)).find((at) => !old.includes(at))!;
}
/** Sets the page's clock. */
const clock = (p: Page, at: number) => p.eval((at) => void ((window as any).__skew += at - Date.now()), at);
/** While `window.full`, the list can't be saved. Other tabs aren't affected. */
const FULL = `{ const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) {
  if (window.full && k === "speedtest.history") throw new DOMException("full", "QuotaExceededError"); return set.call(this, k, v); }; }`;

test("deleting and undoing by keyboard keeps the focus, and is announced", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({ storage: stored([a!, m!, z!]) });
  await p.eval((s) => { (window as any).region = document.querySelector(s); }, STATUS);
  assert.equal(await says(p), "");
  await focusDelete(p, m!.at);
  await p.key("Enter");
  assert.deepEqual(await listed(p), [a!.at, z!.at]);
  assert.equal(await focused(p), "Undo", "after Delete");
  assert.equal(await says(p), "Deleted 1 test. Undo");
  // A screen reader only announces changes in a region that was there before.
  assert.equal(await p.eval((s) => (window as any).region === document.querySelector(s), STATUS), true, "same status region");
  await p.key(" ", "Space");
  assert.deepEqual(await listed(p), [a!.at, m!.at, z!.at]);
  assert.equal(await focused(p), m!.at, "after Undo");
  assert.equal(await says(p), "");
  await p.close();
});

test("on a phone, Undo is in view after Delete all, and brings all back", async () => {
  const es = some(10);
  const p = await b.page({ storage: stored(es), width: 375 });
  await p.eval((s) => {
    document.documentElement.style.overflowAnchor = "none"; // as in Safari, which lets a shorter list pull things up
    const all = [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((x) => x.textContent === "Delete all")!;
    all.focus({ preventScroll: true });
    scrollBy(0, all.getBoundingClientRect().top - 10);
  }, LIST);
  await p.key("Enter");
  assert.equal(await focused(p), "Undo");
  assert.equal(await says(p), "Deleted 10 tests. Undo");
  assert.deepEqual(await p.saved("speedtest.history"), []);
  const at = await p.eval(() => { const r = document.activeElement!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: innerHeight }; });
  assert.ok(at.top >= 0 && at.bottom <= at.height, `Undo is out of view: ${JSON.stringify(at)}`);
  await p.key("Enter");
  assert.deepEqual(await listed(p), es.map((e) => e.at));
  assert.equal(await focused(p), es[0]!.at);
  await p.close();
});

test("Undo is for the last deletion only, and a reload makes deleting final", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({ storage: stored([a!, m!, z!]) });
  await remove(p, a!.at);
  await remove(p, z!.at);
  assert.equal(await says(p), "Deleted 1 test. Undo");
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [m!.at, z!.at]);
  await remove(p, m!.at);
  await p.reload();
  assert.deepEqual(await listed(p), [z!.at]);
  assert.equal(await says(p), "");
  await p.close();
});

test("a test deleted during a speed test stays deleted, and Undo keeps the new one", async () => {
  const [a, m] = some(2);
  const p = await b.page({ storage: stored([a!, m!]) });
  await start(p);
  await remove(p, a!.at);
  const now = await finish(p, 321);
  assert.deepEqual(await listed(p), [now, m!.at], "when it finished");
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [now, a!.at, m!.at], "after Undo");
  await p.reload();
  assert.deepEqual(await listed(p), [now, a!.at, m!.at], "after a reload");
  await p.close();
});

test("Undo doesn't double or overwrite a test that another tab brought back", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({ storage: stored([a!, m!, z!]) });
  await p.click("Delete all", LIST);
  await otherTab(p, "speedtest.history", history([{ ...m!, name: "Attic" }]));
  assert.deepEqual(await listed(p), [m!.at]);
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [a!.at, m!.at, z!.at]);
  assert.match(await row(p, m!.at), /Attic/);
  await p.close();
});

test("Undo also brings back that other tests were running", async () => {
  const [a, m] = some(2);
  const p = await b.page({ storage: { ...stored([a!, m!]), "speedtest.crowded": [m!.at] } });
  assert.match(await row(p, m!.at), /Other tests were running/, "at first");
  await remove(p, m!.at);
  await otherTab(p, "speedtest.open", '["history"]');
  await p.click("Undo", STATUS);
  const text = await row(p, m!.at);
  await p.close();
  assert.match(text, /Other tests were running/, "after Undo");
});

test("a test that couldn't be saved stays listed when another tab saves something", async () => {
  const [a] = some(1);
  const p = await b.page({ storage: stored([a!]), before: `window.full = true; ${FULL}` });
  await start(p);
  const now = await finish(p, 321);
  assert.ok((await p.text(LIST)).includes(UNSAVED), "warns that it isn't saved");
  await otherTab(p, "speedtest.open", '["history"]');
  const left = await listed(p);
  await p.close();
  assert.deepEqual(left, [now, a!.at]);
});

test("when saving fails and then works again, nothing is lost and the warning goes", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({ storage: stored([a!, m!, z!]), before: FULL });
  await p.eval(() => { (window as any).full = true; });
  await remove(p, a!.at);
  assert.deepEqual(await listed(p), [m!.at, z!.at]);
  assert.ok((await p.text(LIST)).includes(UNSAVED), "warns while it fails");
  await p.eval(() => { (window as any).full = false; });
  await p.click("Undo", STATUS);
  assert.ok(!(await p.text(LIST)).includes(UNSAVED), "still warns after it worked");
  await remove(p, z!.at);
  await p.reload();
  assert.deepEqual(await listed(p), [a!.at, m!.at]);
  await p.close();
});

test("a test deleted while a backup is still being read stays deleted", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({
    storage: stored([a!, z!]),
    before: `{ const text = Blob.prototype.text, held = new Promise((r) => { window.letGo = r; }); Blob.prototype.text = async function () { await held; return text.call(this); }; }`,
  });
  await p.upload(FILE, file([m!]));
  assert.equal(await says(p), "");
  await remove(p, a!.at);
  await p.eval(() => (window as any).letGo());
  await p.until((at) => !!document.querySelector(`[data-at="${at}"]`), m!.at);
  assert.deepEqual(await listed(p), [m!.at, z!.at]);
  // The latest step first.
  assert.equal(await says(p), "Added 1 test. Undo");
  await p.click("Undo", STATUS);
  assert.equal(await says(p), "Taken back. Deleted 1 test. Undo");
  assert.deepEqual(await listed(p), [z!.at]);
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [a!.at, z!.at]);
  await p.close();
});

test("choosing no file changes nothing, and a file that failed can be picked again", async () => {
  const [a, m, z] = some(3);
  const p = await b.page({
    storage: stored([a!, m!]),
    before: `{ const text = Blob.prototype.text; let n = 0; Blob.prototype.text = function () { return n++ ? text.call(this) : Promise.reject(new DOMException("gone", "NotFoundError")); }; }`,
  });
  await remove(p, a!.at);
  await p.eval((s) => { document.querySelector(s)!.dispatchEvent(new Event("change", { bubbles: true })); }, FILE);
  await p.settle();
  assert.equal(await says(p), "Deleted 1 test. Undo", "after choosing no file");
  await restore(p, file([z!]), "That file couldn't be opened. Nothing was changed. Deleted 1 test. Undo");
  assert.deepEqual(await listed(p), [m!.at]);
  // The browser reports no change if the same file is still in the field.
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.files!.length, FILE), 0, "files left in the field");
  await restore(p, file([z!]), "Added 1 test. Undo");
  assert.deepEqual(await listed(p), [m!.at, z!.at]);
  await p.close();
});

test("the same backup twice adds nothing, and works again after Delete all", async () => {
  const es = some(2);
  const p = await b.page();
  await restore(p, file(es), "Added 2 tests. Undo", "first time");
  await restore(p, file(es), "Nothing new to add. 2 tests are already here. Added 2 tests. Undo", "second time");
  await p.click("Delete all", LIST);
  assert.equal(await says(p), "Deleted 2 tests. Undo");
  await restore(p, file(es), "Added 2 tests. Undo", "after Delete all");
  assert.deepEqual(await listed(p), es.map((e) => e.at));
  await p.close();
});

test("deleting the opened test closes it, and Undo doesn't open it again", async () => {
  const [a, m] = some(2);
  const p = await b.page({ storage: stored([a!, m!]) });
  const current = () => p.eval(() => [...document.querySelectorAll<HTMLElement>("[data-at][aria-current=true]")].map((x) => +x.dataset.at!));
  await p.eval((at) => document.querySelector<HTMLElement>(`[data-at="${at}"]`)!.click(), m!.at);
  await p.until(() => document.querySelector("#opened")?.textContent === "Saved result");
  assert.deepEqual(await current(), [m!.at]);
  await remove(p, m!.at);
  assert.equal(await p.count("#opened"), 0, "still open after Delete");
  assert.equal(await p.eval(() => location.hash), "");
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [a!.at, m!.at]);
  assert.deepEqual(await current(), []);
  assert.equal(await p.count("#opened"), 0, "open after Undo");
  await p.close();
});

/** The two picked tests, and the Download row about them. */
const compared = (p: Page): Promise<{ before: number; after: number; download: string[] }> => p.eval((s) => {
  const d = [...document.querySelectorAll(`${s} details`)].find((x) => x.querySelector("summary")!.textContent === "Compare two tests")!;
  const [x, y] = [...d.querySelectorAll("select")].map((e) => +e.value);
  const tr = [...d.querySelectorAll("tbody tr")].find((r) => r.querySelector("th")!.textContent === "Download");
  return { before: x!, after: y!, download: [...(tr?.querySelectorAll("td") ?? [])].map((c) => c.textContent!.replace(/\s+/g, " ").trim()) };
}, LIST);
const pick = (p: Page, which: "Before" | "After", at: number) => p.fill(`${LIST} label:nth-of-type(${which === "Before" ? 1 : 2}) select`, `${at}`);

test("comparing goes on with other tests when a picked one is deleted", async () => {
  const [a, m, y, z] = some(4);
  const p = await b.page({ storage: stored([a!, m!, y!, z!]) });
  await p.click("Compare two tests", LIST);
  await pick(p, "Before", z!.at);
  await pick(p, "After", y!.at);
  assert.deepEqual(await compared(p), { before: z!.at, after: y!.at, download: ["400 Mbps", "300 Mbps", "▼ Worse:25% slower"] }, "as picked");
  await remove(p, z!.at);
  assert.deepEqual(await compared(p), { before: a!.at, after: y!.at, download: ["100 Mbps", "300 Mbps", "▲ Better:200% faster"] }, "Before deleted");
  await remove(p, y!.at);
  assert.deepEqual(await compared(p), { before: m!.at, after: a!.at, download: ["200 Mbps", "100 Mbps", "▼ Worse:50% slower"] }, "both deleted");
  await p.click("Undo", STATUS);
  assert.deepEqual(await compared(p), { before: a!.at, after: y!.at, download: ["100 Mbps", "300 Mbps", "▲ Better:200% faster"] }, "After is back");
  await p.close();
});

test("picking only After compares it with the test before it, not with a newer one", async () => {
  const es = some(5);
  const p = await b.page({ storage: stored(es) });
  await p.click("Compare two tests", LIST);
  await pick(p, "After", es[3]!.at);
  assert.deepEqual(await compared(p), { before: es[4]!.at, after: es[3]!.at, download: ["500 Mbps", "400 Mbps", "▼ Worse:20% slower"] });
  await pick(p, "After", es[4]!.at); // the oldest has none before it
  assert.deepEqual(await compared(p), { before: es[0]!.at, after: es[4]!.at, download: ["100 Mbps", "500 Mbps", "▲ Better:400% faster"] });
  await p.close();
});

test("a restored backup can be taken back, and keeps what came since", async () => {
  const [a, m, y, z] = some(4);
  const p = await b.page({ storage: stored([m!, z!]) });
  await restore(p, file([a!, { ...m!, name: "Attic" }, y!]), "Added 2 tests and a name for 1 test. 1 test is already here. Undo");
  assert.match(await row(p, m!.at), /Attic/);
  await start(p);
  const now = await finish(p, 150);
  await p.click("Undo", STATUS);
  assert.equal(await says(p), "Taken back.");
  assert.deepEqual(await listed(p), [now, m!.at, z!.at]);
  assert.doesNotMatch(await row(p, m!.at), /Attic/);
  assert.equal(await focused(p), "Restore a backup");
  await p.reload();
  assert.deepEqual(await listed(p), [now, m!.at, z!.at], "also in storage");
  await p.close();
});

test("comparing follows the newest tests until one is picked", async () => {
  const [a, m] = some(2);
  const p = await b.page({ storage: stored([a!, m!]) });
  await p.click("Compare two tests", LIST);
  await start(p);
  const one = await finish(p, 150);
  assert.deepEqual(await compared(p), { before: a!.at, after: one, download: ["100 Mbps", "150 Mbps", "▲ Better:50% faster"] }, "nothing picked");
  await pick(p, "Before", m!.at);
  await start(p);
  const two = await finish(p, 300);
  assert.deepEqual(await compared(p), { before: m!.at, after: two, download: ["200 Mbps", "300 Mbps", "▲ Better:50% faster"] }, "Before picked");
  await pick(p, "Before", two);
  assert.deepEqual(await compared(p), { before: two, after: one, download: ["300 Mbps", "150 Mbps", "▼ Worse:50% slower"] }, "newest picked as Before");
  await pick(p, "After", two);
  assert.deepEqual(await compared(p), { before: two, after: two, download: [] }, "the same one twice");
  assert.match(await p.text(LIST), /Pick two different tests\./);
  await remove(p, two);
  assert.deepEqual(await compared(p), { before: a!.at, after: one, download: ["100 Mbps", "150 Mbps", "▲ Better:50% faster"] }, "that one deleted");
  await p.close();
});

test("two tests at 1:30 in the night the clocks go back are kept apart", async () => {
  const early = entry(Date.UTC(2026, 10, 1, 5, 30), { download: 100 });
  const late = entry(Date.UTC(2026, 10, 1, 6, 30), { download: 200 });
  const p = await b.page({ storage: stored([late, early]) });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await p.reload();
  const times = await p.eval(() => [...document.querySelectorAll("[data-at]")].map((x) => x.textContent));
  assert.equal(times[0], times[1], "the test needs two that read the same");
  await remove(p, early.at);
  assert.deepEqual(await listed(p), [late.at]);
  await p.click("Undo", STATUS);
  assert.deepEqual(await listed(p), [late.at, early.at]);
  assert.equal(await focused(p), early.at);
  await p.close();
});

test("files are named by the clock of the moment, across the start of summer time", async () => {
  const [a, m] = some(2);
  const p = await b.page({
    storage: stored([a!, m!]),
    before: `window.files = []; { const make = URL.createObjectURL; URL.createObjectURL = (x) => { window.blob = x; return make.call(URL, x); };
      const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) window.files.push([this.download, window.blob]); else click.call(this); }; }`,
  });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await clock(p, Date.UTC(2027, 2, 14, 6, 59, 5));
  await p.click("Back up", LIST);
  await remove(p, a!.at);
  await clock(p, Date.UTC(2027, 2, 14, 7, 0, 5));
  await p.click("Export CSV", LIST);
  const files = await p.eval(async () => Promise.all((window as any).files.map(async ([name, x]: [string, Blob]) => [name, await x.text()]))) as [string, string][];
  assert.deepEqual(files.map((f) => f[0]), ["speed-tests-backup-2027-03-14-0159.json", "speed-tests-2027-03-14-0300.csv"]);
  assert.deepEqual(files[1]![1].trimEnd().split("\r\n").slice(1).map((l) => l.split(",")[0]), [new Date(m!.at).toISOString()], "tests in the CSV");
  // The backup is from before the deletion, so it brings the test back.
  await restore(p, files[0]![1], "Added 1 test. 1 test is already here. Undo");
  assert.deepEqual(await listed(p), [a!.at, m!.at]);
  await p.close();
});

test("showing all tests by keyboard keeps the focus", async () => {
  const p = await b.page({ storage: stored(some(12)) });
  await p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((x) => x.textContent === "Show all 12")!.focus(), LIST);
  await p.key("Enter");
  assert.equal((await listed(p)).length, 12);
  assert.equal(await focused(p), some(12)[10]!.at, "on the first test that came into view");
  await p.click("Show latest 10", LIST);
  assert.equal((await listed(p)).length, 10);
  assert.equal(await focused(p), "Show all 12");
  await p.close();
});

test("the list is newest first, also after the clock was set back", async () => {
  const [a, m] = some(2);
  const p = await b.page({ storage: stored([a!, m!]) });
  await clock(p, a!.at - HOUR / 2);
  await start(p);
  const now = await finish(p, 321);
  const live = await listed(p);
  await p.reload();
  const reloaded = await listed(p);
  await p.close();
  assert.deepEqual(reloaded, [a!.at, now, m!.at], "after a reload");
  assert.deepEqual(live, reloaded, "before the reload");
});
