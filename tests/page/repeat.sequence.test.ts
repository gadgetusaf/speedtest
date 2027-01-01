// Repeating the test and the Wi-Fi check, when things happen twice, out of order,
// at bad moments or not at all. The clock is fake, and its beat is given by hand.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const MINUTE = 60_000;
const NOON = Date.UTC(2026, 5, 10, 12, 0, 5);
const REPEAT = "section[aria-labelledby=repeat]";
const WIFI = "section[aria-labelledby=wifi]";
const METER = "section[aria-label=Test]";
const NAME = `${METER} input[list=names]`;
const NEAR = "I'm there, test it";
const FAR = "I'm in the room, test it";
const AGAIN = "Test this spot again";

/** A page whose clock starts at `from`, and whose one-second timers wait for `beat`. */
async function open(o: PageOptions & { from?: number; zone?: string } = {}): Promise<Page> {
  const { from = NOON, zone = "UTC", ...rest } = o;
  const p = await b.page({ ...rest, before: `
    window.__skew = ${from} - Date.now();
    window.__beats = new Map();
    const [set, clear] = [window.setInterval, window.clearInterval];
    let id = 1e9;
    window.setInterval = (f, ms, ...a) => { if (ms !== 1000) return set(f, ms, ...a); __beats.set(++id, f); return id; };
    window.clearInterval = (i) => { if (!__beats.delete(i)) clear(i); };
    ${o.before ?? ""}` });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: zone });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  return p;
}
/** Moves the clock, then lets the page's one-second timers fire once. */
async function beat(p: Page, ms = 0): Promise<void> {
  await p.skew(ms);
  await p.eval(() => { for (const f of [...(window as any).__beats.values()]) f(); });
  await p.settle();
}
const timers = (p: Page) => p.eval<number>("__beats.size");
/** How many speed tests were ever started. */
const started = (p: Page) => p.eval<number>("__workers.engine.length");
const testing = (p: Page) => p.eval<boolean>("__workers.engine.some((w) => !w.ended)");
async function answer(p: Page, message: unknown): Promise<void> {
  assert.equal(await testing(p), true, "a test should be running, to be answered");
  await p.tell("engine", message);
}
const finish = (p: Page, download = 480) => answer(p, { type: "done", result: result({ download }) });
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** What the live regions in a row say, one after the other. */
const says = async (p: Page, row: string) =>
  flat(await p.eval((r) => [...document.querySelectorAll<HTMLElement>(`${r} [role=status]`)].map((e) => e.innerText).join(" "), row));
const text = async (p: Page, selector: string) => flat(await p.text(selector));
/** What is announced for closed rows. */
const announced = (p: Page) => p.eval<string>(() => [...document.querySelectorAll("main > div > p[role=status]")].map((e) => e.textContent).join("").replace(/\s+/g, " ").trim());
const summary = (p: Page, id: string) => p.eval((id) => document.getElementById(id)!.closest("summary")!.click(), id).then(() => p.settle());
const focused = (p: Page) => p.eval<string>(() => document.activeElement === document.body ? "nothing" : document.activeElement!.textContent!.trim());
const focus = (p: Page, row: string, name: string) => p.eval((r, n) => [...document.querySelectorAll<HTMLElement>(`${r} button`)].find((x) => x.textContent!.trim() === n)!.focus(), row, name);
const names = async (p: Page) => (await p.saved<string[]>("speedtest.history")).map((e) => decodeURIComponent(e.split("_")[7] ?? ""));
const enabled = (p: Page, row: string, name: string) =>
  p.eval((r, n) => { const e = [...document.querySelectorAll<HTMLButtonElement>(`${r} button`)].find((x) => x.textContent!.trim() === n); return e ? !e.disabled && e.ariaDisabled !== "true" : null; }, row, name);

test("repeat: three hours asleep are made up for by one test, not six", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 12:30 PM. 1 test done.");
  await beat(p, 3 * HOUR);
  assert.equal(await started(p), 2, "tests started after waking");
  await finish(p);
  for (let i = 0; i < 3; i++) await beat(p, 1000);
  assert.equal(await started(p), 2, "tests started in the seconds after that");
  assert.equal(await says(p, REPEAT), "Next test at 3:30 PM. 2 tests done.");
  await p.close();
});

