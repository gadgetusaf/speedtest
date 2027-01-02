// The tools load after the page itself. What happens before they are here, and if they never come.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page({ early: true, ...o });
  await use(p);
  await p.close();
}
const NOW = Date.now();
const SCRIPT = "*/assets/later-*.js";
const STATUS = ".meter > [role=status]";
const WAIT = ".coming > p";
const TRY = "The tools couldn't be loaded. Check your connection, then try again.";
/** The worker would have its own copy, and so hide what a visitor without one sees. */
const NO_WORKER = `Object.defineProperty(Navigator.prototype, "serviceWorker", { value: undefined });`;
/** The page waits 5 s at most. */
const IMPATIENT = `{ const set = window.setTimeout; window.setTimeout = (f, ms, ...a) => set(f, ms === 5000 ? 300 : ms, ...a); }`;
const says = (p: Page, text: string, where = WAIT) => p.until((where, text) => document.querySelector(where)?.textContent === text, where, text);
const engines = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
const asked = (p: Page) => p.eval(() => performance.getEntriesByType("resource").filter((r) => /later-.*js/.test(r.name)).length);
const here = (p: Page) => p.until(() => !!document.querySelector("#history") && !document.querySelector(".coming"));

describe("later", { concurrency: 3 }, () => {
test("a new visitor can start before the tools are here, and then finds them as always", () => on({ open: null, hold: SCRIPT }, async (p) => {
  assert.equal(await p.text(".meter > button"), "Start test");
  assert.equal(await p.count("#old"), 0);
  await says(p, "Loading the tools…");
  await p.held("pass");
  await here(p);
  assert.equal(await p.count(".tool"), 10);
  assert.deepEqual(await p.eval(() => [...document.querySelectorAll<HTMLDetailsElement>("details.layer")].map((d) => d.open)), [false, false]);
}));

test("tools that were open are asked for without waiting for the page to be painted", () => on({
  hold: SCRIPT, before: "window.requestAnimationFrame = () => 0; { const set = window.setTimeout; window.setTimeout = (f, ms, ...a) => set(f, ms === 1000 ? 1e6 : ms, ...a); }",
}, async (p) => {
  await p.held("pass");
  await here(p);
}));

test("a test that is started while they load waits for them, and can be stopped meanwhile", () => on({ open: null, hold: SCRIPT }, async (p) => {
  await says(p, "Loading the tools…");
  await p.click("Start test");
  await says(p, "Getting ready…", STATUS);
  await p.click("Stop");
  await says(p, "Test stopped.", STATUS);
  await p.click("Run again");
  await says(p, "Getting ready…", STATUS);
  assert.equal(await engines(p), 0);
  await p.held("pass");
  await here(p);
  await p.until(() => (window as any).__workers.engine.length === 1);
  await p.tell("engine", { type: "done", result: result() });
  assert.match(await p.text(".meter"), /480/);
}));

test("a test doesn't wait for them for ever", () => on({ open: null, hold: SCRIPT, before: IMPATIENT }, async (p) => {
  await says(p, "Loading the tools…");
  await p.click("Start test");
  await p.until(() => (window as any).__workers.engine.length === 1);
  await says(p, "Measuring ping…", STATUS);
  await p.held("pass");
  await here(p);
}));

test("they never begin to load during a test, even if they are opened", () => on({
  // The page stops waiting to be painted when this test says so, and not before the other test began.
  open: null, before: "window.requestAnimationFrame = () => 0; { const set = window.setTimeout; window.setTimeout = (f, ms, ...a) => ms === 1000 ? (window.__painted = f, 0) : set(f, ms, ...a); }",
}, async (p) => {
  await p.click("Start test");
  await p.eval(() => document.querySelectorAll<HTMLElement>("details.layer > summary")[1]!.click());
  await p.eval("window.__painted()");
  await says(p, "The tools load when the test is done.");
  await sleep(100);
  assert.equal(await asked(p), 0);
  await p.tell("engine", { type: "done", result: result() });
  await here(p);
}));

const slow = { type: "done", result: result({ download: 4, upload: 1 }) };
const button = ".answer button";
for (const stays of [true, false]) {
  test(`the answer's button before they are here: ${stays ? "the tool opens and has the focus once they come" : "no focus is taken from someone who went on"}`, () => on({
    open: null, hold: SCRIPT, before: IMPATIENT, storage: { "speedtest.history": history([entry(NOW - HOUR)]), "speedtest.plan": { download: 500, upload: 40 } },
  }, async (p) => {
    await p.click("Start test");
    await p.tell("engine", slow);
    await p.until((s) => !!document.querySelector(s), button);
    await p.eval((s) => document.querySelector<HTMLElement>(s)!.click(), button);
    await p.until(() => document.activeElement!.className.includes("coming"));
    if (!stays) await p.eval(() => document.querySelector<HTMLElement>(".meter > button")!.focus());
    await p.held("pass");
    await here(p);
    if (stays) await p.until(() => document.activeElement!.matches(".tool summary"));
    await sleep(50);
    const at = await p.eval(() => ({ tool: document.activeElement!.closest(".tool details[open]") !== null, main: document.activeElement!.matches(".meter > button"), top: document.activeElement!.getBoundingClientRect().top, open: document.querySelectorAll(".tool details[open]").length, high: innerHeight }));
    assert.deepEqual([at.tool, at.main], [stays, !stays]);
    assert.equal(at.open, 2, "the tests, and the tool that was asked for");
    if (stays) assert.ok(at.top >= 0 && at.top < at.high, `in view: ${at.top}`);
  }));
}

test("without a connection it says so, and trying again helps", () => on({ hold: SCRIPT, before: NO_WORKER }, async (p) => {
  await p.held("fail");
  await p.eval(() => { const f = window.fetch; window.fetch = (...a) => ((window as any).__back ? f(...a) : Promise.reject(new TypeError("offline"))); });
  await says(p, TRY);
  await p.click("Try again");
  await says(p, TRY);
  assert.equal(await p.eval(() => document.activeElement!.className.includes("coming")), true);
  await p.held("pass");
  await p.click("Try again");
  await here(p);
  p.errors = [];
}));

test("if the site was updated, it offers to open the page again, which helps", () => on({
  hold: SCRIPT, before: `${NO_WORKER} window.fetch = async () => new Response('<script src="/assets/index-newer.js"></script>');`,
}, async (p) => {
  await p.held("gone");
  await says(p, "The tools couldn't be loaded. The site may have been updated since you opened this page, and opening it again should help.");
  assert.equal(await p.text(".coming button"), "Reload the page");
  await p.held("pass");
  await p.eval("window.__left = true");
  await p.click("Reload the page").catch(() => {});
  await p.ready();
  await here(p);
  p.errors = [];
}));

test("their stylesheet is asked for again too", () => on({ hold: "*/assets/later-*.css", before: NO_WORKER }, async (p) => {
  await p.held("fail");
  await says(p, TRY);
  await p.held("pass");
  await p.click("Try again");
  await here(p);
  assert.equal(await p.eval(() => getComputedStyle(document.querySelector(".tools")!).display), "grid");
  p.errors = [];
}));

test("a link for a tool that can't be loaded isn't met with silence", () => on({ open: null, path: "/#move=0123456789ABCDEF", hold: SCRIPT, before: `${NO_WORKER} window.fetch = () => Promise.reject(new TypeError("offline"));` }, async (p) => {
  await p.held("fail");
  await says(p, TRY);
  assert.equal(await p.eval(() => document.querySelectorAll<HTMLDetailsElement>("details.layer")[1]!.open), true);
  p.errors = [];
}));

test("after one visit, the page opens offline with all its tools", () => on({}, async (p) => {
  await here(p);
  await p.eval(() => navigator.serviceWorker.ready.then(() => 1));
  await p.until(() => !!navigator.serviceWorker.controller);
  const worker = await b.worker(p);
  await worker.eval(() => void ((self as any).fetch = () => Promise.reject(new TypeError("offline"))));
  p.early = false;
  await p.reload();
  assert.equal(await p.count(".tool"), 10);
  assert.equal(await p.eval(() => getComputedStyle(document.querySelector(".tools")!).display), "grid");
}));
});
