// The same bugs as in tests/unit/repairs.test.ts, where they show only in a browser.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Watch } from "../../web/drops.ts";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 5, 15, 12);
const STATUS = ".meter .status";
const done = (more = {}) => ({ type: "done", result: result(more) });
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}

describe("repairs", { concurrency: 3 }, () => {
const OLD = "delete Map.groupBy; delete Object.groupBy; delete AbortSignal.any; delete String.prototype.toWellFormed; delete Promise.withResolvers; delete Intl.Segmenter;";
const three = history([entry(T, {}, "Kitchen"), entry(T - HOUR, {}, "Den"), entry(T - 2 * HOUR, {}, "Den")]);

test("a browser without the newest functions opens the page and runs a real test", () => on({ before: OLD, real: ["engine"], storage: { "speedtest.history": three } }, async (p) => {
  assert.equal(await p.count("#old"), 0, "the note for browsers that can't is gone");
  await p.click("Start test");
  for (let i = 0; i < 90 && (await p.saved<string[]>("speedtest.history")).length < 4; i++) await sleep(500);
  assert.equal((await p.saved<string[]>("speedtest.history")).length, 4, await p.text(STATUS));
}));

test("a browser that can't run the page says so instead of staying blank", async () => {
  const p = await b.page();
  await p.send("Emulation.setScriptExecutionDisabled", { value: true });
  await p.send("Page.reload");
  await p.send("DOM.enable");
  await p.send("CSS.enable");
  let seen = "";
  for (let i = 0; i < 40 && seen !== "visible"; i++) { // it takes 4 s, or longer on a slow machine
    await sleep(500);
    const { root } = await p.send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await p.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#old" });
    if (!nodeId) continue; // still loading
    const { computedStyle } = await p.send("CSS.getComputedStyleForNode", { nodeId });
    seen = computedStyle.find((s: { name: string }) => s.name === "visibility").value;
  }
  assert.equal(seen, "visible");
  await p.send("Page.close");
});

test("the note about old browsers doesn't flash while the page loads", () => on({}, async (p) => {
  const css = await p.eval(() => { const e = document.createElement("p"); e.id = "old"; document.body.append(e); const v = getComputedStyle(e).visibility; e.remove(); return v; });
  assert.equal(css, "hidden");
}));

test("a test whose code is gone asks for a reload, not for a look at the connection", () => on({}, async (p) => {
  await p.click("Start test");
  await p.eval(() => (window as any).__workers.engine.at(-1).onerror(new Event("error")));
  await p.settle();
  assert.equal(await p.text(STATUS), "The test couldn't start. The site may have been updated since you opened it, so reload the page and try again.");
}));

test("the report leaves out dropouts of the device's own network, and says so", async () => {
  const now = Date.now();
  const watch: Watch = { start: now - 2 * HOUR, end: now, pings: 3000, usual: 12, paused: 0, drops: [
    { kind: "dropout", start: now - HOUR, end: now - HOUR + 600_000, offline: true }, { kind: "dropout", start: now - 600_000, end: now - 596_000 },
  ] };
  await on({ storage: { "speedtest.history": history([entry(now - HOUR)]), "speedtest.watches": watches([watch]) } }, async (p) => {
    await p.click("Make a report for your provider");
    const text = (await p.text(".report")).replace(/\s+/g, " ");
    assert.match(text, /1 dropout \(4 s in total\) and no lag spikes\. 1 more is left out \(10 min in total\), as this device itself had no network then\./);
    assert.deepEqual(await p.eval(() => [...document.querySelectorAll(".report table")].find((t) => /Longest dropouts/.test(t.textContent!))!.querySelectorAll("tbody tr").length), 1);
  });
});

test("waiting to move tests pauses while a test runs", () => on({ storage: { "speedtest.history": three } }, async (p) => {
  const move = "section[aria-labelledby=move]";
  await p.click("Send from this device", move);
  assert.doesNotMatch(await p.text(move), /Paused/);
  await p.click("Start test");
  assert.match(await p.text(move), /Paused while a speed test runs\. The code works again when it ends\./);
  await p.tell("engine", done());
  assert.doesNotMatch(await p.text(move), /Paused/);
  await p.click("Cancel", move);
}));

test("a Wi-Fi check with others testing gives no verdict", () => on({}, async (p) => {
  const wifi = "section[aria-labelledby=wifi]";
  for (const [button, mbps] of [["I'm there, test it", 400], ["I'm in the room, test it", 40]] as const) {
    await p.click(button, wifi);
    for (const crowded of [false, mbps === 40]) {
      const n = await p.eval(() => (window as any).__workers.engine.length);
      await p.tell("engine", done({ download: mbps, upload: mbps, crowded }));
      if (!crowded) await p.until((n) => (window as any).__workers.engine.length > n || !document.querySelector(".running"), n);
      await p.skew(1000);
    }
  }
  assert.match(await p.text(wifi), /This site's server was busy, so there's no clear answer yet\./);
}));

test("a slow repeated test isn't marked if others were testing", () => on({ storage: { "speedtest.history": three } }, async (p) => {
  const repeat = "section[aria-labelledby=repeat]";
  await p.fill(`${repeat} input[type=checkbox]`, true);
  for (const crowded of [true, false]) {
    await p.click("Start repeating", repeat);
    await p.until(() => document.querySelector(".running"));
    await p.tell("engine", done({ download: 5, crowded }));
    assert.equal(await p.count(`${repeat} .slow`), crowded ? 0 : 1, `${crowded}`);
    await p.click("Stop repeating", repeat);
    await p.skew(1000);
  }
}));

test("an exported list starts with the mark that Excel needs to read accents", () => on({
  storage: { "speedtest.history": history([entry(T, {}, "Büro")]) },
  before: "const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.__file = b; return make.call(URL, b); };",
}, async (p) => {
  const name = await p.eval(() => [...document.querySelectorAll("button")].map((x) => x.textContent!.trim()).find((x) => /CSV|spreadsheet/i.test(x))!);
  await p.click(name);
  const bytes = await p.eval(async () => [...new Uint8Array(await (window as any).__file.arrayBuffer())]);
  assert.deepEqual(bytes.slice(0, 3), [0xef, 0xbb, 0xbf]);
  assert.match(Buffer.from(bytes).toString(), /"Büro"/);
}));

const twice = (p: Page, sel: string) => p.eval((sel) => {
  const at = (n: number) => { // whatever is under the finger by then
    const r = first.getBoundingClientRect();
    (document.elementFromPoint(x || (x = r.x + r.width / 2), y || (y = r.y + r.height / 2)) as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: n }));
  };
  let [x, y] = [0, 0];
  const first = document.querySelector<HTMLElement>(sel)!;
  first.scrollIntoView({ block: "center" });
  at(1);
  return new Promise<void>((done) => setTimeout(() => { at(2); done(); }, 120));
}, sel);

