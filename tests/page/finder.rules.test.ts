// What the problem finder's row promises: each branch, and both sides of each limit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Found, Hour, Outage } from "../../web/finder.ts";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { found, HOUR } from "./samples.ts";

process.env.TZ = "UTC"; // Chrome takes it over
let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const ROW = "section[aria-labelledby=finder]";
const FILE = `${ROW} input[type=file]`;
const DAY = 24 * HOUR;
/** Long past, so that nothing may count back from today. */
const MADE = Date.UTC(2025, 5, 10, 12);
const DAMAGED = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";

const hour = (at: number, more: Partial<Hour> = {}): Hour =>
  ({ at, watched: HOUR, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
/** Pings sent, lost and slow, to the router, the provider and the internet. */
const pings = (router: number[], provider: number[], internet: number[]) => ({ providerPing: 8, steps: [router, provider, internet] });
const FINE = [1800, 0, 0];
const out = (start: number, seconds: number, fault: Outage["fault"] = "line", more: Partial<Outage> = {}): Outage => ({ start, end: start + seconds * 1000, fault, ...more });
const results = (more: Partial<Found> = {}): Found => ({ id: "HOME", made: MADE, outages: [], hours: [hour(MADE - 2 * HOUR), hour(MADE - HOUR)], ...more });
const file = (f: Found) => JSON.stringify({ app: "speedtest-finder", version: 1, ...f });
/** `n` outages of 5 s, a minute apart, the last one 10 minutes before the end. */
const many = (n: number) => Array.from({ length: n }, (_, i) => out(MADE - (9 + n - i) * 60_000, 5));

/** A page in US English, with these results already saved. */
async function open(f: Found | null, more: PageOptions = {}): Promise<Page> {
  const p = await b.page({ open: ["finder"], ...(f && { storage: { "speedtest.finder": found(f) } }), ...more });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.reload();
  return p;
}
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
const says = async (p: Page) => plain(await p.text(ROW));
const status = async (p: Page) => plain(await p.text(`${ROW} [role=status]`));
const buttons = (p: Page) => p.eval((r) => [...document.querySelectorAll(`${r} button`)].map((x) => x.textContent!.trim()), ROW);
const focused = (p: Page) => p.eval(() => document.activeElement!.textContent!.trim());
/** What the page says after a first file. */
const FIRST = /^Results added\./;
/** Opens a file, and waits for what the page should say about it. */
async function pick(p: Page, content: string, message: string | RegExp): Promise<void> {
  await p.upload(FILE, content);
  await heard(p, message);
}
async function heard(p: Page, message: string | RegExp): Promise<void> {
  const fits = (s: string) => (typeof message === "string" ? s === message : message.test(s));
  let now = await status(p);
  for (let i = 0; i < 150 && !fits(now); i++) {
    await p.settle();
    await sleep(20);
    now = await status(p);
  }
  if (typeof message === "string") assert.equal(now, message);
  else assert.match(now, message);
}
const period = (p: Page, days: number) => p.fill(`${ROW} select`, `${days}`);
/** Rows of the table whose first column has this name. */
const table = (p: Page, first: string) => p.eval((r, first) => {
  const t = [...document.querySelectorAll(`${r} table`)].find((t) => t.querySelector("th")!.textContent === first);
  return [...(t?.querySelectorAll("tbody tr") ?? [])].map((tr) => [...tr.children].map((c) => c.textContent!.replace(/\s+/g, " ").trim()));
}, ROW, first);
interface Mark { lane: string; title: string; left: number; right: number }
/** The timeline: its lanes, and what is drawn in them, from 0 (start) to 1 (end). */
const timeline = (p: Page) => p.eval((r) => {
  const svg = document.querySelector(`${r} svg[role=img]`)!;
  const rects = [...svg.querySelectorAll("rect")];
  const texts = [...svg.querySelectorAll("text")];
  const box = (e: Element) => e.getBoundingClientRect();
  const start = Math.min(...rects.map((e) => box(e).left));
  const end = box(svg).right;
  const marks = rects.map((e) => {
    const [a, mid] = [box(e), (box(e).top + box(e).bottom) / 2];
    const lane = texts.find((t) => box(t).top <= mid && box(t).bottom >= mid)?.textContent ?? "none";
    return { lane, title: (e.querySelector("title")?.textContent ?? "").replace(/\s+/g, " "), left: (a.left - start) / (end - start), right: (a.right - start) / (end - start), px: a.width };
  });
  const words = texts.map((t) => t.textContent!.replace(/\s+/g, " "));
  return { label: svg.getAttribute("aria-label")!, lanes: words.slice(0, -2), ends: words.slice(-2), marks };
}, ROW);
function near(mark: Mark, left: number, right: number, what: string): void {
  assert.ok(Math.abs(mark.left - left) < 0.002 && Math.abs(mark.right - right) < 0.002, `${what}: ${mark.left} to ${mark.right}, not ${left} to ${right}`);
}

test("without results there is only what the finder is and a way to open its file", async () => {
  const p = await open(null);
  assert.deepEqual(await buttons(p), ["Open its results"]);
  assert.equal(await p.count(`${ROW} :is(select, table, svg[role=img], details details details)`), 0);
  assert.equal(await p.eval((r) => [...document.querySelectorAll<HTMLAnchorElement>(`${r} a`)].find((a) => a.textContent === "How to get it")?.href, ROW), "https://github.com/gadgetusaf/speedtest#problem-finder");
  await p.close();
});

test("a first file shows its totals, outages from the newest on, and pings, and is kept", async () => {
  const p = await open(null);
  const f = results({ outages: [
    out(MADE - 100 * 60_000, 65, "home", { offline: true }), out(MADE - 90 * 60_000, 3600, "outside", { vpn: true }), out(MADE - 20 * 60_000, 3, "line"),
  ] });
  await pick(p, file(f), FIRST);
  const text = await says(p);
  assert.ok(text.includes("Watched for 2 h: 3 outages, 1 h 1 min in total. 1 at home, 1 from the line or provider, 1 other."), text);
  assert.ok(text.endsWith("Typical ping 12 ms to the internet and 3.0 ms to the router, with 0.0% of pings lost. Results up to Jun 10, 2025, 12:00 PM, saved only in this browser."), text);
  assert.deepEqual(await table(p, "Started"), [
    ["Jun 10, 2025, 11:40 AM", "Modem, line or provider", "3 s"],
    ["Jun 10, 2025, 10:30 AM", "After your router, perhaps the VPN", "1 h"],
    ["Jun 10, 2025, 10:20 AM", "At home: the computer had no network", "1 min 5 s"],
  ]);
  assert.deepEqual(await buttons(p), ["Open newer results", "Remove results"]);
  await p.reload();
  assert.ok((await says(p)).includes("Watched for 2 h: 3 outages"), "after a reload");
  await p.close();
});

test("the first results are called added, not updated", async () => {
  const p = await open(null);
  await pick(p, file(results()), FIRST);
  const said = await status(p);
  await p.close();
  assert.equal(said, "Results added.");
});

test("8 outages are all listed; of 9 the oldest waits behind a button", async () => {
  const eight = await open(results({ outages: many(8) }));
  assert.equal((await table(eight, "Started")).length, 8);
  assert.deepEqual(await buttons(eight), ["Open newer results", "Remove results"]);
  await eight.close();

  const p = await open(results({ outages: many(9) }));
  const times = async () => (await table(p, "Started")).map((r) => r[0]!.split(", ")[2]);
  const latest = ["11:50 AM", "11:49 AM", "11:48 AM", "11:47 AM", "11:46 AM", "11:45 AM", "11:44 AM", "11:43 AM"];
  assert.deepEqual(await times(), latest);
  await p.click("Show all 9", ROW);
  assert.deepEqual(await times(), [...latest, "11:42 AM"]);
  await p.click("Show latest 8", ROW);
  assert.deepEqual(await times(), latest);
  // Another file starts with its latest 8 again.
  await p.click("Show all 9", ROW);
  await pick(p, file(results({ made: MADE + 1000, outages: many(12) })), "Results updated.");
  assert.equal((await table(p, "Started")).length, 8);
  assert.ok((await buttons(p)).includes("Show all 12"));
  await p.close();
});

test("a period counts back from when the file was written, to the millisecond", async () => {
  const edge = (days: number, late: number) => ({ ...out(0, 0, "line"), start: MADE - days * DAY - 60_000 + late, end: MADE - days * DAY + late });
  // At each limit one outage and one hour end just on it (outside), and one a moment later (inside).
  const f = results({
    outages: [30, 7, 1].flatMap((d) => [{ ...edge(d, 0), start: MADE - d * DAY - 90_000 }, edge(d, 1)]),
    hours: [...[30, 7, 1].flatMap((d) => [hour(MADE - d * DAY - 2 * HOUR), hour(MADE - d * DAY - HOUR + 1)]), hour(MADE - HOUR)],
  });
  const p = await open(f);
  assert.deepEqual(await p.eval((r) => [...document.querySelector<HTMLSelectElement>(`${r} select`)!.options].map((o) => o.text), ROW), ["Last day", "Last 7 days", "Last 30 days", "Everything"]);
  assert.equal(await p.eval((r) => document.querySelector<HTMLSelectElement>(`${r} select`)!.selectedOptions[0]!.text, ROW), "Last 30 days");
  for (const [days, outages, hours] of [[30, 5, 6], [1, 1, 2], [7, 3, 4], [0, 6, 7]] as const) {
    await period(p, days);
    assert.equal((await table(p, "Started")).length, outages, `outages in ${days} days`);
    const n = outages === 1 ? "1 outage," : `${outages} outages,`;
    assert.ok((await says(p)).includes(`Watched for ${hours} h: ${n}`), `${days} days: ${await says(p)}`);
  }
  await p.close();
});

test("a period in which nothing was watched says so, and the others stay in reach", async () => {
  const at = MADE - 40 * DAY;
  const p = await open(results({ outages: [out(at, 5)], hours: [hour(at)] }));
  assert.ok((await says(p)).includes("Nothing was watched in this period. Results up to Jun 10, 2025, 12:00 PM"), await says(p));
  assert.equal(await p.count(`${ROW} :is(table, svg[role=img])`), 0);
  await period(p, 0);
  assert.ok((await says(p)).includes("Watched for 1 h: 1 outage, 5 s in total. 1 from the line or provider."), await says(p));
  assert.equal(await p.count(`${ROW} svg[role=img]`), 1);
  await p.close();
});

test("a newer file of the same finder adds to the results without doubling them", async () => {
  const p = await open(results({ outages: [out(MADE - 90 * 60_000, 5), out(MADE - 60_000, 60, "unclear")] }));
  await pick(p, file(results({ made: MADE + HOUR, outages: [out(MADE - 60_000, 300, "home")], hours: [hour(MADE - HOUR), hour(MADE)] })), "Results updated.");
  assert.deepEqual((await table(p, "Started")).map((r) => r.slice(1)), [["At home: this computer's Wi-Fi or cable, or the router", "5 min"], ["Modem, line or provider", "5 s"]]);
  assert.ok((await says(p)).includes("Watched for 3 h: 2 outages, 5 min 5 s in total."), await says(p));
  assert.ok(!(await buttons(p)).includes("Undo"));
  await p.close();
});

test("another finder's file replaces the results, says so, and can be undone", async () => {
  const p = await open(results({ outages: many(2) }));
  const had = await p.saved("speedtest.finder");
  await pick(p, file(results({ id: "OFFICE", outages: many(1) })), "These results are from another finder, so they replaced the ones here. Undo");
  assert.equal((await table(p, "Started")).length, 1);
  assert.equal((await p.saved("speedtest.finder")).id, "OFFICE");
  await p.click("Undo", ROW);
  assert.equal((await table(p, "Started")).length, 2);
  assert.deepEqual(await p.saved("speedtest.finder"), had);
  assert.equal(await status(p), "");
  // An update of what is here now can't bring back the other finder's.
  await pick(p, file(results({ made: MADE + 1 })), "Results updated.");
  await p.close();
});

test("removing results moves to Undo, which brings them back and returns to the start", async () => {
  const p = await open(results({ outages: many(1) }));
  const had = await p.saved("speedtest.finder");
  await p.click("Remove results", ROW);
  assert.equal(await status(p), "Finder results removed. Undo");
  assert.equal(await p.saved("speedtest.finder"), null);
  assert.deepEqual(await buttons(p), ["Open its results", "Undo"]);
  assert.equal(await p.count(`${ROW} :is(select, table, svg[role=img])`), 0);
  assert.equal(await focused(p), "Undo");
  await p.key("Enter");
  assert.deepEqual(await p.saved("speedtest.finder"), had);
  assert.equal(await status(p), "");
  assert.equal(await focused(p), "Open newer results");
  await p.close();
});

test("a wrong file or one over 5 MB changes nothing, and any file can be picked twice", async () => {
  const p = await open(results({ outages: many(1) }));
  const [had, text] = [await p.saved("speedtest.finder"), await says(p)];
  const good = file(results({ made: MADE + 1 }));
  for (const bad of [good.slice(0, -1), file(results({ hours: [] })), good.replace("speedtest-finder", "speedtest")]) {
    await pick(p, bad, DAMAGED);
    assert.deepEqual(await p.saved("speedtest.finder"), had, bad);
    assert.equal((await says(p)).replace(` ${DAMAGED}`, ""), text, bad);
    // A browser only reports a choice that differs from the last one.
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.files!.length, FILE), 0, bad);
  }
  const upload = (size: number) => p.eval((s, text, size) => {
    const e = document.querySelector<HTMLInputElement>(s)!;
    const d = new DataTransfer();
    d.items.add(new File([text, " ".repeat(size - text.length)], "finder-results.json"));
    e.files = d.files;
    e.dispatchEvent(new Event("change", { bubbles: true }));
  }, FILE, good, size);
  await p.click("Remove results", ROW); // so that the message is another one
  await upload(5_000_001);
  await heard(p, `${DAMAGED} Undo`);
  assert.equal(await p.saved("speedtest.finder"), null);
  await p.click("Undo", ROW);
  await upload(5_000_000);
  await heard(p, "Results updated.");
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.files!.length, FILE), 0);
  // Closing the file window without a choice is no choice.
  await p.eval((s) => void document.querySelector(s)!.dispatchEvent(new Event("change", { bubbles: true })), FILE);
  await p.settle();
  assert.equal(await status(p), "Results updated.");
  await p.close();
});

