// The first screen: one answer and one step, and everything else a tap away.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toHash } from "../../web/home/back.ts";
import { ALL, browser, type Page } from "./browser.ts";
import { result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

const ANSWER = "section[aria-labelledby=answer]";
const layers = (p: Page) => p.eval(() => [...document.querySelectorAll<HTMLDetailsElement>("details.layer")].map((d) => d.open));
const lat = (median: number) => ({ median, min: median, max: median + 2, jitter: 1, spikes: 0, count: 40 });
const good = result({ download: 300, upload: 40, ping: lat(12), downloadPing: lat(14), uploadPing: lat(15) });
async function runs(p: Page, r = good) {
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: r });
}
const lost = { at: Date.now() - 3_600_000, cable: false, kind: "lost", headline: "Your Wi-Fi loses speed on the way to “Den”." };
const PLAN = { download: 300, upload: 40 };

test("a new visitor sees one button, and two closed parts", async () => {
  const p = await b.page({ open: null });
  assert.deepEqual(await layers(p), [false, false]);
  assert.equal(await p.count("main button:not(details button)"), 1);
  assert.equal(await p.count(ANSWER), 0);
  await p.close();
});

test("after a test: the numbers, one answer and nothing to fix", async () => {
  const p = await b.page({ open: null });
  await runs(p);
  assert.match(await p.text(ANSWER), /Your internet is fine/);
  assert.equal(await p.count(`${ANSWER} button`), 0);
  assert.match((await p.text("ul[aria-label=Speeds]")).replace(/\s+/g, " "), /Download 300 Mbps Upload 40\.0 Mbps Ping 12\.?0? ms/);
  assert.deepEqual(await layers(p), [false, false], "nothing opens by itself");
  await p.click("Run again");
  assert.equal(await p.count(ANSWER), 0, "an old answer isn't shown during a test");
  await p.close();
});

test("the step leads to the tool, also when the tools are closed", async () => {
  const p = await b.page({ open: null, storage: { "speedtest.wifi-result": lost, "speedtest.plan": PLAN } });
  await runs(p, { ...good, download: 60 });
  assert.match(await p.text(ANSWER), /Your Wi-Fi is likely what slows you down\.[\s\S]*20% of the download/);
  await p.click("Open the Wi-Fi walk", ANSWER);
  await p.until(() => document.activeElement?.querySelector("#walk"));
  assert.deepEqual(await layers(p), [false, true]);
  assert.equal(await p.saved("speedtest.layers"), null, "only what the person opens is remembered");
  await p.close();
});

test("the plan can be entered from the answer, which then changes", async () => {
  const p = await b.page({ open: null });
  await runs(p, { ...good, download: 3 });
  assert.match(await p.text(ANSWER), /slow, but that may be what you pay for/);
  await p.click("Enter my plan", ANSWER);
  await p.until(() => document.activeElement?.tagName === "SUMMARY" && !!document.activeElement.closest(".results"));
  assert.deepEqual(await layers(p), [true, false]);
  await p.close();
});

test("each part stays as the person left it", async () => {
  const p = await b.page({ open: null });
  await p.eval(() => document.querySelectorAll<HTMLElement>("details.layer > summary")[1]!.click());
  await p.settle();
  assert.deepEqual(await p.saved("speedtest.layers"), ["tools"]);
  await p.reload();
  assert.deepEqual(await layers(p), [false, true]);
  await p.close();
  for (const bad of ["{", "5", '{"numbers":true}', '["x"]']) {
    const q = await b.page({ open: null, storage: { "speedtest.layers": bad } });
    assert.deepEqual(await layers(q), [false, false], bad);
    await q.close();
  }
});

