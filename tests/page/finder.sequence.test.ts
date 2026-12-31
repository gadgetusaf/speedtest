// The problem finder's row: things that happen twice, out of order, halfway or
// after a reload; clocks; and what keyboard, screen reader and phone users get.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Fault, Found, Hour, Outage } from "../../web/finder.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { found, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const ROW = "section[aria-labelledby=finder]";
const INPUT = `${ROW} input[type=file]`;
const STATUS = `${ROW} [role=status]`;
const KEY = "speedtest.finder";
const DAMAGED = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";
const REPLACED = "These results are from another finder, so they replaced the ones here.";

const T = Date.UTC(2026, 5, 10, 12);
const hour = (n: number, more: Partial<Hour> = {}): Hour =>
  ({ at: T + n * HOUR, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const out = (n: number, seconds: number, fault: Fault = "line"): Outage => ({ start: T + n * HOUR, end: T + n * HOUR + seconds * 1000, fault });
/** Watched for `hours` hours without an outage, so each length is easy to tell apart. */
const results = (id: string, hours: number, more: Partial<Found> = {}): Found =>
  ({ id, made: T + hours * HOUR, outages: [], hours: Array.from({ length: hours }, (_, i) => hour(i)), ...more });
const file = (f: Found) => JSON.stringify({ app: "speedtest-finder", version: 1, ...f });
const watched = (hours: number) => `Watched for ${hours} h: no outages.`;

const open = (have: Found | null, o: PageOptions = {}) => b.page({ ...o, storage: { ...(have && { [KEY]: found(have) }), ...o.storage } });
const says = (p: Page, text: string) => p.eval((s, t) => [...document.querySelectorAll<HTMLElement>(`${s} p`)].some((e) => e.innerText === t), ROW, text);
/** The line that sums the results up, or "" if there are none. */
const summary = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} p`)].map((e) => e.innerText).find((t) => /^(Watched for|Nothing was watched)/.test(t)) ?? "", ROW);
const status = async (p: Page) => (await p.text(STATUS)).trim();
const untilStatus = (p: Page, text: string) => p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.trim() === t, STATUS, text);
const focused = (p: Page) => p.eval(() => document.activeElement?.textContent!.trim());
/** Hours in what is saved; null if nothing is. */
const savedAs = async (p: Page) => { const f = await p.saved(KEY); return f && { id: f.id, made: f.made, hours: f.hours.map((h: number[]) => (h[0]! - T) / HOUR) }; };
const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");
/** For cases about something else than the exact words. */
const untilSaid = (p: Page) => p.until((s) => document.querySelector<HTMLElement>(s)!.innerText.trim(), STATUS);
/** Fixed place and language, whatever this computer has. */
async function newYork(p: Page) {
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.reload();
}
/** Files are read only when the test says so: `finish(id)`. */
const SLOW_FILES = `{
  const read = File.prototype.text; const waiting = {};
  File.prototype.text = async function () { const t = await read.call(this); await new Promise((r) => (waiting[JSON.parse(t).made] = r)); return t; };
  window.finish = (made) => { if (!waiting[made]) return false; waiting[made](); return true; };
}`;
const finish = async (p: Page, f: Found) => { await p.until((m) => (window as any).finish(m), f.made); await p.settle(); };
const NO_ROOM = `window.full = false; { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) {
  if (window.full && k === "${KEY}") throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); }; }`;

test("the first results are added, and the next ones update them", async () => {
  const p = await open(null);
  const said: string[] = [];
  for (const hours of [2, 3]) {
    await p.upload(INPUT, file(results("PI", hours)));
    await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.includes(t), ROW, watched(hours));
    said.push(await status(p));
  }
  await p.close();
  assert.deepEqual(said, ["Results added.", "Results updated."]);
});

test("of two files read at once, the one chosen last stays", async () => {
  const p = await open(null, { before: SLOW_FILES });
  const [first, last] = [results("FIRST", 2), results("LAST", 5)];
  await p.upload(INPUT, file(first));
  await p.upload(INPUT, file(last));
  await finish(p, last);
  await untilSaid(p);
  await finish(p, first);
  const got = { shown: await summary(p), saved: (await savedAs(p))?.id };
  await p.close();
  assert.deepEqual(got, { shown: watched(5), saved: "LAST" });
});

test("two files of one finder add up, though the newer is read first", async () => {
  const p = await open(null, { before: SLOW_FILES });
  const older = results("PI", 2);
  const newer = results("PI", 5, { hours: [hour(3), hour(4)] });
  await p.upload(INPUT, file(older));
  await p.upload(INPUT, file(newer));
  await finish(p, newer);
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.includes(t), ROW, watched(2));
  await finish(p, older);
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.includes(t), ROW, watched(4));
  assert.deepEqual(await savedAs(p), { id: "PI", made: newer.made, hours: [0, 1, 3, 4] });
  await p.close();
});

test("removing and undoing by keyboard keeps the focus and gives everything back", async () => {
  const have = results("PI", 3, { outages: [out(1, 65)] });
  const p = await open(have);
  const kept = await p.saved(KEY);
  await p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((e) => e.textContent === "Remove results")!.focus(), ROW);
  await p.key("Enter");
  assert.equal(await status(p), "Finder results removed. Undo");
  assert.equal(await focused(p), "Undo");
  assert.equal(await p.eval((k) => localStorage.getItem(k), KEY), null, "removed from storage too");
  assert.equal(await summary(p), "");
  await p.key("Enter");
  assert.equal(await focused(p), "Open newer results");
  assert.equal(await status(p), "");
  assert.equal(await summary(p), "Watched for 3 h: 1 outage, 1 min 5 s in total. 1 from the line or provider.");
  assert.deepEqual(await p.saved(KEY), kept);
  await p.close();
});

test("after two replacements, undo goes back one step, and that lasts", async () => {
  const p = await open(results("ONE", 1));
  for (const f of [results("TWO", 2), results("THREE", 3)]) {
    await p.upload(INPUT, file(f));
    await p.until((s, t) => [...document.querySelectorAll<HTMLElement>(`${s} p`)].some((e) => e.innerText === t), ROW, watched(f.hours.length));
    assert.equal(await status(p), `${REPLACED} Undo`, f.id);
  }
  await p.click("Undo", ROW);
  assert.equal(await summary(p), watched(2));
  assert.equal(await p.count(`${STATUS} button`), 0, "nothing more to undo");
  await p.reload();
  assert.equal(await summary(p), watched(2));
  assert.equal((await savedAs(p))!.id, "TWO");
  await p.close();
});

test("results that can't be saved are shown with a warning, and can be saved later", async () => {
  const p = await open(null, { before: NO_ROOM });
  await p.eval(() => void ((window as any).full = true));
  await p.upload(INPUT, file(results("PI", 3)));
  assert.match(await untilSaid(p), / This browser couldn't save them, so they'll be gone when you close the page\.$/);
  assert.equal(await summary(p), watched(3));
  assert.equal(await p.saved(KEY), null);
  await p.eval(() => void ((window as any).full = false));
  await p.upload(INPUT, file(results("PI", 3)));
  await untilStatus(p, "Results updated.");
  await p.reload();
  assert.equal(await summary(p), watched(3));
  await p.close();
});

test("undo says so if what it brings back can't be saved", async () => {
  const p = await open(results("PI", 3), { before: NO_ROOM });
  await p.click("Remove results", ROW);
  await p.eval(() => void ((window as any).full = true));
  await p.click("Undo", ROW);
  const shown = await summary(p);
  const said = await status(p);
  await p.reload();
  const later = await summary(p);
  await p.close();
  assert.equal(shown, watched(3));
  assert.equal(later, "", "the premise: they weren't saved");
  assert.match(said, /couldn't save/);
});

test("a file that breaks off while being read changes nothing, and can be picked again", async () => {
  const p = await open(results("PI", 2), {
    before: `{ const read = File.prototype.text; let first = true; File.prototype.text = function () { if (!first) return read.call(this); first = false; return Promise.reject(new DOMException("gone", "NotReadableError")); }; }`,
  });
  await p.upload(INPUT, file(results("PI", 4)));
  await untilStatus(p, DAMAGED);
  assert.equal(await summary(p), watched(2));
  assert.deepEqual((await savedAs(p))!.hours, [0, 1]);
  // Browsers say nothing when the same file is chosen again, unless the field was emptied.
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, INPUT), "");
  await p.upload(INPUT, file(results("PI", 4)));
  await untilStatus(p, "Results updated.");
  assert.equal(await summary(p), watched(4));
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, INPUT), "", "after a good file");
  await p.close();
});

test("a cancelled choice or a wrong file doesn't cost the chance to undo a removal", async () => {
  const p = await open(results("PI", 3));
  await p.click("Remove results", ROW);
  await p.eval((s) => void document.querySelector(s)!.dispatchEvent(new Event("change", { bubbles: true })), INPUT);
  await p.settle();
  assert.equal(await status(p), "Finder results removed. Undo", "cancelled");
  await p.upload(INPUT, "{}");
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.startsWith(t), STATUS, DAMAGED);
  await p.click("Undo", ROW);
  assert.equal(await summary(p), watched(3));
  assert.deepEqual((await savedAs(p))!.hours, [0, 1, 2]);
  await p.close();
});

test("opening a file after a removal ends the offer to undo it", async () => {
  const p = await open(results("OLD", 3));
  await p.click("Remove results", ROW);
  await p.upload(INPUT, file(results("NEW", 2)));
  await p.until((s, t) => document.querySelector<HTMLElement>(s)!.innerText.includes(t), ROW, watched(2));
  assert.equal(await p.count(`${STATUS} button`), 0, "undo would throw away the new file");
  assert.equal(await summary(p), watched(2));
  await p.close();
});

test("undo doesn't throw away results that a backup brought since", async () => {
  const p = await open(results("PI", 2));
  await p.click("Remove results", ROW);
  const { hours, ...rest } = results("PI", 6);
  const packed = { ...rest, hours: hours.map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing]) };
  await p.upload("section[aria-labelledby=history] input[type=file]", JSON.stringify({ app: "speedtest", version: 1, tests: [], finder: packed }));
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText.includes("Watched for"), ROW);
  const restored = await summary(p);
  if (await p.count(`${STATUS} button`)) await p.click("Undo", ROW);
  const then = await summary(p);
  await p.close();
  assert.equal(restored, watched(6));
  assert.equal(then, watched(6));
});

test("results another tab saved are still there after opening a file here", async () => {
  const p = await open(null);
  // A frame of this site is another window to the browser, so the page gets a real storage event.
  await p.eval((k, v) => {
    const other = document.body.appendChild(document.createElement("iframe"));
    window.addEventListener("storage", () => void ((window as any).told = true));
    other.contentWindow!.localStorage.setItem(k, v);
  }, KEY, found(results("PI", 2)));
  await p.until(() => (window as any).told);
  await p.upload(INPUT, file(results("PI", 5, { hours: [hour(3), hour(4)] })));
  await untilSaid(p);
  const got = await savedAs(p);
  await p.close();
  assert.deepEqual(got!.hours, [0, 1, 3, 4]);
});

test("periods count back from the file, whatever this computer's clock says", async () => {
  const have = results("PI", 0, { made: T + 48 * HOUR, hours: [hour(0), hour(46), hour(47)], outages: [out(0.5, 10), out(46.5, 20, "home")] });
  const day = "Watched for 2 h: 1 outage, 20 s in total. 1 at home.";
  const all = "Watched for 3 h: 2 outages, 30 s in total. 1 at home, 1 from the line or provider.";
  for (const years of [-3, 3]) {
    const p = await open(have, { before: `window.__skew = ${T + years * 365 * 24 * HOUR} - Date.now();` });
    for (const [days, text] of [["1", day], ["7", all], ["30", all], ["1", day], ["0", all]] as const) {
      await p.fill(`${ROW} select`, days);
      assert.equal(await summary(p), text, `clock off by ${years} years, last ${days} days`);
    }
    await p.close();
  }
});

test("the long list opens and closes by keyboard, and a newer file closes it", async () => {
  const outages = Array.from({ length: 10 }, (_, i) => out(i / 10, i + 1));
  const have = results("PI", 2, { outages });
  const p = await open(have);
  const lasts = () => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} tbody tr td:last-child`)].map((e) => e.innerText), ROW);
  const newest = (n: number, from = 10) => Array.from({ length: n }, (_, i) => `${from - i} s`);
  assert.deepEqual(await lasts(), newest(8));
  await p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((e) => e.textContent === "Show all 10")!.focus(), ROW);
  await p.key("Enter");
  assert.deepEqual(await lasts(), newest(10));
  assert.equal(await focused(p), "Show latest 8");
  await p.key("Enter");
  assert.deepEqual(await lasts(), newest(8));
  assert.equal(await focused(p), "Show all 10");
  await p.key("Enter");
  await p.upload(INPUT, file({ ...have, made: have.made + 1, outages: [...outages, out(1.5, 11)] }));
  await untilStatus(p, "Results updated.");
  assert.deepEqual(await lasts(), newest(8, 11));
  assert.equal(await p.count(`${ROW} button`), 3);
  await p.click("Show all 11", ROW);
  await p.close();
});