test("results that can't be saved are shown with a warning", async () => {
  const p = await open(null, { before: `{
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (k === "speedtest.finder") throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); };
  }` });
  const LOST = "This browser couldn't save them, so they'll be gone when you close the page.";
  await pick(p, file(results()), /^Results \w+\. This browser couldn't save them, so they'll be gone when you close the page\.$/);
  await pick(p, file(results({ made: MADE + 1, outages: many(1) })), `Results updated. ${LOST}`);
  assert.ok((await says(p)).includes("Watched for 2 h: 1 outage, 5 s in total."), await says(p));
  await pick(p, file(results({ id: "OFFICE" })), `These results are from another finder, so they replaced the ones here. ${LOST} Undo`);
  await p.close();
});

test("the timeline puts each outage at its time, in the lane of whose side it was", async () => {
  const S = MADE - 9.5 * HOUR; // the last hour is only half over
  const f = results({
    hours: [0, 1, 2, 3, 6, 7, 8, 9].map((n) => hour(S + n * HOUR)), // hours 4 and 5 weren't watched
    outages: [
      out(S + 1.9 * HOUR, 0.95 * 3600, "home"), out(S + 3 * HOUR, 0.95 * 3600, "outside"), out(S + 6.65 * HOUR, 0.95 * 3600, "outside", { vpn: true }),
      out(MADE - 3000, 3, "beyond"),
    ],
  });
  const p = await open(f);
  const t = await timeline(p);
  assert.equal(t.label, "Timeline of outages by where the problem was. The lists below have each one.");
  assert.deepEqual(t.lanes, ["At home", "Line or provider", "Other"]);
  assert.deepEqual(t.ends, ["Jun 10, 2025, 2:30 AM", "Jun 10, 2025, 12:00 PM"]);
  const outages = t.marks.filter((m) => m.title);
  assert.deepEqual(outages.map((m) => [m.lane, m.title]), [
    ["At home", "Jun 10, 2025, 4:24 AM, 57 min. At home: this computer's Wi-Fi or cable, or the router"],
    ["Line or provider", "Jun 10, 2025, 5:30 AM, 57 min. After your router"],
    ["Other", "Jun 10, 2025, 9:09 AM, 57 min. After your router, perhaps the VPN"],
    ["Line or provider", "Jun 10, 2025, 11:59 AM, 3 s. Provider's network or beyond"],
  ]);
  near(outages[0]!, 0.2, 0.3, "the first outage");
  near(outages[1]!, 3 / 9.5, 3.95 / 9.5, "the second");
  near(outages[2]!, 0.7, 0.8, "the third");
  // Seconds in hours would be too thin to see. It must not stick out at the end either.
  assert.ok(outages[3]!.px >= 3 && Math.abs(outages[3]!.right - 1) < 0.002, JSON.stringify(outages[3]));
  for (const lane of t.lanes) {
    const gray = t.marks.filter((m) => !m.title && m.lane === lane);
    assert.equal(gray.length, 2, `gray lines in ${lane}`);
    near(gray[0]!, 0, 4 / 9.5, `${lane}, before the gap`);
    near(gray[1]!, 6 / 9.5, 1, `${lane}, after the gap`);
  }
  const text = await says(p);
  assert.ok(text.includes("Gray lines show when it was watching.") && !text.includes("color show where"), text);
  await p.close();
});

