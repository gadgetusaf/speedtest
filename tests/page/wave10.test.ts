// Wave 10 in a browser.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { toHash } from "../../web/record.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
let limited: typeof b;
before(async () => { [b, limited] = await Promise.all([browser(), browser("-max-download=500", "-max-upload=1000")]); });
after(() => Promise.all([b.close(), limited.close()]));

const NOW = Date.now();
async function on(o: PageOptions, use: (p: Page) => Promise<void>, where = b) {
  const p = await where.page(o);
  await use(p);
  await p.close();
}
const stamp = (d = new Date()) => `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-01`;
const used = (p: Page) => p.saved("speedtest.data").then((d) => d?.used ?? 0);
/** 480 down and 41 up is 0.68 GB a test. */
const EACH = ((480 + 41) * 10.5) / 8000;
const guarded = (usedGB: number, limit: number) => ({ "speedtest.history": history([entry(NOW - HOUR)]), "speedtest.data": { from: stamp(), used: usedGB, before: 0, limit, day: 1 } });

describe("wave 10", { concurrency: 3 }, () => {
test("a result near the server's own limit reads as at least that", async () => {
  await on({ storage: { "speedtest.history": history([entry(NOW - HOUR)]) } }, async (p) => {
    await p.click("Start test");
    await p.tell("engine", { type: "done", result: result() });
    const rows = () => p.eval(() => [...document.querySelectorAll(".results dl > div")].slice(0, 2).map((d) => [...d.querySelectorAll("dd")].map((x) => x.textContent)));
    assert.deepEqual((await rows()).map((r) => r[0]), ["At least 480 Mbps", "41.0 Mbps"]);
    assert.match((await rows())[0]![1]!, /about all this server can deliver/);
    assert.match(await p.eval(() => document.querySelector(".meter svg")!.textContent!), /Download, at least/);
    assert.match((await p.text("ul[aria-label=Speeds]")).replace(/\s+/g, " "), /480 Mbps or more Upload 41\.0 Mbps Ping/, "the tiles say so too");
  }, limited);
  await on({}, async (p) => {
    await p.click("Start test");
    await p.tell("engine", { type: "done", result: result() });
    assert.doesNotMatch((await p.text(".results")) + (await p.text(".meter")), /at least/i, "without the setting nothing changes");
  });
});

test("tests are counted, whole and stopped ones", () => on({}, async (p) => {
  assert.equal(await p.count(".meter details"), 0, "nothing to say yet");
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: result() });
  assert.ok(Math.abs((await used(p)) - EACH) < 1e-9);
  assert.match(await p.text(".meter details summary"), /^Up to 680 MB per test at your last speed\. 680 MB used for tests this month$/);
  await p.click("Run again");
  for (let i = 1; i <= 20; i++) await p.tell("engine", { type: "progress", progress: { phase: "download", value: 400, t: i * 100 } });
  await p.click("Stop");
  await p.until((n) => JSON.parse(localStorage.getItem("speedtest.data")!).used > n, EACH + 0.05);
  assert.ok(Math.abs((await used(p)) - EACH - 0.1) < 1e-9, "2 seconds of 400 Mbps");
}));