test("repeat: waking after the 12 hours ends it without a test, and says so though the row is closed", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  await summary(p, "repeat");
  await beat(p, 20 * HOUR);
  assert.equal(await started(p), 1);
  assert.equal(await announced(p), "Repeat the test: Finished after 12 hours. 1 test done.");
  assert.equal(await text(p, `${REPEAT} summary`), "Repeat the test Finished after 12 hours. 1 test done.");
  assert.equal(await timers(p), 0, "timers left behind");
  await p.close();
});

test("repeat: a test that outlasts its turn and the 12 hours is never doubled, and still counts", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await beat(p, 31 * MINUTE);
  assert.equal(await started(p), 1, "tests started while one is running");
  await beat(p, 12 * HOUR);
  assert.equal(await says(p, REPEAT), "Testing now. 0 tests done.");
  await finish(p);
  await beat(p, 1000);
  assert.equal(await started(p), 1, "tests started after the end");
  assert.equal(await says(p, REPEAT), "Finished after 12 hours. 1 test done.");
  await p.close();
});

test("repeat: the hour that comes twice in autumn is neither skipped nor added", async () => {
  // 1:50 AM in New York, ten minutes before clocks go back to 1:00.
  const p = await open({ from: Date.UTC(2026, 10, 1, 5, 50, 5), zone: "America/New_York" });
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 1:20 AM. 1 test done.");
  await beat(p, 29 * MINUTE);
  assert.equal(await started(p), 1, "tests started by 1:19");
  await beat(p, MINUTE);
  assert.equal(await started(p), 2, "tests started by 1:20");
  await finish(p);
  await beat(p, 11 * HOUR + 29 * MINUTE);
  assert.equal(await started(p), 3, "tests started a minute before 12 hours are over");
  await finish(p);
  await beat(p, 30 * MINUTE);
  assert.equal(await says(p, REPEAT), "Finished after 12 hours. 3 tests done.");
  await p.close();
});

test("repeat: a turn that falls in someone's own test waits for it, and only its own tests count", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  await p.skew(29 * MINUTE);
  await p.click("Run again", METER);
  await beat(p, 2 * MINUTE);
  assert.equal(await started(p), 2, "tests started while the person's own is running");
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 12:31 PM. 1 test done.");
  await beat(p, 1000);
  assert.equal(await started(p), 3, "the turn that waited");
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 1:01 PM. 2 tests done.");
  await p.close();
});

test("repeat: a broken test is counted apart, a busy server is asked again soon, and the next still comes on time", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await answer(p, { type: "error", message: "busy", refusal: { reason: "busy", retryAfter: 60 } });
  assert.equal(await says(p, REPEAT), "Next test at 12:01 PM. 0 tests done, 1 couldn't run.");
  assert.match(await text(p, REPEAT), /Couldn't run at 12:00 PM: the server was busy\./);
  await beat(p, 50_000);
  assert.equal(await started(p), 1, "asked before the server said");
  await beat(p, 25_000);
  assert.equal(await started(p), 2, "asked again");
  await answer(p, { type: "error", message: "busy", refusal: { reason: "busy", retryAfter: 60 } });
  assert.equal(await says(p, REPEAT), "Next test at 12:30 PM. 0 tests done, 1 couldn't run.", "one turn, and no third try");
  await beat(p, 29 * MINUTE);
  await answer(p, { type: "error", message: "Connection lost" });
  assert.equal(await says(p, REPEAT), "Next test at 1:00 PM. 0 tests done, 2 couldn't run.");
  await beat(p, 30 * MINUTE);
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 1:30 PM. 1 test done, 2 couldn't run.");
  assert.match(await text(p, REPEAT), /A cross marks a test that couldn't run\. Couldn't run at 12:01 PM: the server was busy\. Couldn't run at 12:30 PM: the test broke off\./);
  assert.deepEqual([await p.count(`${REPEAT} svg.bars rect`), await p.count(`${REPEAT} svg.bars path`)], [1, 2]);
  await p.close();
});

test("repeat: a test that works after a busy moment leaves no trace of the refusal", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await answer(p, { type: "error", message: "busy", refusal: { reason: "client_busy", retryAfter: 30 } });
  await beat(p, 45_000);
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 12:30 PM. 1 test done.");
  assert.doesNotMatch(await text(p, REPEAT), /Couldn't run/);
  await p.close();
});

test("repeat: the main Stop button ends the whole series, and a new one counts from zero", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  await beat(p, 30 * MINUTE);
  await p.click("Stop", METER);
  assert.equal(await testing(p), false);
  assert.equal(await says(p, REPEAT), "");
  assert.equal(await timers(p), 0, "timers left behind");
  await beat(p, HOUR);
  assert.equal(await started(p), 2, "tests started after Stop");
  await p.click("Start repeating", REPEAT);
  await beat(p);
  assert.equal(await says(p, REPEAT), "Testing now. 0 tests done.");
  await p.close();
});

