// What web/App.svelte promises a visitor: every message, note and label, and when each goes away.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { decode, type Entry, toHash } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

/** June 2025: long before any test run here. */
const T = 1_750_000_000_000;
const TEST = "section[aria-label=Test]";
const CROWDED = "Other tests were running on this server, so this may read low.";
const DATA = "Fast connections can use several GB of data per test.";

const visit = async (o: PageOptions, use: (p: Page) => Promise<void>) => {
  const p = await b.page(o);
  await use(p);
  await p.close();
};
const status = (p: Page) => p.text(`${TEST} > [role=status]`);
/** The small print under the status. */
const note = async (p: Page) => (await p.text(`${TEST} > p:not([role])`)).trim();
const button = (p: Page) => p.text(`${TEST} > button`);
const headings = (p: Page): Promise<string[]> => p.eval(() => [...document.querySelectorAll("main h2")].map((h) => h.textContent!.trim()));
/** The section under this heading, as one line. */
const section = (p: Page, heading: string): Promise<string> => p.eval((heading) => {
  const h = [...document.querySelectorAll("main h2")].find((x) => x.textContent!.trim() === heading);
  return h?.closest("section")!.innerText.replace(/\s+/g, " ").trim() ?? `(no "${heading}")`;
}, heading);
/** Name, big number and unit in the middle of the gauge. */
const gauge = (p: Page): Promise<string> => p.eval((s) => [...document.querySelectorAll(`${s} > svg text`)].slice(-3).map((t) => t.textContent).join(" "), TEST);
const rows = (p: Page): Promise<Record<string, [string, string]>> => p.eval(() =>
  Object.fromEntries([...document.querySelectorAll("dl > div")].map((d) => [d.querySelector("dt")!.innerText.trim(), [...d.querySelectorAll("dd")].map((x) => x.innerText)])) as Record<string, [string, string]>);
const values = async (p: Page) => Object.fromEntries(Object.entries(await rows(p)).map(([k, v]) => [k, v[0]]));
const saved = async (p: Page): Promise<Entry[]> => ((await p.saved<string[]>("speedtest.history")) ?? []).map((s) => decode(s)!);
const finish = (p: Page, more: Parameters<typeof result>[0] = {}) => p.tell("engine", { type: "done", result: result(more) });
const progress = (p: Page, phase: string, value: number, t: number) => p.tell("engine", { type: "progress", progress: { phase, value, t } });
const address = (p: Page): Promise<string> => p.eval(() => location.pathname + location.search + location.hash);
const openResult = async (p: Page, at: number) => {
  await p.eval((at) => document.querySelector<HTMLElement>(`a[data-at="${at}"]`)!.click(), at);
  await p.until(() => location.hash.startsWith("#r="));
  await p.settle();
};
const deleteTest = async (p: Page, at: number) => {
  await p.eval((at) => document.querySelector(`a[data-at="${at}"]`)!.closest("tr")!.querySelector("button")!.click(), at);
  await p.settle();
};
/** Saves something as another tab would, so that this page gets the browser's own event. */
const otherTab = (p: Page, key: string, value: string) => p.eval((key, value) => new Promise<void>((ok) => {
  const f = document.body.appendChild(document.createElement("iframe"));
  addEventListener("storage", () => setTimeout(() => { f.remove(); ok(); }, 0), { once: true });
  f.contentWindow!.localStorage.setItem(key, value);
}), key, value);