test("an outage from before the period is drawn from the period's start", async () => {
  const from = MADE - DAY;
  const p = await open(results({ hours: Array.from({ length: 26 }, (_, i) => hour(MADE - (26 - i) * HOUR)), outages: [out(from - HOUR, 3 * 3600, "home")] }));
  await period(p, 1);
  const t = await timeline(p);
  assert.deepEqual(t.ends, ["Jun 9, 2025, 12:00 PM", "Jun 10, 2025, 12:00 PM"]);
  near(t.marks.find((m) => m.title)!, 0, 2 / 24, "the outage");
  assert.deepEqual(await table(p, "Started"), [["Jun 9, 2025, 11:00 AM", "At home: this computer's Wi-Fi or cable, or the router", "3 h"]]);
  await p.close();
});

test("hours count from 1% lost, 5% slow and 300 pings", async () => {
  const at = (n: number) => MADE - (8 - n) * HOUR;
  const p = await open(results({ hours: [
    hour(at(0), pings(FINE, FINE, [1800, 17, 0])), // just under 1%
    hour(at(1), pings(FINE, FINE, [1800, 18, 0])),
    hour(at(2), pings(FINE, FINE, [1800, 0, 89])), // just under 5%
    hour(at(3), pings(FINE, [1800, 0, 90], [1800, 0, 90])),
    hour(at(4), pings([299, 0, 0], [299, 0, 0], [299, 90, 0])), // too few to judge
    hour(at(5), pings([300, 30, 0], [300, 30, 0], [300, 30, 0])),
    hour(at(6), pings(FINE, FINE, [1800, 180, 162])), // 10% lost, and 10% of the rest slow
    hour(at(7)), // from an older finder
  ] }));
  const text = await says(p);
  for (const line of [
    "In 3 of 6 hours at least 1% of pings got lost: 1 at home, 2 in the provider's network or beyond.",
    "In 2 of 6 hours at least 5% of pings took 60 ms longer than usual: 1 on the line to the provider, 1 in the provider's network or beyond.",
    "Slow pings on the line often come from big downloads or uploads at home, not from the provider.",
    "Gray lines show when it was watching. Position and color show where: At home (upper half) Line or provider (lower half) Other (thin, in the middle)",
  ]) assert.ok(text.includes(line), `${line}\nnot in: ${text}`);
  assert.deepEqual(await table(p, "Hour from"), [
    ["Jun 10, 2025, 10:00 AM", "In the provider's network or beyond", "10% lost"],
    ["Jun 10, 2025, 10:00 AM", "In the provider's network or beyond", "10% slow"],
    ["Jun 10, 2025, 9:00 AM", "At home", "10% lost"],
    ["Jun 10, 2025, 7:00 AM", "On the line to the provider", "5.0% slow"],
    ["Jun 10, 2025, 5:00 AM", "In the provider's network or beyond", "1.0% lost"],
  ]);
  const t = await timeline(p);
  assert.equal(t.label, "Timeline of outages, lost pings and slow pings by where the problem was. The lists below have each one.");
  assert.deepEqual(t.lanes, ["At home", "Line or provider", "Other", "Lost pings", "Slow pings"]);
  const marks = t.marks.filter((m) => m.title);
  assert.deepEqual(marks.map((m) => [m.lane, m.title.replace("%of", "% of")]), [ // the space has a test of its own
    ["Lost pings", "Jun 10, 2025, 5:00 AM, for an hour. 1.0% of pings lost, in the provider's network or beyond"],
    ["Lost pings", "Jun 10, 2025, 9:00 AM, for an hour. 10% of pings lost, at home"],
    ["Lost pings", "Jun 10, 2025, 10:00 AM, for an hour. 10% of pings lost, in the provider's network or beyond"],
    ["Slow pings", "Jun 10, 2025, 7:00 AM, for an hour. 5.0% of pings slow, on the line to the provider"],
    ["Slow pings", "Jun 10, 2025, 10:00 AM, for an hour. 10% of pings slow, in the provider's network or beyond"],
  ]);
  marks.forEach((m, i) => near(m, [1, 5, 6, 3, 6][i]! / 8, [2, 6, 7, 4, 7][i]! / 8, m.title));
  await p.close();
});