test("past the limit it asks first, and no means no", () => on({ storage: guarded(4.5, 5) }, async (p) => {
  await p.eval(() => document.querySelector<HTMLElement>(".meter > button")!.focus());
  await p.click("Start test");
  await p.until(() => document.querySelector("dialog")?.open);
  assert.match(await p.text("dialog"), /needs up to 680 MB, and you've used 4\.5 GB of the 5\.0 GB/);
  assert.equal(await p.eval(() => (window as any).__workers.engine.length), 0);
  await p.click("Don't test");
  await p.until(() => !document.querySelector("dialog"));
  assert.equal(await p.eval(() => document.activeElement!.textContent), "Start test", "the keyboard goes back to where it was");
  await p.click("Start test");
  await p.until(() => document.querySelector("dialog")?.open);
  await p.key("Escape");
  await p.until(() => !document.querySelector("dialog"));
  assert.equal(await p.eval(() => (window as any).__workers.engine.length), 0);
  await p.click("Start test");
  await p.until(() => document.querySelector("dialog")?.open);
  await p.click("Test anyway");
  await p.tell("engine", { type: "done", result: result() });
  assert.ok((await used(p)) > 5);
}));

test("repeated tests stop at the limit and say why", () => on({ storage: guarded(4, 5) }, async (p) => {
  const REPEAT = "section[aria-labelledby=repeat]";
  await p.click("Start repeating", REPEAT);
  await p.until(() => (window as any).__workers.engine.length === 1);
  await p.tell("engine", { type: "done", result: result() });
  await p.skew(31 * 60_000);
  await p.until((s) => /Stopped\. This test needs up to 680 MB/.test(document.querySelector(s)!.textContent!), REPEAT);
  assert.equal(await p.eval(() => (window as any).__workers.engine.length), 1);
  assert.equal(await p.count(`${REPEAT} .on`), 0);
}));

test("the Wi-Fi check asks once for all of its tests", () => on({ storage: guarded(4, 5) }, async (p) => {
  const WIFI = "section[aria-labelledby=wifi]";
  await p.click("I'm there, test it", WIFI);
  await p.until(() => document.querySelector("dialog")?.open);
  assert.match(await p.text("dialog"), /These 4 tests need up to 2\.7 GB/);
  await p.click("Test anyway");
  for (let spot = 0; spot < 2; spot++) {
    for (let i = 1; i <= 2; i++) {
      await p.until((n) => (window as any).__workers.engine.length === n, spot * 2 + i);
      await p.skew(1000);
      await p.tell("engine", { type: "done", result: result() });
    }
    if (!spot) await p.click("I'm in the room, test it", WIFI);
  }
  assert.equal(await p.count("dialog"), 0);
  // That yes was for four tests. More need another.
  await p.click("Test this spot again", WIFI);
  await p.until(() => document.querySelector("dialog")?.open);
  await p.click("Don't test");
  await p.until(() => !document.querySelector("dialog"));
  assert.match(await p.text(`${WIFI} .verdict`), /about as fast/);
  assert.equal((await p.saved("speedtest.wifi-result")).kind, "same");
}));

test("two tabs share one count, and settings are kept", () => on({ storage: guarded(1, 0) }, async (p) => {
  await p.eval(() => (document.querySelector<HTMLDetailsElement>(".meter details")!.open = true));
  await p.fill(".meter select", "5");
  // Another tab ran a test meanwhile.
  await p.eval(() => { const d = JSON.parse(localStorage.getItem("speedtest.data")!); localStorage.setItem("speedtest.data", JSON.stringify({ ...d, used: 4.9 })); });
  await p.click("Start test");
  await p.until(() => document.querySelector("dialog")?.open);
  await p.click("Don't test");
  await p.fill(".meter select", "other");
  await p.fill(".meter .row label:nth-child(2) input", "7.5");
  await p.fill(".meter .day", "28");
  await p.reload();
  const { limit, day, used } = await p.saved("speedtest.data");
  assert.deepEqual({ limit, day, used }, { limit: 7.5, day: 28, used: 4.9 });
}));

test("a slip in the data limit is explained and doesn't take the limit off", () => on({ storage: guarded(1, 7.5) }, async (p) => {
  await p.eval(() => (document.querySelector<HTMLDetailsElement>(".meter details")!.open = true));
  const field = ".meter .row label:nth-child(2) input";
  const says = () => p.text(".meter details [role=alert]");
  for (const typed of ["200000", "-5", "0"]) {
    await p.fill(field, typed);
    assert.match(await says(), /Your limit is still 7\.5 GB\./, typed);
    assert.equal((await p.saved("speedtest.data")).limit, 7.5, typed);
  }
  await p.fill(field, "");
  assert.equal(await says(), "There's no limit until you enter an amount.");
  assert.equal((await p.saved("speedtest.data")).limit, 0);
  await p.fill(field, "9");
  assert.equal(await says(), "");
  assert.equal((await p.saved("speedtest.data")).limit, 9);
}));

test("a month that starts on the 31st is explained, not dropped without a word", () => on({ storage: guarded(1, 5) }, async (p) => {
  await p.eval(() => (document.querySelector<HTMLDetailsElement>(".meter details")!.open = true));
  await p.fill(".meter .day", "31");
  assert.equal(await p.text("#data-day"), "The day can be from 1 to 28, as every month has those. It's still 1.");
  assert.equal(await p.eval(() => document.querySelector<HTMLInputElement>(".meter .day")!.value), "1");
  await p.fill(".meter .day", "28");
  assert.equal(await p.count("#data-day"), 0);
  assert.equal((await p.saved("speedtest.data")).day, 28);
}));

test("It just froze: the answer waits for a check under way, and trouble shows at once", () => on({}, async (p) => {
  const M = "section[aria-labelledby=monitor]";
  await p.click("Start watching", M);
  const T = NOW - 60_000;
  const watch = (more: object) => ({ watch: { start: T, end: T + 30_000, pings: 15, usual: 12, paused: 0, drops: [], ...more } });
  await p.tell("monitor", watch({}));
  await p.click("It just froze", M);
  assert.equal((await p.asked("monitor")).at(-1), "froze");
  await p.tell("monitor", watch({ froze: [T + 30_000] }));
  assert.match(await p.text(M), /Checking…/);
  await p.tell("monitor", watch({ end: T + 34_000, froze: [T + 30_000] }));
  assert.match(await p.text(M), /No trouble seen here/);
  const drops = [{ kind: "dropout", start: T + 37_000, end: T + 40_000 }];
  await p.tell("monitor", watch({ end: T + 61_000, drops, froze: [T + 30_000, T + 60_000] }));
  assert.match(await p.text(M), /dropped for 3 s, 20 s before\./);
  assert.match(await p.text(M), /1 of 2 freezes matched trouble here/);
  await p.reload();
  assert.match(await p.text(M), /1 of 2 freezes matched trouble here/);
}));

const DEVICE = "section[aria-labelledby=device]";
async function twice(p: Page, download: number) {
  const before: number = await p.eval(() => (window as any).__workers.engine.length);
  await p.click("Test this device", DEVICE);
  for (let i = 1; i <= 2; i++) {
    await p.until((n) => (window as any).__workers.engine.length === n, before + i);
    await p.skew(1000);
    await p.tell("engine", { type: "done", result: result({ download: download + i }) });
  }
}
test("two devices: the link carries the speeds, and the second one gives the verdict", async () => {
  let link = "";
  await on({ before: "navigator.clipboard.writeText = async (t) => void (window.__copied = t);" }, async (p) => {
    await p.fill(`${DEVICE} input`, "Old laptop");
    await twice(p, 90);
    await p.until((s) => document.querySelector(`${s} svg[role=img]`), DEVICE);
    await p.click("Copy the link", DEVICE);
    link = await p.eval(() => (window as any).__copied);
    assert.match(link, /\/#d=1_/);
  });
  const path = new URL(link).pathname + new URL(link).hash;
  await on({ path, open: null, width: 375 }, async (p) => {
    assert.equal(await p.eval(() => location.hash), "", "used once");
    assert.match(await p.text(DEVICE), /Compare this device with “Old laptop”/);
    await p.reload();
    assert.equal(await p.eval((s) => document.querySelector(s)!.textContent!.includes("Old laptop"), DEVICE), true, "a phone that dropped the page");
    if (!(await p.eval((s) => document.querySelector<HTMLDetailsElement>(`${s} details`)!.open, DEVICE))) await p.eval((s) => (document.querySelector<HTMLDetailsElement>(`${s} details`)!.open = true), DEVICE);
    await twice(p, 300);
    assert.match(await p.text(`${DEVICE} .verdict`), /“Old laptop” gets 70% less download than this device/);
    assert.ok(await p.eval(() => document.documentElement.scrollWidth <= innerWidth), "fits a phone");
  });
});
test("an old or damaged device link only says so", async () => {
  const old = Math.round((NOW - 2 * HOUR) / 1000).toString(36);
  for (const [hash, says] of [[`#d=1_${old}_90_40_90_40_X`, /over an hour old/], ["#d=1_zzz_<b>", /That link is damaged/]] as const) await on({ path: `/${hash}` }, async (p) => {
    assert.match(await p.text(DEVICE), says);
    assert.equal(await p.count(`${DEVICE} .verdict`), 0);
  });
});

const WALK = "section[aria-labelledby=walk]";
/** Ten times as fast as real life, with replies that take as long as told. */
const FAST = `{
  const [now, later, often] = [Date.now, setTimeout, setInterval], began = now();
  Date.now = () => began + (now() - began) * 10;
  window.setTimeout = (f, t = 0, ...a) => later(f, t / 10, ...a);
  window.setInterval = (f, t = 0, ...a) => often(f, t / 10, ...a);
  window.__takes = 10;
  window.WebSocket = class {
    static OPEN = 1; readyState = 0;
    constructor() { window.setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 20); }
    send() { window.setTimeout(() => this.readyState === 1 && this.onmessage?.({}), window.__takes); }
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  };
}`;
test("a walk with one bad room is ranked, and leads to the Wi-Fi check", () => on({ before: FAST }, async (p) => {
  const stay = async (room: string, takes: number) => {
    await p.eval((t) => ((window as any).__takes = t), takes);
    if (room) await p.click(room, WALK);
    await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  };
  await p.click("I'm beside the router, start", WALK);
  await stay("", 10);
  await p.fill(`${WALK} form input`, "Bedroom");
  await stay("I'm there", 600);
  await stay("By the router", 10);
  await stay("Bedroom", 600); // a second visit needs its own time
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} .verdict`), /The Wi-Fi is bad in “Bedroom”/);
  assert.match(await p.text(`${WALK} tbody tr:first-child`), /Bedroom\s+Most were slow/);
  await p.click("Test the speed there with the Wi-Fi check", WALK);
  assert.equal(await p.eval(() => document.querySelector<HTMLInputElement>("section[aria-labelledby=wifi] .room input")!.value), "Bedroom", "the room goes along");
}));
test("a walk against the real server gets a reply twice a second", () => on({}, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await sleep(4000);
  const bars = await p.count(`${WALK} rect`);
  assert.ok(bars >= 6 && bars <= 9, `${bars} replies in 4 seconds`);
  await p.click("Finish", WALK);
  assert.match(await p.text(WALK), /Not enough yet/);
  assert.match(await p.text(WALK), /Steady|1 in \d+ slow/); // a busy computer can be late once
}));
test("time out of sight or during a speed test is left out of a walk", () => on({ before: FAST }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await sleep(300);
  await p.click("Start test");
  assert.match(await p.text(`${WALK} .now`), /Paused during the speed test/);
  const bars = await p.count(`${WALK} rect`);
  await sleep(400);
  assert.equal(await p.count(`${WALK} rect`), bars);
  await p.click("Stop");
  await p.until((s, n) => document.querySelectorAll(`${s} rect`).length > n, WALK, bars);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} tbody`), /–\s*$/, "the pause is no gap");
}));