test("the page says what it is doing from the first visit to the result", () => visit({}, async (p) => {
  const look = async () => [await status(p), await gauge(p), await button(p), await note(p)];
  assert.deepEqual(await look(), ["Takes 15 to 30 seconds.", "Ready 0 Mbps", "Start test", DATA], "before");
  assert.deepEqual(await values(p), { Download: "–", Upload: "–", Ping: "–", "Ping while downloading": "–", "Ping while uploading": "–", Jitter: "–" });
  assert.ok(!(await headings(p)).includes("When it's slow"), "no slow times without tests");
  await p.click("Start test");
  assert.deepEqual(await look(), ["Measuring ping…", "Ping – ms", "Stop", ""], "no ping yet");
  await progress(p, "ping", 9.94, 0);
  assert.deepEqual(await look(), ["Measuring ping…", "Ping 9.9 ms", "Stop", ""], "ping");
  await progress(p, "download", 99.94, 500);
  assert.deepEqual(await look(), ["Testing download…", "Download 99.9 Mbps", "Stop", ""], "download");
  await progress(p, "upload", 0.94, 500);
  assert.deepEqual(await look(), ["Testing upload…", "Upload 0.94 Mbps", "Stop", ""], "upload");
  await finish(p, { download: 1435 });
  assert.deepEqual(await look(), ["Fast enough for several 4K streams at once, and it stays responsive when busy.", "Download 1,435 Mbps", "Run again", ""], "after");
  assert.ok((await headings(p)).includes("When it's slow"), "slow times once there is a test");
}));

test("offline and an unreadable link are explained, and the link's problem comes first", () => visit({ path: "/#r=1_abc_94" }, async (p) => {
  const broken = "That link doesn't contain a readable result. It may have been cut off.";
  // Only what the browser tells the page: really cutting it off would also log a failed icon.
  const online = (on: boolean) => p.eval((on) => {
    Object.defineProperty(navigator, "onLine", { get: () => on, configurable: true });
    dispatchEvent(new Event(on ? "online" : "offline"));
  }, on);
  assert.equal(await status(p), broken);
  assert.equal(await button(p), "Start test");
  await online(false);
  await p.settle();
  assert.equal(await status(p), broken, "offline too");
  await p.eval(() => { location.hash = "#other"; });
  await p.until((s) => document.querySelector(s)!.textContent!.startsWith("You're"), `${TEST} > [role=status]`);
  assert.equal(await status(p), "You're offline, so tests can't run.", "nothing is saved yet, so it isn't promised");
  await online(true);
  await p.until((s) => !document.querySelector(s)!.textContent!.startsWith("You're"), `${TEST} > [role=status]`);
  assert.equal(await status(p), "Takes 15 to 30 seconds.");
}));

test("a result on the edge of rounding reads the same live, in the list and from its link", () => visit({}, async (p) => {
  await p.click("Start test");
  // Two decimals are kept, so these become 99.95 and 1, which are shown as 100 and 1.0.
  await finish(p, { download: 99.949, upload: 0.996 });
  const want = { Download: "100 Mbps", Upload: "1.0 Mbps", Ping: "12 ms", "Ping while downloading": "20 ms", "Ping while uploading": "25 ms", Jitter: "1.0 ms" };
  const list = () => p.eval(() => [...document.querySelector("a[data-at]")!.closest("tr")!.querySelectorAll("td")].slice(0, 2).map((x) => x.innerText));
  assert.deepEqual(await values(p), want, "live");
  assert.deepEqual(await list(), ["100", "1.0"], "in the list");
  await openResult(p, (await saved(p))[0]!.at);
  await p.reload();
  assert.deepEqual(await values(p), want, "from its link");
}));

test("a test that doesn't finish says why, offers another, and saves nothing", () => visit({}, async (p) => {
  const ends: [string, () => Promise<unknown>, string][] = [
    ["stopped", () => p.click("Stop"), "Test stopped."],
    ["failed", () => p.tell("engine", { type: "error", message: "socket closed" }), "The test couldn't finish (socket closed). Check your connection and try again."],
    ["refused", () => p.tell("engine", { type: "error", message: "refused", refusal: { reason: "hourly", retryAfter: 61 } }), "Your network has run a lot of tests recently. You can run another in about 2 minutes."],
  ];
  for (const [how, end, message] of ends) {
    await p.click(how === "stopped" ? "Start test" : "Run again");
    assert.equal(await status(p), "Measuring ping…", `${how}: the last message is gone`);
    await progress(p, "download", 300, 500);
    await end();
    assert.equal(await status(p), message, how);
    assert.equal(await gauge(p), "Ready 0 Mbps", `${how}: no half result`);
    assert.equal(await button(p), "Run again", how);
    assert.deepEqual(await saved(p), [], how);
  }
}));

