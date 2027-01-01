// The Wi-Fi signal from an iPhone shortcut, and a walk that outlives its page.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";

const SHORTCUT = "https://www.icloud.com/shortcuts/0a1b2c3d4e5f";
let b: Awaited<ReturnType<typeof browser>>;
let offers: typeof b;
before(async () => { [b, offers] = await Promise.all([browser(), browser(`-signal-shortcut=${SHORTCUT}`)]); });
after(() => Promise.all([b?.close(), offers?.close()]));
async function on(o: PageOptions, use: (p: Page) => Promise<void>, where = b) {
  const p = await where.page(o);
  await use(p);
  await p.close();
}
const WALK = "section[aria-labelledby=walk]";
const KEY = "speedtest.walk";
const START = "I'm beside the router, start";
/** Ten times as fast as real life, with replies after 10 ms. */
const FAST = `{
  const [now, later, often] = [Date.now, setTimeout, setInterval], began = now();
  window.__base = Number(sessionStorage.__clock ?? 0);
  Date.now = () => { const t = began + window.__base + (now() - began) * 10; return t; };
  addEventListener("pagehide", () => (sessionStorage.__clock = Date.now() - now()));
  window.setTimeout = (f, t = 0, ...a) => later(f, t / 10, ...a);
  window.setInterval = (f, t = 0, ...a) => often(f, t / 10, ...a);
  window.WebSocket = class {
    static OPEN = 1; readyState = 0;
    constructor() { window.setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 20); }
    send() { window.setTimeout(() => this.readyState === 1 && this.onmessage?.({}), 10); }
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  };
}`;
const enough = (p: Page) => p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
const arrive = (p: Page, text: string) => p.eval((t) => void (location.hash = `signal=${t}`), text);
const said = (p: Page, what: RegExp) => p.until((s, r) => new RegExp(r).test(document.querySelector<HTMLElement>(s)!.innerText), WALK, what.source);
/** A walk another page saved, in the second room. */
const saved = (more: object = {}) => {
  const now = Date.now();
  const waits = Array.from({ length: 50 }, (_, i) => [i * 500, 10]);
  return { owner: "other", on: true, at: now - 60_000, began: now - 120_000, walk: { visits: [{ room: "By the router", start: now - 120_000, waits }, { room: "Den", start: now - 90_000, waits: waits.map(([t, m]) => [t! + 3000, m]) }], ways: [] }, ...more };
};

