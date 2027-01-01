// A failed upload, and how the device is connected, as the page shows them.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page } from "./browser.ts";
import { result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

const ANSWER = "section[aria-labelledby=answer]";
const LINK = "[aria-label='How this device is connected']";
const lat = (median: number, spikes = 0) => ({ median, min: median, max: median + (spikes ? 300 : 2), jitter: 1, spikes, count: 40 });
const good = result({ download: 300, upload: 40, ping: lat(12), downloadPing: lat(14), uploadPing: lat(15) });
async function runs(p: Page, r = good, button = "Start test") {
  await p.click(button);
  await p.tell("engine", { type: "done", result: r });
}
const partial = { ping: lat(12), download: 94, downloadPing: lat(14), shared: false };

test("a failed upload shows what was measured, and isn't saved", async () => {
  const p = await b.page({ open: null });
  const fail = async (button: string) => {
    await p.click(button);
    await p.tell("engine", { type: "error", message: "Upload stalled", partial });
  };
  await fail("Start test");
  assert.match(await p.text(ANSWER), /Your download works, but the upload didn't finish\.[\s\S]*94(\.0)? Mbps/);
  assert.equal(await p.saved("speedtest.history"), null);
  assert.equal(await p.count(LINK), 0);
  await fail("Run again");
  assert.match(await p.text(ANSWER), /the upload failed again/);
  await p.click("Open the drop monitor", ANSWER);
  await p.until(() => document.activeElement?.querySelector("#monitor"));
  await runs(p, good, "Run again");
  assert.match(await p.text(ANSWER), /Your internet is fine/);
  await p.click("Run again");
  await p.tell("engine", { type: "error", message: "Download stalled" });
  assert.equal(await p.count(ANSWER), 0, "nothing was measured then");
  await p.close();
});

test("whoever isn't on Wi-Fi can say so, and the answer follows", async () => {
  const p = await b.page({ open: null });
  await p.eval(() => Object.defineProperty(navigator, "connection", { value: {}, configurable: true }));
  await runs(p, { ...good, ping: lat(12, 8) });
  assert.match(await p.text(ANSWER), /weak or crowded Wi-Fi/);
  await p.click("Mobile data", LINK);
  assert.match(await p.text(ANSWER), /common on mobile data/);
  assert.equal(await p.eval(() => document.querySelector("[aria-pressed=true]")?.textContent), "Mobile data");
  await p.click("Cable", LINK);
  assert.match(await p.text(ANSWER), /You're on a cable/);
  await p.click("Cable", LINK);
  assert.match(await p.text(ANSWER), /weak or crowded Wi-Fi/, "a second tap takes it back");
  await p.click("Mobile data", LINK);
  await runs(p, good, "Run again");
  assert.equal(await p.count(LINK), 0, "a good result has nothing to ask");
  await runs(p, { ...good, ping: lat(12, 8) }, "Run again");
  assert.match(await p.text(ANSWER), /weak or crowded Wi-Fi/, "the next test may be on another network");
  await p.eval(() => Object.defineProperty(navigator, "connection", { value: { type: "cellular" }, configurable: true }));
  await runs(p, { ...good, ping: lat(12, 8) }, "Run again");
  assert.match(await p.text(ANSWER), /common on mobile data/, "the browser said so");
  assert.equal(await p.count(LINK), 0);
  await p.close();
});

test("a failed test says whether this site or the connection is the likely trouble", async () => {
  const p = await b.page({ open: null });
  const fail = async (button: string, failure: string, message: string) => {
    await p.click(button);
    await p.tell("engine", { type: "error", message, failure });
    return p.text(".meter [role=status]");
  };
  assert.match(await fail("Start test", "site", "The server answered HTTP 502"), /^This site answered with an error.*\(The server answered HTTP 502\)$/);
  assert.match(await fail("Run again", "reach", "Failed to fetch"), /^The connection to this site failed\. If other sites open/);
  assert.match(await fail("Run again", "stall", "Download stalled"), /^Data stopped moving/);
  await p.eval(() => Object.defineProperty(navigator, "onLine", { value: false, configurable: true }));
  assert.match(await fail("Run again", "reach", "Failed to fetch"), /^You're offline/);
  await p.close();
});

test("the details explain when a connection counts as unsteady", async () => {
  const p = await b.page();
  await runs(p, { ...good, ping: { ...lat(12, 4), count: 50 } });
  assert.match(await p.text(ANSWER), /unsteady/);
  assert.match(await p.eval(() => document.body.textContent), /about 1 in 12, or 1 in 7 if there were fewer than 40/);
  await p.close();
});