test("notes say why a result may be off, and only for the test they are about", () => visit({
  before: `window.__hidden = false; Object.defineProperty(document, "hidden", { get: () => window.__hidden });`,
}, async (p) => {
  const SHARED = "This site's setup put the whole test on one connection, so fast speeds may read low and busy ping high.";
  const HIDDEN = "This page was in the background for part of the test, so the result may be low.";
  const hide = (on: boolean) => p.eval((on) => { (window as any).__hidden = on; document.dispatchEvent(new Event("visibilitychange")); }, on);
  await p.click("Start test");
  await finish(p, { crowded: true, shared: true });
  assert.equal(await note(p), `${CROWDED} ${SHARED}`, "crowded and on one connection");
  const at = async () => (await saved(p))[0]!.at;
  assert.deepEqual([await p.saved("speedtest.crowded"), await p.saved("speedtest.shared"), await p.saved("speedtest.hidden")], [[await at()], [await at()], []]);
  // Away between tests only.
  await hide(true);
  await hide(false);
  await p.click("Run again");
  await finish(p);
  assert.equal(await note(p), "", "away before the test");
  await p.click("Run again");
  await hide(true);
  await hide(false);
  await finish(p);
  assert.equal(await note(p), HIDDEN, "away during the test");
  assert.deepEqual(await p.saved("speedtest.hidden"), [await at()], "and it is remembered");
  await hide(true);
  await p.click("Run again"); // as a repeated test would start
  await hide(false);
  await finish(p);
  assert.equal(await note(p), HIDDEN, "away when it started");
  await p.click("Run again");
  await finish(p);
  assert.equal(await note(p), "", "never away");
}));

test("an earlier test opens as a saved result with its comparison and mark; the newest one doesn't", () => visit({
  storage: { "speedtest.history": history([entry(T + 3 * HOUR, { download: 240 }), entry(T + 2 * HOUR), entry(T + HOUR, { download: 9 }), entry(T)]), "speedtest.crowded": [T + HOUR] },
}, async (p) => {
  const date = (at: number) => p.eval((at) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }).replace(/\s+/g, " "), at);
  await openResult(p, T + HOUR);
  assert.equal(await section(p, "Saved result"), `Saved result ${await date(T + HOUR)} This is one of your earlier tests. ${CROWDED} On mobile data Close this result`, "and it doesn't count as usual below");
  assert.equal(await button(p), "Test my connection");
  assert.equal(await note(p), "", "the note is with the saved result");
  const half = "Download is 50% below your usual 480 Mbps, and upload is about the same as your usual 41.0 Mbps.";
  await openResult(p, T + 3 * HOUR);
  await p.until(() => document.querySelector("dl dd")!.textContent === "240 Mbps");
  assert.equal(await section(p, "Saved result"), `Saved result ${await date(T + 3 * HOUR)} ${half} On mobile data Close this result`);
  assert.ok(!(await section(p, "Results")).includes(half), "said once");
  // The one just measured stays "just measured" when its own link is opened.
  await p.click("Test my connection");
  await finish(p, { download: 720 });
  await openResult(p, (await saved(p))[0]!.at);
  assert.ok((await headings(p)).includes("Speed over time (Mbps)"), "keeps its chart");
  assert.ok(!(await headings(p)).includes("Saved result"));
  assert.match(await section(p, "Results"), /^Results Download is 50% above your usual 480 Mbps, and upload is about the same as your usual 41\.0 Mbps\./);
  assert.equal(await button(p), "Run again");
}));