test("without a walk a signal still gets an answer, and leaves the address", async () => {
  await on({ path: "/#signal=-52%20dBm,-92,36,866,780", open: [] }, async (p) => {
    await said(p, /The Wi-Fi signal here is strong \(-52 dBm\)/);
    assert.equal(await p.eval(() => location.href.includes("#")), false);
    assert.match(await p.text(WALK), /Channel 36\. Noise -92 dBm/);
    await arrive(p, "-80,,,,"); // the same tab, again
    await said(p, /is weak \(-80 dBm\)/);
    assert.equal(await p.eval(() => location.hash), "");
    await arrive(p, "<img src=x onerror=alert(1)>");
    await said(p, /That signal couldn't be read/);
    assert.doesNotMatch(await p.text(WALK), /-80 dBm/, "the old one isn't taken for this one");
    await arrive(p, ",,,,");
    await said(p, /found no Wi-Fi signal/);
    assert.equal(await p.saved(KEY), null);
  });
});

test("a walk takes the signal into the room, and goes on after a reload without a gap", () => on({ before: FAST }, async (p) => {
  await p.click(START, WALK);
  await enough(p);
  await p.fill(`${WALK} form input`, "Den");
  await p.click("I'm there", WALK);
  await arrive(p, "-75,-90,11,100,90");
  await said(p, /Signal in “Den”: -75 dBm, weak\. Channel 11/);
  await enough(p);
  await p.reload();
  await said(p, /Now: Den/);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 3, WALK);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} thead`), /Signal/);
  assert.match(await p.text(`${WALK} tbody`), /Den\s+(Steady, \d+ ms|1 in \d+ slow)\s+–\s+-75 dBm, weak/);
  assert.match(await p.text(WALK), /“Den” was weak/);
  await p.reload(); // finished, and still there
  assert.match(await p.text(`${WALK} tbody`), /-75 dBm, weak/);
  assert.equal((await p.saved(KEY)).on, false);
  await arrive(p, "-50,,,,"); // nobody knows where this is, so it isn't added
  await said(p, /signal here is strong/);
  assert.match(await p.text(`${WALK} tbody`), /-75 dBm, weak/);
}));

test("a new tab from the shortcut goes on with the walk, and the time between is no gap", () => on({ before: FAST, path: "/#signal=-55,-90,36,866,780", storage: { [KEY]: saved() } }, async (p) => {
  await said(p, /Signal in “Den”: -55 dBm, strong/);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 3, WALK);
  const k = await p.saved(KEY);
  assert.notEqual(k.owner, "other");
  assert.equal(k.walk.visits[1].signal.rssi, -55);
  await p.click("Finish", WALK);
  // On a busy computer a reply can be late, which the fast clock makes ten times as late.
  assert.match(await p.text(`${WALK} tbody`), /Den\s+(Steady, \d+ ms|1 in \d+ slow)\s+–/);
  assert.doesNotMatch(await p.text(`${WALK} tbody`), /\d+ s\b|minute/);
}));

test("another tab only shows that a walk is under way, until asked to go on", () => on({ before: FAST, storage: { [KEY]: saved() } }, async (p) => {
  assert.match(await p.text(WALK), /under way in another tab, now in “Den”/);
  assert.equal((await p.saved(KEY)).owner, "other", "looking changes nothing");
  await p.click("Go on here", WALK);
  assert.match(await p.text(WALK), /Now: Den/);
  assert.notEqual((await p.saved(KEY)).owner, "other");
}));

test("two tabs: the one that lost the walk stops, and never writes over it", () => on({ before: FAST }, async (p) => {
  await p.click(START, WALK);
  await sleep(200);
  const theirs = JSON.stringify(saved());
  // Taken without this tab being told, as when it slept. It finds out before it saves.
  await p.eval((k, v) => localStorage.setItem(k, v), KEY, theirs);
  await said(p, /under way in another tab, now in “Den”/);
  assert.equal(await p.eval((k) => localStorage.getItem(k), KEY), theirs);
  await p.click("Go on here", WALK);
  await p.eval((k, v) => { localStorage.setItem(k, v); dispatchEvent(new StorageEvent("storage", { key: k })); }, KEY, theirs);
  await said(p, /under way in another tab/); // told at once
  const ended = JSON.stringify(saved({ on: false }));
  await p.eval((k, v) => { localStorage.setItem(k, v); dispatchEvent(new StorageEvent("storage", { key: k })); }, KEY, ended);
  await said(p, /No bad spot found/);
  assert.equal(await p.eval((k) => localStorage.getItem(k), KEY), ended);
}));

test("a walk that is too old or damaged is gone, and one that can't be saved still works", async () => {
  for (const bad of [saved({ at: Date.now() - 3_700_000 }), "{", { owner: "x", on: true, walk: { visits: [null] } }]) await on({ storage: { [KEY]: bad } }, async (p) => {
    assert.match(await p.text(WALK), /I'm beside the router, start/);
    assert.equal(await p.eval((k) => localStorage.getItem(k), KEY), null);
  });
  await on({ before: `${FAST}; Storage.prototype.setItem = () => { throw new Error("full"); };` }, async (p) => {
    await p.click(START, WALK);
    await enough(p);
    await p.click("Finish", WALK);
    assert.match(await p.text(WALK), /This list is gone when you close the page/);
  });
});

test("the shortcut is offered only if the owner has one", async () => {
  await on({}, async (p) => assert.doesNotMatch(await p.text(WALK), /shortcut/i));
  await on({ width: 320, dark: true, before: FAST, path: "/#signal=-64,-90,36,866,780", storage: { [KEY]: saved() } }, async (p) => {
    assert.equal(await p.eval((s) => document.querySelector<HTMLAnchorElement>(`${s} a`)!.href, WALK), SHORTCUT);
    await said(p, /Signal in “Den”/);
    if (process.env.SHOTS) await p.screenshot(`${process.env.SHOTS}/walking.png`);
    await p.click("Finish", WALK);
    assert.ok(await p.eval(() => document.documentElement.scrollWidth <= 320));
    if (process.env.SHOTS) await p.screenshot(`${process.env.SHOTS}/walked.png`);
  }, offers);
});

test("a site that ends the walk's connection on purpose isn't bad Wi-Fi", () => on({ before: FAST.replace("send() {", "send() { if (window.__block) return void window.setTimeout(() => { this.readyState = 3; this.onclose({ code: 1008 }); }, 1300);") }, async (p) => {
  await p.click(START, WALK);
  await enough(p);
  // It comes during a wait that would count as a gap if it weren't left out.
  await p.eval(() => void ((window as any).__block = true));
  await said(p, /ended the connection on purpose/);
  await said(p, /Walk again/);
  // At this speed a busy computer can make a reply look slow, so only the gap tells.
  assert.match(await p.text(`${WALK} tbody`), /By the router\s+(Steady, \d+ ms|1 in \d+ slow)\s+–\s*$/);
}));