/** The page asks the site why a connection failed. It isn't blocked, so it only hears that this address is for WebSockets. */
const notBlocked = (p: Page) => void (p.errors = p.errors.filter((e) => !/status of 426 .*\/api\/monitor/.test(e)));
test("a walk outlives a broken connection, and counts the break as a gap", () => on({ before: FAST.replace("constructor() {", "constructor() { (window.__all ??= []).push(this); if (window.__down) return void window.setTimeout(() => this.close(), 50);") }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 5, WALK);
  await p.eval(() => { (window as any).__down = true; (window as any).__all.at(-1).close(); });
  await p.until((s) => /No reply for/.test(document.querySelector(s)!.textContent!), WALK);
  await sleep(300);
  await p.eval(() => ((window as any).__down = false));
  await p.until((s) => document.querySelectorAll(`${s} rect.bad`).length === 1, WALK);
  await p.until((s) => /Reply after/.test(document.querySelector(s)!.textContent!), WALK);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} tbody`), /[3-9] s\s*$/);
  notBlocked(p);
}));
test("a block that came while the walk had no connection ends it, without bad Wi-Fi", () => on({ before: FAST.replace("constructor() {", "constructor() { (window.__all ??= []).push(this); if (window.__down) return void window.setTimeout(() => this.close(), 50);") }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  await p.eval(() => {
    // Late enough that the wait would count as a gap if it weren't left out.
    window.fetch = () => new Promise((ok) => window.setTimeout(() => ok(Response.json({ reason: "blocked" }, { status: 403 })), 2500));
    (window as any).__down = true;
    (window as any).__all.at(-1).close();
  });
  await p.until((s) => /ended the connection on purpose/.test(document.querySelector(s)!.textContent!), WALK);
  // At this speed a busy computer can make a reply look slow, so only the gap tells.
  assert.match(await p.text(`${WALK} tbody`), /By the router\s.*\s–\s*$/);
}));

const LOCKS = "window.__locks = [0, 0]; Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => (window.__locks[0]++, { release: async () => void window.__locks[1]++ }) } });";
test("a walk lets the screen sleep again, also after a speed test in between", () => on({ before: FAST + LOCKS }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await sleep(100);
  await p.click("Start test");
  await sleep(50);
  await p.click("Stop");
  await sleep(100);
  await p.click("Finish", WALK);
  await sleep(50);
  assert.deepEqual(await p.eval(() => (window as any).__locks), [2, 2]);
}));
test("a dead room counts even when the phone was locked on the way there", () => on({ before: FAST.replace("constructor() {", "constructor() { if (window.__down) return void window.setTimeout(() => this.close(), 50);") }, async (p) => {
  const hide = (h: boolean) => p.eval((h) => { Object.defineProperty(document, "hidden", { value: h, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }, h);
  await p.click("I'm beside the router, start", WALK);
  await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  await p.fill(`${WALK} form input`, "Cellar");
  await p.click("I'm there", WALK);
  await hide(true);
  await p.eval(() => ((window as any).__down = true));
  await hide(false);
  await p.until((s) => /Connecting/.test(document.querySelector(s)!.textContent!), WALK);
  await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} .verdict`), /“Cellar” may have bad Wi-Fi/);
  notBlocked(p);
}));
test("two tabs with different Wi-Fi checks don't answer each other", () => on({ storage: { "speedtest.history": history([1, 2, 3, 4].map((h) => entry(NOW - h * HOUR))), "speedtest.wifi-result": { at: NOW, cable: false, kind: "lost", headline: "newer" } }, session: { "speedtest.wifi-check": { cable: false, room: "Den", near: [NOW - 4 * HOUR, NOW - 3 * HOUR], far: [NOW - 2 * HOUR, NOW - HOUR] } } }, async (p) => {
  assert.match(await p.text("section[aria-labelledby=wifi] .verdict"), /Den/);
  await p.eval(() => window.dispatchEvent(new StorageEvent("storage")));
  await p.settle();
  assert.equal((await p.saved("speedtest.wifi-result")).headline, "newer");
}));
test("the guide finds the plan while someone else's result is open", () => on({ path: `/${toHash(entry(NOW - 99 * HOUR))}`, storage: { "speedtest.history": history([entry(NOW - HOUR, { download: 8 })]) } }, async (p) => {
  await p.eval(() => document.querySelector<HTMLInputElement>("section[aria-labelledby=guide] input[value=slow]")!.click());
  await p.click("Enter my plan", "section[aria-labelledby=guide]");
  await p.until(() => document.querySelector<HTMLDetailsElement>(".results details")?.open);
}));
test("a device link that comes during a comparison waits for its end", () => on({}, async (p) => {
  await p.click("Test this device", DEVICE);
  await p.eval((h) => (location.hash = h), `#d=1_${Math.round(NOW / 1000).toString(36)}_90_40_90_40_Phone`);
  for (let i = 1; i <= 2; i++) {
    await p.until((n) => (window as any).__workers.engine.length === n, i);
    assert.doesNotMatch(await p.text(DEVICE), /“Phone”/);
    await p.skew(1000);
    await p.tell("engine", { type: "done", result: result() });
  }
  assert.equal(await p.eval(() => document.querySelector("datalist#names option")), null, "without a name, none is made up");
  await p.until((s) => /Compare this device with “Phone”/.test(document.querySelector(s)!.textContent!), DEVICE);
}));