test("someone else's result isn't measured against this person's plan, and closing it goes back", () => visit({
  path: `/?from=mail${toHash(entry(T, { download: 300 }))}`,
  storage: { "speedtest.plan": { download: 600, upload: 50 }, "speedtest.history": history([entry(T + HOUR)]) },
}, async (p) => {
  const plan = "You got 80% of the download speed and 82% of the upload speed you pay for.";
  assert.match(await section(p, "Shared result"), /Someone sent you this result\. It describes their connection, not yours, and links can be edited, so it isn't proof\. Close this result$/);
  assert.doesNotMatch(await p.text("body"), /you pay for|Your plan/, "no word about the plan");
  assert.equal(await p.count(`${TEST} input[list]`), 0, "can't be named");
  await p.click("Close this result");
  assert.equal(await address(p), "/?from=mail");
  assert.equal(await p.eval(() => document.activeElement!.textContent), "Start test", "focus");
  assert.equal(await status(p), "Takes 15 to 30 seconds.");
  await openResult(p, T + HOUR);
  assert.ok((await section(p, "Results")).includes(plan), "their own result is");
  assert.ok((await section(p, "Results")).includes("Your plan: 600 Mbps down, 50.0 Mbps up"));
}));

test("a saved result clicked during a test waits, and gives way to the new one", () => visit({
  storage: { "speedtest.history": history([entry(T, { download: 77 })]) },
}, async (p) => {
  await openResult(p, T);
  await p.click("Test my connection");
  assert.equal(await address(p), "/", "the old result left the address");
  await openResult(p, T);
  assert.equal(await status(p), "Measuring ping…");
  assert.equal((await values(p)).Download, "–");
  await finish(p, { download: 321 });
  assert.equal((await values(p)).Download, "321 Mbps");
  assert.equal(await address(p), "/");
  assert.ok(!(await headings(p)).includes("Saved result"));
}));

test("tests and marks from another tab show up, and a new test here keeps them", () => visit({
  storage: { "speedtest.history": history([entry(T)]) },
}, async (p) => {
  const listed = () => p.eval(() => [...document.querySelectorAll<HTMLElement>("a[data-at]")].map((a) => +a.dataset.at!));
  await otherTab(p, "speedtest.history", history([entry(T + HOUR), entry(T)]));
  assert.deepEqual(await listed(), [T + HOUR, T]);
  await otherTab(p, "speedtest.crowded", JSON.stringify([T + HOUR]));
  assert.equal((await section(p, "Your tests")).split("Other tests were running").length - 1, 1, "one mark");
  await p.click("Start test");
  // Without an event, as when it arrives late.
  await p.eval((h, c) => { localStorage.setItem("speedtest.history", h); localStorage.setItem("speedtest.crowded", c); },
    history([entry(T + 2 * HOUR), entry(T + HOUR), entry(T)]), JSON.stringify([T + HOUR, T + 2 * HOUR]));
  await finish(p, { crowded: true });
  const [mine, ...others] = (await saved(p)).map((e) => e.at);
  assert.deepEqual(others, [T + 2 * HOUR, T + HOUR, T]);
  assert.deepEqual((await p.saved<number[]>("speedtest.crowded")).sort(), [T + HOUR, T + 2 * HOUR, mine]);
}));

test("a name is tidied, cut at 30 characters, suggested once, and can be removed", () => visit({
  storage: { "speedtest.history": history([entry(T + 2 * HOUR, {}, "Desk"), entry(T + HOUR, {}, "Desk"), entry(T)]) },
}, async (p) => {
  const field = `${TEST} input[list]`;
  const known = () => p.eval(() => [...document.querySelectorAll("datalist option")].map((o) => (o as HTMLOptionElement).value));
  await openResult(p, T);
  assert.deepEqual(await known(), ["Desk"]);
  for (const [typed, want] of [["  Kitchen \t Wi-Fi ", "Kitchen Wi-Fi"], ["🛋".repeat(31), "🛋".repeat(30)], ["x".repeat(30), "x".repeat(30)], ["  ", undefined]] as const) {
    await p.fill(field, typed);
    assert.deepEqual((await saved(p)).map((e) => e.name), ["Desk", "Desk", want], JSON.stringify(typed));
    assert.deepEqual(await known(), want ? ["Desk", want] : ["Desk"], JSON.stringify(typed));
  }
  assert.deepEqual((await saved(p)).at(-1), entry(T), "the test itself is untouched");
}));

test("deleting the result on screen closes it; deleting another one doesn't", () => visit({
  storage: { "speedtest.history": history([entry(T + 2 * HOUR), entry(T + HOUR), entry(T)]) },
}, async (p) => {
  await openResult(p, T);
  await deleteTest(p, T + HOUR);
  assert.ok((await headings(p)).includes("Saved result"), "another one was deleted");
  assert.equal(await address(p), `/${toHash(entry(T))}`);
  await deleteTest(p, T);
  assert.ok(!(await headings(p)).some((h) => /^(Saved|Shared) result$/.test(h)), "this one was deleted");
  assert.equal(await address(p), "/");
  assert.equal((await values(p)).Download, "–");
  assert.deepEqual((await saved(p)).map((e) => e.at), [T + 2 * HOUR]);
}));

test("when the browser won't save, the page says so and keeps the tests until it can", () => visit({
  before: `window.__full = true; const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { if (window.__full && k === "speedtest.history") throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); };`,
}, async (p) => {
  const warning = "This browser won't let the page save anything, so these will be gone when you close it.";
  const warned = async () => (await section(p, "Your tests")).includes(warning);
  assert.equal(await warned(), false, "nothing to save yet");
  for (const [i, download] of [101, 102].entries()) {
    await p.click(i ? "Run again" : "Start test");
    await finish(p, { download });
    assert.equal(await warned(), true, `test ${i + 1}`);
    assert.equal(await p.count("a[data-at]"), i + 1);
  }
  await p.eval(() => { (window as any).__full = false; });
  await p.click("Run again");
  await finish(p, { download: 103 });
  assert.equal(await warned(), false, "saved again");
  assert.deepEqual((await saved(p)).map((e) => e.result.download), [103, 102, 101]);
}));

test("a move code leaves the address at once and opens its row, only for now", () => visit({ path: "/?a=1#move=TOO-SHORT", open: [] }, async (p) => {
  const isOpen = () => p.eval(() => document.querySelector("#move")!.closest("details")!.open);
  const damaged = "That link's code is damaged. Scan it again, or type the code.";
  await p.until((t) => document.querySelector("section[aria-labelledby=move]")!.textContent!.includes(t), damaged);
  assert.equal(await address(p), "/?a=1", "on opening");
  assert.equal(await isOpen(), true);
  assert.deepEqual(await p.saved("speedtest.open"), [], "the visitor didn't open it");
  await p.reload();
  assert.equal(await isOpen(), false, "the code was used up");
  // The same while the page is open, with a result on screen.
  await p.eval((h) => { location.hash = h; }, toHash(entry(T)));
  await p.until(() => document.querySelector("#opened"));
  await p.eval(() => { location.hash = "#move=ABCD"; });
  await p.until(() => document.querySelector("#move")!.closest("details")!.open);
  assert.equal(await address(p), "/?a=1", "while open");
  assert.ok((await headings(p)).includes("Shared result"), "the result stays");
}));

test("with busy ping hidden, nothing on the page mentions it, though the engine measured it", () => visit({
  // What the server does to the page for -hide-busy-ping.
  before: `new MutationObserver((_, o) => { const m = document.querySelector('meta[name="busy-ping"]'); if (m) { m.content = "hide"; o.disconnect(); } }).observe(document, { childList: true, subtree: true });`,
}, async (p) => {
  await p.click("Start test");
  const slow = { median: 500, min: 400, max: 900, jitter: 9, spikes: 3, count: 20 };
  await finish(p, { shared: true, downloadPing: slow, uploadPing: slow, ping: { median: 12, min: 11, max: 1234.4, jitter: 1.25, spikes: 1, count: 25 } });
  assert.equal(await note(p), "This site's setup put the whole test on one connection, so fast speeds may read low.");
  assert.deepEqual(await rows(p), {
    Download: ["480 Mbps", "Loading pages, streaming, getting files"],
    Upload: ["41.0 Mbps", "Sending files, backups, your side of video calls"],
    Ping: ["12 ms", "Delay before anything responds, when idle"],
    Jitter: ["1.3 ms", "Typical wobble in ping. 1 of 25 pings spiked, up to 1,234 ms"],
  });
  assert.equal(await status(p), "Fast enough for several 4K streams at once.");
  assert.doesNotMatch(await section(p, "What this means"), /busy|Smart Queue|500/);
  assert.deepEqual((await saved(p)).map((e) => [e.result.downloadPing, e.result.uploadPing]), [[null, null]]);
}));

test("repeated tests carry on a name given meanwhile, but not one from before, until stopped", () => visit({
  storage: { "speedtest.history": history([entry(T, {}, "Old")]) },
  before: "const every = window.setInterval; window.setInterval = (f, ms, ...a) => every(f, ms / 100, ...a);",
}, async (p) => {
  const started = (n: number) => p.until((n) => (window as any).__workers.engine.length === n, n);
  const names = async () => (await saved(p)).map((e) => e.name);
  await p.click("Start repeating");
  await started(1);
  await finish(p);
  assert.deepEqual(await names(), [undefined, "Old"], "the first");
  await p.fill(`${TEST} input[list]`, "Desk");
  await p.skew(30 * 60_000);
  await started(2);
  await finish(p);
  assert.deepEqual(await names(), ["Desk", "Desk", "Old"], "the second");
  await p.skew(30 * 60_000);
  await started(3);
  await p.click("Stop", TEST);
  assert.equal(await status(p), "Test stopped.");
  await p.click("Start repeating"); // the big button stopped it all
  await started(4);
  await finish(p);
  assert.deepEqual(await names(), [undefined, "Desk", "Desk", "Old"], "a new round");
}));

test("news of a closed row is said aloud with its name, and an open row's isn't", () => visit({ open: [] }, async (p) => {
  const said = () => p.eval(() => [...document.querySelectorAll("main p[role=status]")].at(-1)!.textContent);
  const row = () => p.eval(() => document.querySelector<HTMLElement>("#wifi")!.click());
  await row();
  await p.click("I'm there, test it");
  await p.click("Stop", TEST);
  assert.equal(await said(), "", "open");
  await p.click("I'm there, test it");
  await row();
  await p.settle();
  await p.click("Stop", TEST);
  assert.equal(await said(), "Wi-Fi check: Test stopped.", "closed");
  await row();
  await p.settle();
  assert.equal(await said(), "", "opened again");
}));

test("restoring a backup keeps the plan another tab saved meanwhile", () => visit({}, async (p) => {
  await otherTab(p, "speedtest.plan", JSON.stringify({ download: 600, upload: 50 }));
  const backup = { app: "speedtest", version: 1, plan: { download: 0, upload: 0 }, tests: JSON.parse(history([entry(T)])) };
  await p.upload("section[aria-labelledby=history] input[type=file]", JSON.stringify(backup));
  await p.until(() => document.querySelector("a[data-at]"));
  assert.deepEqual(await p.saved("speedtest.plan"), { download: 600, upload: 50 });
}));

test("an edited link to one's own test isn't called a saved result", () => visit({
  path: `/${toHash(entry(T, { download: 5 }))}`,
  storage: { "speedtest.history": history([entry(T, { download: 480 })]) },
}, async (p) => {
  assert.equal((await values(p)).Download, "5.0 Mbps");
  assert.ok(!(await headings(p)).includes("Saved result"), "5 Mbps was never saved here; 480 was");
}));