test("the hour that comes twice when summer time ends is listed twice", async () => {
  // New York, 1 November 2026: 1:00 to 2:00 came at 5:00 and again at 6:00 UTC.
  const first = Date.UTC(2026, 10, 1, 5);
  const lossy = { steps: [[1800, 0, 0], [1800, 0, 0], [1800, 180, 0]], lost: 180, providerPing: 8 };
  const calm = { steps: [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]], providerPing: 8 };
  const p = await open({
    id: "PI", made: first + 3 * HOUR,
    outages: [{ start: first + HOUR / 2, end: first + 1.5 * HOUR, fault: "beyond" }],
    hours: [hour(0, { ...calm, at: first - HOUR }), hour(0, { ...lossy, at: first }), hour(0, { ...lossy, at: first + HOUR, steps: [[1800, 0, 0], [1800, 0, 0], [1800, 360, 0]] }), hour(0, { ...calm, at: first + 2 * HOUR })],
  });
  await newYork(p);
  await p.click("Hours with lost or slow pings", ROW);
  const rows = await p.eval((s) => [...document.querySelectorAll(`${s} table`)].map((t) => [...t.querySelectorAll("tbody tr")].map((r) => [...r.children].map((c) => (c as HTMLElement).innerText))), ROW);
  assert.deepEqual(rows.map((t) => t.map((r) => r.map(plain))), [
    [["Nov 1, 2026, 1:30 AM", "Provider's network or beyond", "1 h"]],
    [["Nov 1, 2026, 1:00 AM", "In the provider's network or beyond", "20% lost"], ["Nov 1, 2026, 1:00 AM", "In the provider's network or beyond", "10% lost"]],
  ]);
  await p.close();
});