test("the label on a bad hour has a space after the percentage", async () => {
  const p = await open(results({ hours: [hour(MADE - HOUR, pings(FINE, FINE, [1800, 36, 0]))] }));
  const title = (await timeline(p)).marks.find((m) => m.title)!.title;
  await p.close();
  assert.equal(title, "Jun 10, 2025, 11:00 AM, for an hour. 2.0% of pings lost, in the provider's network or beyond");
});

test("a short period still uses all that is known about which steps to trust", async () => {
  // This router drops 4% of its own pings on calm days, so it proves nothing on a bad one.
  const flaky = [1800, 72, 0];
  const p = await open(results({ hours: [
    ...Array.from({ length: 10 }, (_, i) => hour(MADE - (50 - i) * HOUR, pings(flaky, FINE, FINE))),
    hour(MADE - HOUR, pings(flaky, [1800, 90, 0], [1800, 90, 0])),
  ] }));
  const bad = [["Jun 10, 2025, 11:00 AM", "At home or on the line", "5.0% lost"]];
  assert.deepEqual(await table(p, "Hour from"), bad);
  await period(p, 1);
  assert.deepEqual(await table(p, "Hour from"), bad);
  const text = await says(p);
  assert.ok(text.includes("In 1 of 1 hour at least 1% of pings got lost: 1 at home or on the line."), text);
  assert.ok(!text.includes("not from the provider"), "only slow pings need that remark");
  await p.close();
});