const GUIDE = "section[aria-labelledby=guide]";
test("the guide answers from what is saved, and its button leads there", () => on({ width: 375, open: ["guide"], storage: { "speedtest.history": history([entry(NOW - HOUR, { download: 90 })]), "speedtest.plan": { download: 500, upload: 0 } } }, async (p) => {
  const pick = (id: string) => p.eval((s, id) => document.querySelector<HTMLInputElement>(`${s} input[value=${id}]`)!.click(), GUIDE, id);
  const seen = (id: string) => p.until((id) => { const r = document.getElementById(id)!.getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight && document.getElementById(id)!.closest("details")!.open; }, id);
  await pick("slow");
  await p.until((s) => /18% of the download you pay for/.test(document.querySelector(s)!.textContent!), GUIDE);
  await p.click("Open the Wi-Fi check", GUIDE);
  await seen("wifi");
  assert.equal(await p.eval(() => document.activeElement!.querySelector("h2")?.id), "wifi", "the keyboard goes along");
  await pick("drops");
  await p.click("Open the drop monitor", GUIDE);
  await seen("monitor");
  assert.ok(await p.eval(() => document.documentElement.scrollWidth <= innerWidth));
  await p.eval(() => localStorage.setItem("speedtest.history", "[]"));
  await p.reload();
  await pick("slow");
  await p.click("Run a test", GUIDE);
  await p.until(() => (window as any).__workers.engine.length === 1);
}));
test("a finished Wi-Fi check is remembered for the guide", () => on({ width: 375, storage: { "speedtest.wifi-result": { at: NOW - HOUR, cable: false, kind: "lost", headline: "Your Wi-Fi loses speed on the way to \u201cDen\u201d." } } }, async (p) => {
  await p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input[value=room]`)!.click(), GUIDE);
  await p.until((s) => /Likely the Wi-Fi in that room/.test(document.querySelector(s)!.textContent!), GUIDE);
  await p.click("Open the Wi-Fi walk", GUIDE);
}));

test("charts can be told apart without color", () => on({ storage: { "speedtest.history": history([1, 2, 3].map((h) => entry(NOW - h * HOUR))) } }, async (p) => {
  const dash = () => p.eval(() => [...document.querySelectorAll("section[aria-labelledby=history] path.upload, section[aria-labelledby=history] path.download")].map((e) => getComputedStyle(e).strokeDasharray));
  assert.deepEqual(await dash(), ["none", "6px, 5px"]);
  await p.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
  const marks: string[] = await p.eval(() => [...document.querySelectorAll("section[aria-labelledby=history] .legend i")].map((e) => getComputedStyle(e).background));
  assert.equal(new Set(marks).size, 2, "the legend still shows both");
}));
});