test("a tool that runs stays in sight when the tools are closed", async () => {
  const p = await b.page({ open: ALL });
  await p.click("Start watching", ".tool:has(#monitor)");
  await p.eval(() => document.querySelectorAll<HTMLElement>("details.layer > summary")[1]!.click());
  await p.until(() => document.querySelector("ul[aria-label=Running]"));
  assert.match(await p.text("ul[aria-label=Running]"), /Drop monitor/);
  await p.eval(() => document.querySelector<HTMLElement>("ul[aria-label=Running] button")!.click());
  await p.until(() => document.activeElement?.querySelector("#monitor"));
  assert.equal(await p.count("ul[aria-label=Running]"), 0);
  await p.close();
});

test("a test inside the home comes in by its link, and counts as evidence", async () => {
  const at = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const hash = toHash({ at, phone: { download: 60, upload: 30 }, line: { download: 300, upload: 40 }, how: "cable", port: 1000, crowded: false, busy: false, vpn: false, slow: false });
  const p = await b.page({ open: null, path: `/${hash}`, storage: { "speedtest.plan": PLAN } });
  assert.equal(await p.eval(() => location.hash), "");
  assert.match(await p.text("section[aria-labelledby=inside]"), /Your Wi-Fi is the limit here[\s\S]*Phone to home: 60/);
  await p.click("Close", "section[aria-labelledby=inside]");
  await p.reload();
  await runs(p, { ...good, download: 58 });
  assert.match(await p.text(ANSWER), /Your Wi-Fi is likely what slows you down[\s\S]*Test inside your home/);
  await p.close();
  const q = await b.page({ open: null, path: "/#inside=1_x" });
  assert.match(await q.text("section[aria-labelledby=inside]"), /can't be read/);
  assert.equal(await q.saved("speedtest.home-result"), null);
  await q.close();
});

test("someone else's result gets no verdict about this connection", async () => {
  const p = await b.page({ open: null, storage: { "speedtest.wifi-result": lost } });
  await runs(p);
  const link = await p.eval(() => (document.querySelector("section[aria-label=Test]") as HTMLElement).innerText);
  assert.ok(link);
  await p.close();
  const q = await b.page({ open: null, path: "/#r=1_t2k8j4_60_40_12,12,14,1,0,40_n_n", storage: { "speedtest.wifi-result": lost, "speedtest.plan": PLAN } });
  assert.equal(await q.count("section[aria-labelledby=opened]"), 1, await q.text("main"));
  assert.equal(await q.count(ANSWER), 0);
  assert.ok(await q.eval(() => !!(document.querySelector("#opened")!.compareDocumentPosition(document.querySelector(".meter")!) & Node.DOCUMENT_POSITION_FOLLOWING)), "whose result it is comes before its numbers");
  await q.close();
});

test("it fits a small screen in the dark, and works with the keyboard", async () => {
  const p = await b.page({ open: null, width: 320, dark: true, storage: { "speedtest.wifi-result": lost, "speedtest.plan": PLAN } });
  await runs(p, { ...good, download: 60 });
  assert.ok(await p.eval(() => document.documentElement.scrollWidth <= innerWidth));
  await p.eval(() => document.querySelector<HTMLElement>("details.layer > summary")!.focus());
  await p.key("Enter");
  assert.deepEqual(await layers(p), [true, false]);
  assert.ok(await p.eval(() => document.documentElement.scrollWidth <= innerWidth), "also when open");
  await p.close();
});

test("a browser that can't save says so on the first screen", async () => {
  const p = await b.page({ open: null, before: `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("no", "SecurityError"); } });` });
  await runs(p);
  assert.match(await p.text("section[aria-label=Test]"), /won't let the page save anything, so your tests will be gone/);
  await p.close();
});

test("tools that the page opened are still open after a reload in the same tab", async () => {
  const p = await b.page({ open: null, storage: { "speedtest.wifi-result": lost, "speedtest.plan": PLAN } });
  await runs(p, { ...good, download: 60 });
  await p.click("Open the Wi-Fi walk", ANSWER);
  await p.reload();
  assert.deepEqual(await layers(p), [false, true]);
  await p.eval(() => document.querySelectorAll<HTMLElement>("details.layer > summary")[1]!.click());
  await p.settle();
  await p.reload();
  assert.deepEqual(await layers(p), [false, false]);
  await p.close();
});