test("a row opened later on a phone fits, and turning it redraws the timeline", async () => {
  const p = await open(results("PI", 3, { outages: [out(1, 60)] }), { width: 375, open: [] });
  await newYork(p);
  await p.eval(() => document.querySelector<HTMLElement>("#finder")!.click());
  await p.until((s) => {
    const svg = document.querySelector<SVGSVGElement>(`${s} svg[role=img]`)!;
    return svg.parentElement!.clientWidth > 250 && svg.width.baseVal.value === svg.parentElement!.clientWidth;
  }, ROW);
  const picture = () => p.eval((s) => {
    const svg = document.querySelector<SVGSVGElement>(`${s} svg[role=img]`)!;
    const ends = [...svg.querySelectorAll<SVGTextElement>(":scope > text")].slice(-2);
    const box = svg.getBoundingClientRect();
    return { drawn: svg.width.baseVal.value, room: svg.parentElement!.clientWidth, ends: ends.map((e) => e.textContent!), inside: ends.every((e) => e.getBoundingClientRect().right <= box.right + 1), apart: ends[0]!.getBoundingClientRect().right < ends[1]!.getBoundingClientRect().left, over: document.documentElement.scrollWidth - innerWidth };
  }, ROW);
  const phone = await picture();
  assert.deepEqual({ ...phone, drawn: 0, room: 0 }, { drawn: 0, room: 0, ends: ["6/10/2026", "6/10/2026"], inside: true, apart: true, over: 0 });
  assert.equal(phone.drawn, phone.room);
  await p.resize(812, 375);
  await p.until((s, w) => document.querySelector<SVGSVGElement>(`${s} svg[role=img]`)!.width.baseVal.value > w, ROW, phone.drawn);
  const turned = await picture();
  assert.equal(turned.drawn, turned.room);
  assert.deepEqual(turned.ends.map(plain), ["Jun 10, 2026, 8:00 AM", "Jun 10, 2026, 11:00 AM"]);
  assert.ok(turned.apart && turned.over === 0, JSON.stringify(turned));
  await p.close();
});