test("repeat: Stop repeating lets the running test finish, keeps it, and can't be started over it", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await focus(p, REPEAT, "Stop repeating");
  await p.key("Enter");
  assert.equal(await testing(p), true, "the test goes on");
  assert.equal(await focused(p), "Start repeating", "the keyboard keeps its place");
  for (const [key, code] of [["Enter", "Enter"], [" ", "Space"]] as const) await p.key(key, code);
  await p.eval(() => (document.activeElement as HTMLElement).click());
  await p.settle();
  assert.equal(await focused(p), "Start repeating", "a faded button does nothing");
  assert.equal(await enabled(p, REPEAT, "Start repeating"), false, "can start again meanwhile");
  await finish(p, 222);
  assert.match(await text(p, "section[aria-labelledby=history] tbody"), /\b222\b/);
  assert.equal(await says(p, REPEAT), "");
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  assert.equal(await says(p, REPEAT), "Next test at 12:30 PM. 1 test done.");
  await p.close();
});

test("repeat: slow tests don't lower the limit, and a notification that fails doesn't stop the next", async () => {
  const p = await open({
    storage: { "speedtest.history": history([entry(NOON - HOUR), entry(NOON - 2 * HOUR)]) },
    before: `window.__shown = [];
      window.Notification = class { static permission = "granted"; constructor(title, o) { __shown.push(title + " / " + o.body); if (__shown.length === 1) throw new TypeError("no"); } };
      navigator.serviceWorker.getRegistration = async () => undefined;`,
  });
  await p.fill(`${REPEAT} input[type=checkbox]`, true);
  await p.click("Start repeating", REPEAT);
  // 70% of the usual 480 is 336. Had it followed the slow tests, 300 would pass.
  for (const mbps of [100, 100, 100, 300, 336]) {
    await beat(p, 30 * MINUTE);
    await finish(p, mbps);
  }
  const note = (mbps: number) => `Slow: ${mbps} Mbps / Download is below your limit of 336 Mbps.`;
  assert.deepEqual(await p.eval("__shown"), [note(100), note(100), note(100), note(300)]);
  assert.equal(await says(p, REPEAT), "Below your limit: 12:30 PM, 100 Mbps; 1:00 PM, 100 Mbps; 1:30 PM, 100 Mbps; 2:00 PM, 300 Mbps Next test at 3:00 PM. 5 tests done.");
  await p.close();
});

test("repeat: switching alerts off before answering the browser's question leaves no warning", async () => {
  const p = await open({ before: `window.Notification = class { static permission = "default"; static requestPermission() { return new Promise((r) => (window.__reply = r)); } };` });
  try {
    await p.fill(`${REPEAT} input[type=checkbox]`, true);
    await p.fill(`${REPEAT} input[type=checkbox]`, false);
    await p.eval(`__reply("denied")`);
    await p.settle();
    assert.doesNotMatch(await text(p, REPEAT), /blocking notifications/);
  } finally {
    await p.close();
  }
});