test("the list of bad hours holds 100, and says when there are more", async () => {
  const f = (n: number) => results({ made: MADE + n, hours: Array.from({ length: n }, (_, i) => hour(MADE - (n - i) * HOUR, pings(FINE, FINE, [1800, 36, 0]))) });
  const p = await open(f(100));
  const all = () => p.eval((r) => document.querySelector(`${r} details details`)!.textContent!, ROW);
  assert.equal((await table(p, "Hour from")).length, 100);
  assert.doesNotMatch(await all(), /These are the latest/);
  await pick(p, file(f(101)), "Results updated.");
  const rows = await table(p, "Hour from");
  assert.equal(rows.length, 100);
  assert.equal(rows[0]![0], "Jun 10, 2025, 11:00 AM");
  assert.match(await all(), /These are the latest 100 of 101\./);
  await p.close();
});

test("a timeline under 480 pixels names days without times", async () => {
  const p = await open(results({ hours: [hour(MADE - 30 * HOUR), hour(MADE - HOUR)] }), { width: 560 });
  const width = () => p.eval((r) => document.querySelector(`${r} svg[role=img]`)!.clientWidth, ROW);
  const around = 560 - await p.until((r) => {
    const svg = document.querySelector(`${r} svg[role=img]`)!;
    return svg.clientWidth === svg.parentElement!.clientWidth && svg.clientWidth;
  }, ROW);
  for (const [w, ends] of [[480, ["Jun 9, 2025, 6:00 AM", "Jun 10, 2025, 12:00 PM"]], [479, ["6/9/2025", "6/10/2025"]]] as const) {
    await p.resize(w + around);
    await p.until((r, w) => document.querySelector(`${r} svg[role=img]`)!.clientWidth === w, ROW, w);
    assert.equal(await width(), w);
    assert.deepEqual((await timeline(p)).ends, ends, `${w} pixels`);
  }
  await p.close();
});