test("screen readers hear changes in one lasting place, and the picture's name follows its content", async () => {
  const p = await open(null);
  await p.eval((s) => void ((window as any).region = document.querySelector(s)), STATUS);
  const name = () => p.eval((s) => document.querySelector(`${s} [role=img]`)!.getAttribute("aria-label"), ROW);
  const same = () => p.eval((s) => (window as any).region === document.querySelector(s) && document.querySelectorAll(s).length === 1, STATUS);
  await p.upload(INPUT, file(results("PI", 2)));
  await untilSaid(p);
  assert.ok(await same(), "after adding");
  assert.equal(await name(), "Timeline of outages by where the problem was. The lists below have each one.");
  // The finder was updated, and now counts pings per step.
  const steps = [[1800, 0, 0], [1800, 0, 0], [1800, 0, 0]];
  await p.upload(INPUT, file(results("PI", 3, { hours: [hour(2, { steps, providerPing: 8 })] })));
  await untilStatus(p, "Results updated.");
  assert.ok(await same(), "after updating");
  assert.equal(await name(), "Timeline of outages, lost pings and slow pings by where the problem was. The lists below have each one.");
  assert.ok(await says(p, "In none of 1 hour at least 1% of pings got lost."));
  await p.click("Remove results", ROW);
  assert.ok(await same(), "after removing");
  await p.close();
});