test("a double tap on × deletes one test, and Undo brings it back", () => on({ storage: { "speedtest.history": three } }, async (p) => {
  await twice(p, "button.delete");
  assert.equal((await p.saved<string[]>("speedtest.history")).length, 2);
  await p.click("Undo");
  assert.equal((await p.saved<string[]>("speedtest.history")).length, 3);
}));

test("a double click starts repeating, and doesn't stop it", () => on({ storage: { "speedtest.history": three } }, async (p) => {
  await twice(p, "section[aria-labelledby=repeat] .row button");
  assert.match(await p.text("section[aria-labelledby=repeat]"), /Stop repeating/);
}));

test("text twice as large still fits a phone", () => on({ width: 390, storage: { "speedtest.history": three } } as PageOptions, async (p) => {
  await p.eval(() => { document.documentElement.style.fontSize = "200%"; document.documentElement.style.fontFamily = "'DejaVu Sans', Verdana, sans-serif"; }); // a wide font
  await sleep(300);
  const wide = await p.eval(() => {
    const most = document.documentElement.clientWidth + 1;
    const over = (e: Element) => e.getBoundingClientRect().right > most;
    return document.documentElement.scrollWidth < most ? [] : [...document.querySelectorAll("main *")].filter((e) => over(e) && !e.closest(".scroll *") && ![...e.children].some(over)).map((e) => `${e.closest("section")?.getAttribute("aria-labelledby")}: ${e.outerHTML.slice(0, 120)}`);
  });
  assert.deepEqual(wide, []);
  assert.deepEqual(await p.eval(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]), [390, 390]);
}));

test("no test starts while another tab runs one, and one that was closed doesn't hold it up", () => on({}, async (p) => {
  await p.eval(() => {
    const w = window as any;
    w.__tab = new BroadcastChannel("speedtest.testing");
    w.__tab.onmessage = (e: MessageEvent) => { if (e.data.ask && w.__busy) w.__tab.postMessage({ from: 2, on: true }); };
    w.__busy = true;
    w.__tab.postMessage({ from: 2, on: true });
  });
  await sleep(100);
  await p.click("Start test");
  await p.until(() => /Another tab is running a speed test/.test(document.body.innerText));
  assert.equal((await p.asked("engine")).length, 0);
  await p.eval(() => { (window as any).__busy = false; }); // closed without a word
  await p.eval(() => document.querySelector<HTMLElement>(".meter > button")!.click());
  await sleep(600);
  assert.equal((await p.asked("engine")).length, 1);
}));
});
