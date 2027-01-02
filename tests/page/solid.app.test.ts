// What the page says and does at awkward moments: with other tabs, a phone that changes its
// network, a saved test opened midway, a browser that translates, and a hasty finger.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import { toHash as homeHash } from "../../web/home/back.ts";
import { toHash } from "../../web/record.ts";
import { ALL, browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser("-long-test"); });
after(() => b.close());

const NOW = Math.floor(Date.now() / 1000) * 1000;
const DAY = 24 * HOUR;
const METER = ".meter > button";
const STATUS = ".meter .status";
const ANSWER = ".meter .answer";
const done = (more = {}) => ({ type: "done", result: result(more) });
const progress = (phase: string, value: number, t: number) => ({ type: "progress", progress: { phase, value, t } });
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  try {
    await use(p);
  } catch (e) {
    await p.close().catch(() => {}); // many pages left open take too much memory
    throw e;
  }
  await p.close();
}
/** Runs a test to its end. */
async function measure(p: Page, more = {}) {
  await p.eval((s) => document.querySelector<HTMLElement>(s)!.click(), METER);
  await p.tell("engine", done(more));
}

describe("solid app", { concurrency: 2 }, () => {
const inHome = (at: number, phone: number, line: number) => homeHash({ at, phone: { download: phone, upload: phone }, line: { download: line, upload: 40 }, how: "cable", port: 1000, crowded: false, busy: false, vpn: false, slow: false });

test("an older link from the finder doesn't replace a newer test inside the home", async () => {
  const [older, newer] = [inHome(NOW - 3 * DAY, 60, 300), inHome(NOW - DAY, 400, 60)];
  await on({ path: `/${older}`, storage: { "speedtest.home-result": newer, "speedtest.plan": { download: 300, upload: 40 } } }, async (p) => {
    assert.match(await p.text("section[aria-labelledby=inside]"), /Your Wi-Fi is the limit here/, "the card still shows it");
    assert.equal(await p.eval(() => localStorage.getItem("speedtest.home-result")), newer);
    await measure(p, { download: 58 });
    assert.match(await p.text(ANSWER), /your internet line, not your Wi-Fi/, "while the card is open");
    await p.click("Close", "section[aria-labelledby=inside]");
    assert.match(await p.text(ANSWER), /your internet line, not your Wi-Fi/, "and after");
  });
  await on({ path: `/${newer}`, storage: { "speedtest.home-result": older } }, async (p) => {
    assert.equal(await p.eval(() => localStorage.getItem("speedtest.home-result")), newer, "a newer one does");
  });
});

const otherTab = (p: Page, busy: boolean) => p.eval((busy) => {
  const w = window as any;
  w.__busy = busy;
  w.__tab ??= new BroadcastChannel("speedtest.testing");
  w.__tab.onmessage = (e: MessageEvent) => { if (e.data.ask && w.__busy) w.__tab.postMessage({ from: 2, on: true }); };
  w.__tab.postMessage({ from: 2, on: busy });
}, busy);

for (const [what, path, button] of [["a result of one's own", "/", "Run again"], ["someone else's result", `/${toHash(entry(NOW - HOUR))}`, "Test my connection"], ["a broken link", "/#r=1", "Start test"]] as const)
  test(`with ${what} on screen, the page says that another tab is testing`, () => on({ path }, async (p) => {
    if (path === "/") await measure(p);
    const n = await p.eval(() => (window as any).__workers.engine.length);
    await otherTab(p, true);
    await sleep(100);
    const before = await p.text(STATUS);
    await p.click(button, ".meter");
    await p.until(() => /Another tab is running a speed test/.test(document.querySelector<HTMLElement>(".meter")!.innerText));
    assert.ok(await p.eval(() => [...document.querySelectorAll(".meter [role=alert]")].some((e) => /^Another tab/.test(e.textContent!))), "screen readers hear it");
    assert.equal(await p.text(STATUS), before, "the result keeps its own line");
    assert.equal(await p.eval(() => (window as any).__workers.engine.length), n);
    await otherTab(p, false);
    await p.until(() => !/Another tab/.test(document.querySelector<HTMLElement>(".meter")!.innerText));
  }));

test("a test that begins on mobile data and ends on Wi-Fi doesn't count for the home", async () => {
  const before = "window.__type = 'cellular'; Object.defineProperty(navigator, 'connection', { value: { get type() { return window.__type; } } });";
  for (const [from, to, mobile] of [["cellular", "wifi", true], ["wifi", "cellular", true], ["wifi", "wifi", false]] as const)
    await on({ before, storage: { "speedtest.plan": { download: 500, upload: 50 } } }, async (p) => {
      await p.eval((t) => { (window as any).__type = t; }, from);
      await p.eval((s) => document.querySelector<HTMLElement>(s)!.click(), METER);
      await p.tell("engine", progress("download", 15, 1000));
      await p.eval((t) => { (window as any).__type = t; }, to);
      await p.tell("engine", done({ download: 15, upload: 30 }));
      assert.equal(((await p.saved<number[]>("speedtest.mobile")) ?? []).length, mobile ? 1 : 0, `${from} to ${to}`);
      assert.equal(/you pay for/.test(await p.text(ANSWER)), !mobile, `${from} to ${to}`);
    });
});

test("a saved test that was picked midway doesn't hide why the new one failed", async () => {
  const old = entry(NOW - DAY, { download: 222 });
  const pick = (p: Page) => p.eval((h) => { location.hash = h; }, toHash(old));
  await on({ storage: { "speedtest.history": history([old]) } }, async (p) => {
    await p.click("Start test");
    await pick(p);
    await p.tell("engine", { type: "error", message: "cut", failure: "stall" });
    assert.match(await p.text(STATUS), /couldn't finish/);
    assert.equal(await p.count("#opened"), 0);
    // One that was stopped needs no explanation, so there the picked one opens.
    await p.click("Run again");
    await pick(p);
    await p.click("Stop", ".meter");
    assert.equal(await p.text("#opened"), "Saved result");
  });
});

test("the single download can't be started while a tool has the connection", () => on({ open: [...ALL, "lasts"] }, async (p) => {
  await measure(p);
  const compare = () => p.eval(() => document.querySelector<HTMLButtonElement>(".single button")!.disabled);
  assert.equal(await compare(), false);
  await p.click("Test for 60 seconds", "section[aria-labelledby=lasts]");
  assert.equal(await compare(), true);
  await p.click("Stop", "section[aria-labelledby=lasts]");
  assert.equal(await compare(), false);
  await p.click("Compare with a single download");
  assert.equal(await compare(), false, "its own Stop works");
  await p.click("Stop comparing");
}));

test("what the page advises doesn't contradict its answer", async () => {
  const jumpy = (median: number): Latency => ({ median, min: median, max: 300, jitter: 1, spikes: 4, count: 20 });
  const pings = { ping: jumpy(12), downloadPing: jumpy(15), uploadPing: jumpy(16) };
  const wifi = { at: NOW - HOUR, cable: true, kind: "same", headline: "Wi-Fi was as fast as the cable.", tests: [] };
  const TRY = "section[aria-labelledby=diagnosis] .advice";
  await on({ storage: { "speedtest.wifi-result": wifi } }, async (p) => {
    await measure(p, pings);
    assert.match(await p.text(ANSWER), /probably not because of Wi-Fi/);
    assert.match(await p.text(TRY), /12 of 60 pings spiked/);
    assert.doesNotMatch(await p.text(TRY), /crowded Wi-Fi|closer to the router/);
  });
  for (const why of [{ crowded: true }, { shared: true }]) await on({ storage: { "speedtest.plan": { download: 300, upload: 40 } } }, async (p) => {
    await measure(p, { ...pings, download: 60, ...why });
    assert.match(await p.text(ANSWER), /This test may be off/);
    assert.match(await p.text(TRY), /Don't go by this test alone/);
    assert.doesNotMatch(await p.text(TRY), /provider|Wi-Fi/);
    await p.reload();
    await p.eval(() => document.querySelector<HTMLElement>("[data-at]")!.click());
    await p.until(() => document.querySelector("#opened"));
    assert.match(await p.text(TRY), /Don't go by this test alone/, "nor when it is opened again");
  });
});

/** Puts its own text in place of the page's, also of what comes later, as a browser's translation does. */
const TRANSLATE = `() => {
  const off = "[translate=no], .notranslate, script, style, font, .translated";
  const swap = (t) => {
    if (!t.data.trim() || !t.parentElement || t.parentElement.closest(off)) return;
    const e = t.parentElement.closest("svg") ? document.createElementNS("http://www.w3.org/2000/svg", "tspan") : document.createElement("font");
    e.setAttribute("class", "translated");
    e.textContent = "DE:" + t.data;
    t.replaceWith(e);
  };
  const all = (root) => {
    if (root.nodeType === 3) return swap(root);
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walk.nextNode()) texts.push(walk.currentNode);
    texts.forEach(swap);
  };
  all(document.body);
  new MutationObserver((rs) => rs.forEach((r) => r.addedNodes.forEach((n) => n.isConnected && all(n)))).observe(document.body, { childList: true, subtree: true });
}`;

test("with the browser's translation on, everything that changes still does", async () => {
  const old = [entry(NOW - DAY, { download: 33, upload: 3, ping: { median: 170, min: 160, max: 180, jitter: 3, spikes: 0, count: 20 } }, "Den"), entry(NOW - 2 * DAY, { download: 7 })];
  // The clock stands still, so that both pages show the same times.
  const o: PageOptions = { before: `Date.now = () => ${NOW};`, open: [...ALL, "lasts"], storage: { "speedtest.history": history(old), "speedtest.plan": { download: 500, upload: 50 } } };
  await on(o, (one) => on(o, async (two) => {
  const pages = [one, two];
  await pages[1]!.eval(`(${TRANSLATE})()`);
  const PARTS = [".card", ".meter", ".first", "section[aria-labelledby=diagnosis]", "section[aria-labelledby=results]", "section[aria-labelledby=over-time]", "details.layer > summary", ".tool > details > summary",
    ...["wifi", "device", "lasts", "monitor", "repeat", "guide", "history", "times", "finder", "walk", "move", "help"].map((t) => `section[aria-labelledby=${t}]`)];
  const look = (p: Page) => p.eval((parts) => parts.flatMap((s) => [...document.querySelectorAll(s)].map((e) => `${s}: ${e.textContent!.replaceAll("DE:", "").replace(/\s+/g, " ").trim()}`)), PARTS);
  const step = async (what: string, act: (p: Page) => Promise<unknown>) => {
    for (const p of pages) { await act(p); await p.settle(); }
    const [plain, translated] = [await look(pages[0]!), await look(pages[1]!)];
    plain.forEach((text, i) => assert.equal(translated[i], text, what));
    assert.equal(translated.length, plain.length, what);
  };
  const press = (s: string) => (p: Page) => p.eval((s) => { const e = document.querySelector<HTMLElement>(s)!; e.click(); }, s);
  const click = (name: string) => (p: Page) => p.eval((name) => [...document.querySelectorAll("button")].find((x) => x.textContent!.replaceAll("DE:", "").trim() === name)!.click(), name);
  const open = (n: number) => (p: Page) => p.eval((at) => document.querySelector<HTMLElement>(`[data-at="${at}"]`)!.click(), old[n]!.at);
  assert.match(await pages[1]!.text(METER), /^DE:Start test$/);
  await step("before", async () => {});
  await step("started", press(METER));
  assert.match(await pages[1]!.text(METER), /^DE:Stop$/);
  await step("ping", (p) => p.tell("engine", progress("ping", 11, 0)));
  for (const [i, mbps] of [88, 120, 400].entries()) await step(`download at ${mbps}`, (p) => p.tell("engine", progress("download", mbps, 1000 * (i + 1))));
  await step("upload", (p) => p.tell("engine", progress("upload", 30, 1000)));
  await step("done", (p) => p.tell("engine", done({ download: 60 })));
  await step("mobile data", click("Mobile data"));
  await step("not mobile data", click("Mobile data"));
  await step("cable", click("Cable"));
  await step("one saved test", open(0));
  assert.match(await pages[1]!.text("ul[aria-label=Speeds] .download"), /33\.0/);
  await step("another", open(1));
  await step("on mobile data", press(".card .quiet"));
  await step("closed", press(".card .quiet:last-child"));
  for (const t of ["wifi", "device", "lasts", "monitor", "repeat"]) {
    await step(`${t} on`, press(`section[aria-labelledby=${t}] .row button`));
    await step(`${t} off`, press(`section[aria-labelledby=${t}] .row button`));
  }
  await step("walk on", press("section[aria-labelledby=walk] .row button"));
  await step("walk off", press("section[aria-labelledby=walk] .row button"));
  for (const wrong of ["slow", "drops"]) await step(wrong, (p) => p.fill(`section[aria-labelledby=guide] input[value=${wrong}]`, true));
  await step("report", click("Make a report for your provider"));
  await step("another period", (p) => p.fill("section[aria-labelledby=times] .screen.row select", "7"));
  await step("deleted", press("button.delete"));
  await step("undone", click("Undo"));
  await step("a wrong code", async (p) => { await click("Receive on this device")(p); await click("Get the tests")(p); });
  await step("failed", async (p) => { await press(METER)(p); await p.tell("engine", { type: "error", message: "cut" }); });
  }));
});

/** A double click, as the browser sends it. */
const twice = (p: Page, sel: string) => p.eval(async (sel) => {
  for (const detail of [1, 2]) {
    document.querySelector(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
    await new Promise((r) => setTimeout(r, 120));
  }
}, sel);
/** Enter, held for a moment. */
async function hold(p: Page, sel: string) {
  await p.eval((sel) => document.querySelector<HTMLElement>(sel)!.focus(), sel);
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  for (const autoRepeat of [false, true, true, true]) {
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", autoRepeat, ...key });
    await sleep(60);
  }
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  await p.settle();
}
for (const [how, go] of [["a double click", twice], ["holding Enter", hold]] as const)
  test(`${how} starts a tool and doesn't stop it again`, () => on({ open: [...ALL, "lasts"] }, async (p) => {
    await measure(p);
    for (const [sel, stop] of [[".single button", "Stop comparing"], ["section[aria-labelledby=wifi] .row button", "Stop"], ["section[aria-labelledby=device] .row button", "Stop"],
      ["section[aria-labelledby=lasts] .row button", "Stop"], ["section[aria-labelledby=monitor] .row button", "Stop watching"], ["section[aria-labelledby=walk] .row button", "Finish"], ["section[aria-labelledby=repeat] .row button", "Stop repeating"]] as const) {
      await go(p, sel);
      assert.equal(await p.text(sel), stop, sel);
      await sleep(50);
      await p.eval((sel) => document.querySelector<HTMLElement>(sel)!.click(), sel);
      assert.notEqual(await p.text(sel), stop, `one press stops it: ${sel}`);
    }
  }));

const HOME = join(import.meta.dirname, "../../server/cmd/finder/home");
test("on the finder's page too, also from the field for the place", { skip: !existsSync(join(HOME, "index.html")) }, async () => {
  const types: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml" };
  // A finder that never answers, so that the page stays at its first step.
  const server = createServer((q, a) => {
    const name = q.url === "/" ? "index.html" : q.url!.slice(1);
    if (!/^[\w.-]+$/.test(name) || !existsSync(join(HOME, name))) return;
    a.writeHead(200, { "Content-Type": types[name.split(".").at(-1)!] ?? "application/octet-stream" }).end(readFileSync(join(HOME, name)));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const page = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#${"A".repeat(26)}`;
  try {
    for (const [go, sel] of [[twice, ".go"], [hold, ".go"], [hold, "input"]] as const) await on({ early: true }, async (p) => {
      await p.send("Page.navigate", { url: page });
      await p.until(() => document.querySelector(".go"));
      await go(p, sel);
      assert.equal(await p.text(".go"), "Stop", sel);
      assert.equal(await p.text(".status"), "Asking the finder…");
      await p.eval(() => document.querySelector<HTMLElement>(".go")!.click());
      await p.until(() => document.querySelector(".status")!.textContent === "Stopped.");
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// A real click is a press and a release, and the press takes the focus from a field, which can
// change the very text that is pressed.
test("the first click on the plan's row counts, also right after typing a plan", async () => {
  await on({ storage: { ...history([entry(NOW - DAY)]), "speedtest.plan": { download: 100, upload: null } } }, async (p) => {
    await measure(p);
    const ROW = "details:has(> #plan-wrong)";
    await p.eval((s) => { const row = document.querySelector<HTMLDetailsElement>(s)!; row.open = true; row.scrollIntoView({ block: "center" }); const field = row.querySelector("input")!; field.focus(); field.select(); }, ROW);
    await p.send("Input.insertText", { text: "250" });
    const at = await p.eval((s) => { const r = document.querySelector(`${s} summary span`)!.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; }, ROW);
    for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    assert.deepEqual(await p.eval((s) => { const row = document.querySelector<HTMLDetailsElement>(s)!; return [row.querySelector("summary")!.textContent!.trim(), row.open]; }, ROW), ["Your plan: 250 Mbps down", false]);
  });
});
});