test("an outage still going on, or after a clock set back, is drawn inside the timeline", async () => {
  const going = results("PI", 720, { outages: [{ start: T + 720 * HOUR - 4000, end: T + 720 * HOUR, fault: "line" }] });
  const back = results("PI", 3, { made: T - 5 * HOUR, outages: [out(2, 30)] });
  for (const [what, have] of [["going on", going], ["clock set back", back]] as const) {
    const p = await open(have);
    const r = await p.eval((s) => {
      const svg = document.querySelector(`${s} svg[role=img]`)!.getBoundingClientRect();
      const bars = [...document.querySelectorAll(`${s} svg[role=img] rect:has(title)`)].map((e) => e.getBoundingClientRect());
      return bars.map((x) => ({ wide: x.width >= 3, inside: x.left >= svg.left && x.right <= svg.right + 0.01 }));
    }, ROW);
    assert.deepEqual(r, [{ wide: true, inside: true }], what);
    await p.close();
  }
});

test("a wrong file doesn't bring back an Undo that would throw away a backup's results", async () => {
  const p = await open(results("PI", 2));
  await p.click("Remove results", ROW);
  const { hours, ...rest } = results("PI", 6);
  const packed = { ...rest, hours: hours.map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing]) };
  await p.upload("section[aria-labelledby=history] input[type=file]", JSON.stringify({ app: "speedtest", version: 1, tests: [], finder: packed }));
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText.includes("Watched for"), ROW);
  await p.upload(INPUT, "{}");
  await untilStatus(p, DAMAGED);
  assert.equal(await p.count(`${STATUS} button`), 0);
  assert.equal(await summary(p), watched(6));
  await p.close();
});

test("results that couldn't be saved aren't called saved", async () => {
  const p = await open(null, { before: NO_ROOM });
  const claims = () => p.eval((s) => document.querySelector<HTMLElement>(s)!.innerText.includes("saved only in this browser"), ROW);
  await p.eval(() => void ((window as any).full = true));
  await p.upload(INPUT, file(results("PI", 3)));
  await untilSaid(p);
  assert.equal(await claims(), false);
  await p.eval(() => void ((window as any).full = false));
  await p.upload(INPUT, file(results("PI", 3)));
  await untilStatus(p, "Results updated.");
  assert.equal(await claims(), true);
  await p.close();
});