test("repeat: a name given between two tests is carried on, but not into the next series", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  await p.fill(NAME, "Desk");
  await beat(p, 30 * MINUTE);
  await finish(p);
  await p.click("Stop repeating", REPEAT);
  await p.click("Start repeating", REPEAT);
  await beat(p, MINUTE);
  await finish(p);
  assert.deepEqual(await names(p), ["", "Desk", "Desk"], "newest first");
  await p.close();
});

test("repeat: a series stopped during its test doesn't hand a name to the next series", async () => {
  const p = await open();
  try {
    await p.click("Start repeating", REPEAT);
    await beat(p);
    await p.click("Stop repeating", REPEAT);
    await finish(p);
    await p.fill(NAME, "Desk");
    await p.click("Start repeating", REPEAT);
    await beat(p, MINUTE);
    await finish(p);
    assert.deepEqual(await names(p), ["", "Desk"], "newest first");
  } finally {
    await p.close();
  }
});

test("repeat: the Enter key starts and stops it without losing focus, and a reload doesn't resume it", async () => {
  const p = await open();
  await focus(p, REPEAT, "Start repeating");
  await p.key("Enter");
  assert.equal(await focused(p), "Stop repeating");
  await p.key("Enter");
  assert.equal(await focused(p), "Start repeating");
  await p.key("Enter");
  assert.equal(await focused(p), "Stop repeating");
  await p.reload();
  await beat(p, HOUR);
  assert.equal(await started(p), 0, "tests started after the reload");
  assert.equal(await enabled(p, REPEAT, "Start repeating"), true);
  await p.close();
});

test("wifi: a phone that drops the page on the way to the room keeps the first spot", async () => {
  const p = await open();
  await p.fill(`${WIFI} input[placeholder="Other room"]`, "  Attic   desk ");
  await p.click(NEAR, WIFI);
  await finish(p, 400);
  await finish(p, 500);
  await p.reload();
  await p.skew(HOUR);
  assert.equal(await says(p, WIFI), "Done.");
  await p.click(FAR, WIFI);
  await finish(p, 90);
  assert.equal(await says(p, WIFI), "Done. Testing, 2 of 2. Stay where you are.");
  await finish(p, 180);
  // Medians: 450 there, 135 here, so 70% lower.
  assert.match(await says(p, WIFI), /^Done\. Done\. Your Wi-Fi loses speed on the way to “Attic desk”\. Download is 70% lower there: 135 Mbps, against 450 by the router\./);
  assert.deepEqual(await names(p), ["Attic desk", "Attic desk", "By the router", "By the router"]);
  await p.close();
});

test("wifi: a spot cut short, by an error or a reload, starts over and its lone test is not used", async () => {
  const p = await open();
  await p.click(NEAR, WIFI);
  await finish(p, 30);
  await answer(p, { type: "error", message: "Connection lost" });
  assert.equal(await says(p, WIFI), "The test couldn't finish (Connection lost). Check your connection and try again.");
  assert.equal(await enabled(p, WIFI, FAR), false, "the room can be tested after one good test");
  await p.click(NEAR, WIFI);
  assert.equal(await says(p, WIFI), "Testing, 1 of 2. Stay where you are.");
  await finish(p, 40);
  await p.reload();
  await p.skew(HOUR);
  assert.equal(await enabled(p, WIFI, FAR), false, "the room can be tested after a reload halfway");
  await p.click(NEAR, WIFI);
  await finish(p, 400);
  await finish(p, 400);
  await p.click(FAR, WIFI);
  await finish(p, 100);
  await finish(p, 100);
  assert.match(await says(p, WIFI), /Download is 75% lower there: 100 Mbps, against 400 by the router\./);
  await p.close();
});

test("wifi: a browser that refuses to save anything still gives the answer", async () => {
  const p = await open({ before: `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };` });
  for (const spot of [NEAR, FAR]) {
    await p.click(spot, WIFI);
    await finish(p);
    await finish(p);
  }
  assert.match(await says(p, WIFI), /“Other room” is about as fast as beside the router\./);
  await p.close();
});

test("wifi: deleting one of its tests takes the answer back, and undoing that returns it", async () => {
  const at = [1, 2, 3, 4].map((n) => NOON - n * HOUR);
  const p = await open({
    storage: { "speedtest.history": history(at.map((t, i) => entry(t, { download: i < 2 ? 100 : 400 }))) },
    session: { "speedtest.wifi-check": { cable: false, room: "Den", near: [at[3], at[2]], far: [at[1], at[0]] } },
  });
  const answered = async () => (await text(p, WIFI)).includes("Your Wi-Fi loses speed on the way to “Den”.");
  assert.equal(await answered(), true, "at first");
  await p.eval((t) => document.querySelector(`[data-at="${t}"]`)!.closest("tr")!.querySelector("button")!.click(), at[3]!);
  await p.settle();
  assert.equal(await answered(), false, "after deleting");
  assert.equal(await enabled(p, WIFI, NEAR), true, "the first spot can be tested again");
  await p.click("Undo");
  assert.equal(await answered(), true, "after Undo");
  assert.equal(await enabled(p, WIFI, AGAIN), true);
  await p.close();
});

test("wifi: a closed row follows the check and announces the answer once it is there", async () => {
  const p = await open();
  await p.fill(`${WIFI} input[placeholder="Other room"]`, "Den");
  await p.click(NEAR, WIFI);
  await summary(p, "wifi");
  assert.equal(await text(p, `${WIFI} summary`), "Wi-Fi check Testing Stay where you are: test 1 of 2");
  await finish(p, 400);
  assert.equal(await text(p, `${WIFI} summary`), "Wi-Fi check Testing Stay where you are: test 2 of 2");
  await finish(p, 400);
  assert.equal(await text(p, `${WIFI} summary`), "Wi-Fi check Halfway there: now test in the other room");
  assert.equal(await announced(p), "");
  await summary(p, "wifi");
  await p.click(FAR, WIFI);
  await summary(p, "wifi");
  await finish(p, 100);
  await finish(p, 100);
  assert.equal(await announced(p), "Wi-Fi check: Your Wi-Fi loses speed on the way to “Den”.");
  await p.close();
});

test("wifi: on a narrow phone, the answer for a long one-word room name stays on the screen", async () => {
  const at = [1, 2, 3, 4].map((n) => NOON - n * HOUR);
  const p = await open({
    width: 320,
    storage: { "speedtest.history": history(at.map((t, i) => entry(t, { download: i < 2 ? 100 : 400 }))) },
    session: { "speedtest.wifi-check": { cable: false, room: "HAUSMEISTERWOHNUNGSWERKSTATT", near: [at[3], at[2]], far: [at[1], at[0]] } },
  });
  try {
    assert.match(await text(p, WIFI), /“HAUSMEISTERWOHNUNGSWERKSTATT”/);
    assert.equal(await p.eval(() => document.documentElement.scrollWidth), 320, "page width");
  } finally {
    await p.close();
  }
});

test("wifi: a later test of one's own that fails is not blamed on the check", async () => {
  const p = await open();
  try {
    await p.click(NEAR, WIFI);
    await p.click("Stop", WIFI);
    assert.equal(await says(p, WIFI), "Test stopped.");
    await summary(p, "wifi");
    await p.click("Run again", METER);
    await answer(p, { type: "error", message: "Connection lost" });
    assert.doesNotMatch(await announced(p), /Connection lost/);
  } finally {
    await p.close();
  }
});

test("wifi: a keyboard user keeps their place when a button they press is replaced", async () => {
  const p = await open();
  try {
    const kept: Record<string, string> = {};
    await focus(p, WIFI, NEAR);
    await p.key("Enter");
    kept[NEAR] = await focused(p);
    await focus(p, WIFI, "Stop");
    await p.key("Enter");
    kept.Stop = await focused(p);
    await p.click(NEAR, WIFI);
    await finish(p);
    await finish(p);
    await focus(p, WIFI, "Start a new check");
    await p.key("Enter");
    kept["Start a new check"] = await focused(p);
    assert.deepEqual(Object.entries(kept).filter(([, now]) => now === "nothing"), []);
  } finally {
    await p.close();
  }
});
