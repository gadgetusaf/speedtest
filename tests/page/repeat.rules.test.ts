// The promises of "Repeat the test" and "Wi-Fi check", at and around their limits.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Result } from "../../engine/types.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const MINUTE = 60_000;
/** 09:00 on a Monday, UTC. */
const NINE = Date.UTC(2026, 0, 5, 9);
const REPEAT = "section[aria-labelledby=repeat]";
const WIFI = "section[aria-labelledby=wifi]";
const LIMIT = `${REPEAT} input[type=number]`;
const ALERT = `${REPEAT} input[type=checkbox]`;
const past = (...downloads: number[]) => history(downloads.map((download, i) => entry(NINE - (i + 1) * HOUR, { download })));

/** The clock stands still at 09:00 until `skew`, and the page's one-second timer only goes off in `beat`. */
const CLOCK = `
  Date.now = () => ${NINE} + window.__skew;
  const real = [window.setInterval.bind(window), window.clearInterval.bind(window)];
  window.__beats = new Map(); let id = 1e9;
  window.setInterval = (f, ms, ...a) => { if (ms !== 1000) return real[0](f, ms, ...a); window.__beats.set(++id, f); return id; };
  window.clearInterval = (i) => { if (!window.__beats.delete(i)) real[1](i); };`;
/** Notifications that answer `answer` when asked, and are only noted down. */
const notifications = (answer: string) => `
  window.__asked = 0; window.__shown = [];
  window.Notification = class { static permission = "default";
    static async requestPermission() { window.__asked++; return (Notification.permission = "${answer}"); }
    constructor(title, options) { window.__shown.push([title, options.body]); } };
  navigator.serviceWorker.getRegistration = async () => undefined;`;

async function visit({ before = "", ...o }: PageOptions = {}): Promise<Page> {
  const p = await b.page({ ...o, before: CLOCK + before });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-GB" });
  return p;
}
async function beat(p: Page) {
  await p.eval(() => (window as any).__beats.forEach((f: () => void) => f()));
  await p.settle();
}
const started = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
/** What the last line of the row says about repeating. */
const status = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} p[role=status]`)].at(-1)!.innerText, REPEAT);
const has = async (p: Page, where: string, text: string) => (await p.text(where)).includes(text);
const enabled = (p: Page, where: string, name: string) => p.eval((w, n) => {
  const e = [...document.querySelectorAll<HTMLButtonElement>(`${w} button`)].find((x) => x.textContent!.trim() === n);
  return e ? !e.disabled && e.ariaDisabled !== "true" : null;
}, where, name);
const finish = (p: Page, more: Partial<Result> = {}) => p.tell("engine", { type: "done", result: result(more) });
/** The timer goes off, and the test that this starts finishes. */
async function repeated(p: Page, download = 480) {
  const n = await started(p);
  await beat(p);
  assert.equal(await started(p), n + 1, "one repeated test should have started");
  await finish(p, { download });
}

// Side by side, as each has its own page.
describe("repeat and Wi-Fi check", { concurrency: 4 }, () => {
test("repeats at exactly the chosen interval, and shows when", async () => {
  const p = await visit();
  let n = 0;
  for (const [minutes, next, later] of [[15, "09:15", "09:30"], [30, "09:46", "10:16"], [60, "10:47", "11:47"]] as const) {
    await p.fill(`${REPEAT} select`, `${minutes}`);
    await p.click("Start repeating");
    await beat(p);
    assert.equal(await started(p), ++n, `${minutes}: the first test starts at once`);
    assert.equal(await status(p), "Testing now. 0 tests done.", `${minutes}`);
    await finish(p);
    assert.equal(await status(p), `Next test at ${next}. 1 test done.`, `${minutes}`);
    await p.skew(minutes * MINUTE - 1);
    await beat(p);
    assert.equal(await started(p), n, `${minutes}: 1 ms early`);
    await p.skew(1);
    await beat(p);
    assert.equal(await started(p), ++n, `${minutes}: on time`);
    await finish(p);
    assert.equal(await status(p), `Next test at ${later}. 2 tests done.`, `${minutes}`);
    await p.click("Stop repeating");
    assert.equal(await status(p), "", `${minutes}: stopped`);
    await p.skew(MINUTE);
  }
  await p.close();
});

test("after the computer slept, one test runs and the next is a full interval later", async () => {
  const p = await visit();
  await p.click("Start repeating");
  await repeated(p);
  await p.skew(3 * HOUR + 10 * MINUTE);
  await repeated(p);
  assert.equal(await status(p), "Next test at 12:40. 2 tests done.");
  await beat(p);
  assert.equal(await started(p), 2, "missed tests aren't made up for");
  await p.close();
});

test("stops after 12 hours and not before, then can start afresh", async () => {
  const p = await visit();
  await p.fill(`${REPEAT} select`, "60");
  await p.click("Start repeating");
  await repeated(p);
  await p.skew(11 * HOUR);
  await repeated(p);
  await p.skew(HOUR - 1);
  await beat(p);
  assert.equal(await status(p), "Next test at 21:00. 2 tests done.", "1 ms before the end");
  await p.skew(1);
  await beat(p);
  assert.equal(await started(p), 2, "no test at the end itself");
  assert.equal(await status(p), "Finished after 12 hours. 2 tests done.");
  await p.click("Start repeating");
  await repeated(p);
  assert.equal(await status(p), "Next test at 22:00. 1 test done.");
  await p.close();
});

test("a series shows its slowest and fastest test once there are two", async () => {
  const p = await visit();
  const drawn = () => p.count(`${REPEAT} svg.bars rect`);
  await p.click("Start repeating");
  await repeated(p, 480);
  assert.equal(await drawn(), 0);
  await p.skew(30 * MINUTE);
  await repeated(p, 90);
  assert.equal(await drawn(), 2);
  assert.ok(await has(p, REPEAT, "Slowest download 90.0 Mbps at 09:30, fastest 480 Mbps at 09:00."), await p.text(REPEAT));
  await p.click("Stop repeating");
  assert.equal(await drawn(), 2, "still there to read after stopping");
  await p.click("Start repeating");
  assert.equal(await drawn(), 0, "cleared by a new start");
  await p.close();
});

test("a test that can't run is counted apart and tried again at the usual time", async () => {
  const p = await visit();
  await p.click("Start repeating");
  for (const [i, next] of ["09:30", "10:00"].entries()) {
    await beat(p);
    await p.tell("engine", { type: "error", message: "no", refusal: { reason: "hourly", retryAfter: 600 } });
    assert.equal(await status(p), `Next test at ${next}. 0 tests done, ${i + 1} couldn't run.`);
    await beat(p);
    assert.equal(await started(p), i + 1, "no hurried second try");
    await p.skew(30 * MINUTE);
  }
  await repeated(p);
  assert.equal(await status(p), "Next test at 10:30. 1 test done, 2 couldn't run.");
  await p.close();
});

test("the main Stop button ends repeating too, and repeating can't start during another test", async () => {
  const p = await visit();
  await p.click("Start repeating");
  await beat(p);
  assert.equal(await enabled(p, REPEAT, "Stop repeating"), true, "during its own test");
  await p.click("Stop", ".meter");
  assert.equal(await status(p), "");
  assert.equal(await enabled(p, REPEAT, "Start repeating"), true, "once stopped");
  await p.skew(HOUR);
  await beat(p);
  assert.equal(await started(p), 1, "nothing runs after Stop");
  await p.click("Run again", ".meter");
  assert.equal(await enabled(p, REPEAT, "Start repeating"), false, "during another test");
  await finish(p);
  assert.equal(await enabled(p, REPEAT, "Start repeating"), true, "after it");
  await p.close();
});

test("says how much data the chosen interval will use, before it starts", async () => {
  // 480 + 41 Mbps for 10.5 s is 0.684 GB; 12 hours hold 48, 24 or 12 tests.
  const p = await visit({ storage: { "speedtest.history": history([entry(NINE - HOUR)]) } });
  for (const [minutes, total] of [["15", "33 GB"], ["30", "16 GB"], ["60", "8.2 GB"]] as const) {
    await p.fill(`${REPEAT} select`, minutes);
    assert.ok(await has(p, REPEAT, `At your last speeds, that's up to 680 MB a test, or ${total} over 12 hours.`), `${minutes}: ${await p.text(REPEAT)}`);
  }
  assert.ok(await has(p, WIFI, "At your last speeds, all of it uses up to 2.7 GB."), "four tests for the Wi-Fi check");
  await p.close();
});

test("the suggested limit follows the last ten tests until alerts are on, then stays", async () => {
  const p = await visit({ storage: { "speedtest.history": past(60, 70, 80, 90, 100, 200, 200, 200, 200, 200, 1) }, before: notifications("granted") });
  const limit = () => p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, LIMIT);
  assert.equal(await limit(), "105", "70% of 150, without the eleventh");
  await p.click("Start repeating");
  await repeated(p, 120);
  assert.equal(await limit(), "77", "70% of 110, now that the oldest is left out");
  await p.fill(ALERT, true);
  for (const slow of [10, 76]) {
    await p.skew(30 * MINUTE);
    await repeated(p, slow);
  }
  assert.equal(await limit(), "77", "a slow test doesn't lower it");
  assert.deepEqual(await p.eval("__shown.length"), 2);
  await p.close();
});

test("alerts below the limit but not at it, and a new start clears the marks", async () => {
  const p = await visit({ before: notifications("granted") });
  await p.fill(LIMIT, "90.5");
  await p.fill(ALERT, true);
  await p.click("Start repeating");
  await repeated(p, 90.5);
  assert.deepEqual(await p.eval("__shown"), [], "at the limit");
  assert.ok(!(await has(p, REPEAT, "Below your limit")));
  for (const slow of [90.4, 0.94]) {
    await p.skew(30 * MINUTE);
    await repeated(p, slow);
  }
  assert.deepEqual(await p.eval("__shown"), [
    ["Slow: 90.4 Mbps", "Download is below your limit of 90.5 Mbps."],
    ["Slow: 0.94 Mbps", "Download is below your limit of 90.5 Mbps."],
  ]);
  assert.ok(await has(p, REPEAT, "Below your limit: 09:30, 90.4 Mbps; 10:00, 0.94 Mbps"), await p.text(REPEAT));
  await p.click("Stop repeating");
  assert.ok(await has(p, REPEAT, "Below your limit: 09:30"), "still there to read after stopping");
  await p.click("Start repeating");
  assert.ok(!(await has(p, REPEAT, "Below your limit")), "cleared by a new start");
  await p.close();
});

test("asks about notifications only when alerts are turned on; if refused, still marks slow tests", async () => {
  const p = await visit({ before: notifications("denied") });
  const refused = "This browser is blocking notifications for this site, so slow tests will only be marked here.";
  await p.fill(LIMIT, "50");
  await p.click("Start repeating");
  await repeated(p, 20);
  assert.equal(await p.eval("__asked"), 0, "before alerts are on");
  assert.ok(!(await has(p, REPEAT, "Below your limit")), "no marks before alerts are on");
  await p.fill(ALERT, true);
  assert.equal(await p.eval("__asked"), 1);
  assert.ok(await has(p, REPEAT, refused));
  await p.skew(30 * MINUTE);
  await repeated(p, 30);
  assert.ok(await has(p, REPEAT, "Below your limit: 09:30, 30.0 Mbps"), await p.text(REPEAT));
  assert.deepEqual(await p.eval("__shown"), []);
  await p.fill(ALERT, false);
  assert.ok(!(await has(p, REPEAT, refused)), "the note goes when alerts are off");
  await p.close();
});

test("without notifications it says what iPhones need; a closed row counts and says slow tests", async () => {
  const p = await visit({ open: [], before: "delete window.Notification;" });
  const row = "#repeat ~ span:last-child";
  const said = () => p.text("main > div > p[role=status]");
  assert.equal(await p.text(row), "Every 15, 30 or 60 minutes, to see when it slows down");
  await p.fill(LIMIT, "50");
  await p.fill(ALERT, true);
  assert.ok((await p.eval((s) => document.querySelector(s)!.textContent!, REPEAT)).includes("On an iPhone or iPad, add the site to your Home Screen and open it from there."));
  await p.click("Start repeating");
  await repeated(p, 40);
  assert.equal(await p.text(row), "Next test at 09:30. 1 test done. 1 below your limit.");
  assert.equal(await said(), "Repeat the test: Below your limit at 09:00: 40.0 Mbps.");
  await p.skew(12 * HOUR);
  await beat(p);
  assert.equal(await p.text(row), "Finished after 12 hours. 1 test done. 1 below your limit.");
  assert.equal(await said(), "Repeat the test: Finished after 12 hours. 1 test done.");
  await p.close();
});

const NO_LIMIT = "Enter a limit to get alerts.";
test("asks for a limit while alerts have none", async () => {
  const p = await visit({ before: notifications("granted") });
  assert.ok(!(await has(p, REPEAT, NO_LIMIT)), "alerts are off");
  await p.fill(ALERT, true);
  for (const [typed, asks] of [["", true], ["0.5", false], ["0", true], ["25", false], ["", true]] as const) {
    await p.fill(LIMIT, typed);
    assert.equal(await has(p, REPEAT, NO_LIMIT), asks, `limit "${typed}"`);
  }
  await p.close();
});

test("asks for a limit when the one given is below zero", async () => {
  const p = await visit({ before: notifications("granted") });
  await p.fill(ALERT, true);
  await p.fill(LIMIT, "-5");
  const asks = await has(p, REPEAT, NO_LIMIT);
  await p.close();
  assert.equal(asks, true, "limit -5");
});

type Speeds = [download: number, upload: number][];
const TIMES = { near: [NINE - 4 * HOUR, NINE - 3 * HOUR], far: [NINE - 2 * HOUR, NINE - HOUR] };
/** Opens the page with both spots tested. `says` changes the speeds, as another tab would, and gives the outcome. */
async function checked(cable = false, plan = { download: 0, upload: 0 }) {
  const p = await visit({ open: ["wifi"], storage: { "speedtest.plan": plan }, session: { "speedtest.wifi-check": { cable, room: "Attic", ...TIMES } } });
  const says = async (near: Speeds, far: Speeds): Promise<string[]> => {
    const all = (["near", "far"] as const).flatMap((spot) => (spot === "near" ? near : far).map(([download, upload], i) => entry(TIMES[spot][i]!, { download, upload })));
    return p.eval(async (saved, s) => {
      localStorage.setItem("speedtest.history", saved);
      window.dispatchEvent(new StorageEvent("storage"));
      await new Promise((ok) => setTimeout(ok, 0));
      return [...document.querySelectorAll<HTMLElement>(`${s} div[role=status] :is(h3, p)`)].map((e) => e.innerText);
    }, history(all.reverse()), WIFI);
  };
  return { p, says };
}
const both = (download: number, upload = 50): Speeds => [[download, upload], [download, upload]];
const LOSES = "Your Wi-Fi loses speed on the way to “Attic”.";
const NO_PLAN = "Enter your plan's speeds under “All the numbers” to see whether your provider delivers them.";

test("blames Wi-Fi for a clear loss, the larger one first, and not for a small one", async () => {
  const { p, says } = await checked();
  const advice = "Try moving the router closer or into the open, or add a mesh unit or access point near that room.";
  assert.deepEqual(await says(both(100), both(81)), ["“Attic” is about as fast as beside the router.", "Distance from the router isn't what's slowing you down there.", NO_PLAN], "19%");
  assert.deepEqual(await says(both(100), both(79)), [LOSES, "Download is 21% lower there: 79.0 Mbps, against 100 by the router.", advice, NO_PLAN], "21%");
  assert.deepEqual(await says(both(100, 40), both(70, 10)),
    [LOSES, "Upload is 75% lower there: 10.0 Mbps, against 40.0 by the router.", "Download is 30% lower there: 70.0 Mbps, against 100 by the router.", advice, NO_PLAN], "both");
  await p.close();
});

test("blames Wi-Fi for a loss of exactly 20%", async () => {
  const { p, says } = await checked();
  const [headline] = await says(both(100), both(80));
  await p.close();
  assert.equal(headline, LOSES);
});

test("blames Wi-Fi only if every test in the room was slower than every one at the router", async () => {
  const { p, says } = await checked();
  const near: Speeds = [[200, 50], [100, 50]];
  assert.deepEqual(await says(near, [[20, 50], [100, 50]]),
    ["The tests varied too much to tell.", "Pause other downloads and streams, then test both spots again.", NO_PLAN], "one as fast as the slowest");
  assert.equal((await says(near, [[20, 50], [99.9, 50]]))[0], LOSES, "all slower");
  assert.equal((await says(near, both(100, 20)))[0], LOSES, "download unclear, but upload clear");
  await p.close();
});

test("suspects the provider only below 70% of the plan, and firmly only on a cable", async () => {
  const plan = { download: 100, upload: 50 };
  const wifi = await checked(false, plan);
  assert.equal((await wifi.says(both(90, 45), both(90, 45))).at(-1), "You got close to your plan's speed by the router, so your provider looks fine.", "exactly 90%");
  assert.equal((await wifi.says(both(70, 45), both(70, 45))).at(-1),
    "You got 70% of your plan's download speed by the router. Wi-Fi often takes that much; a test on a cable would show what your provider delivers.", "exactly 70%");
  assert.equal((await wifi.says(both(69, 35), both(69, 35))).at(-1),
    "Even by the router you got 69% of your plan's download speed. To see whether that's your provider, repeat the first step on a cable.", "69%, on Wi-Fi");
  await wifi.p.close();
  const cable = await checked(true, plan);
  assert.deepEqual(await cable.says(both(60, 20), both(60, 20)), ["“Attic” is about as fast as the cable.", "Wi-Fi isn't what's slowing you down there.",
    "Even on the cable you got 60% of your plan's download speed and 40% of your plan's upload speed. That points to your provider or the router itself, though this site's server can also be the limit."], "both, on a cable");
  await cable.p.close();
});

/** The running test of the check finishes a minute later, as no two finish at once. */
async function spotDone(p: Page, download: number) {
  await p.skew(MINUTE);
  await finish(p, { download });
}

test("walks through both spots in order, and names the tests", async () => {
  const p = await visit();
  await p.eval((s) => document.querySelectorAll<HTMLElement>(`${s} input[type=radio]`)[1]!.click(), WIFI);
  await p.settle();
  assert.ok(await has(p, WIFI, "Unplug the cable first, so this one uses Wi-Fi."));
  await p.fill(`${WIFI} label input[maxlength]`, "  Kids'   room ");
  assert.equal(await enabled(p, WIFI, "I'm in the room, test it"), false, "the room comes second");
  await p.click("I'm there, test it");
  assert.ok(await has(p, WIFI, "Testing, 1 of 2. Stay where you are."));
  await spotDone(p, 300);
  assert.ok(await has(p, WIFI, "Testing, 2 of 2. Stay where you are."), await p.text(WIFI));
  assert.equal(await enabled(p, WIFI, "I'm in the room, test it"), false, "one test isn't enough");
  await spotDone(p, 300);
  assert.equal(await started(p), 2, "two tests a spot");
  await p.click("I'm in the room, test it");
  await spotDone(p, 150);
  assert.ok(!(await has(p, WIFI, "loses speed")), "no verdict after one test in the room");
  await spotDone(p, 150);
  assert.ok(await has(p, WIFI, "Your Wi-Fi loses speed on the way to “Kids' room”."), await p.text(WIFI));
  const names = (await p.saved<string[]>("speedtest.history")).map((e) => decodeURIComponent(e.split("_")[7]!));
  assert.deepEqual(names, ["Kids' room", "Kids' room", "On a cable", "On a cable"]);
  await p.close();
});

test("a spot that wasn't finished starts over, and a deleted test stops counting", async () => {
  const p = await visit();
  await p.click("I'm there, test it");
  await spotDone(p, 300);
  await p.click("Stop", WIFI);
  assert.ok(await has(p, WIFI, "Test stopped."));
  assert.equal(await enabled(p, WIFI, "I'm in the room, test it"), false, "one finished test isn't enough");
  await p.click("I'm there, test it");
  assert.ok(await has(p, WIFI, "Testing, 1 of 2."), "both again");
  for (const spot of ["near", "far"]) {
    if (spot === "far") await p.click("I'm in the room, test it");
    await spotDone(p, 300);
    await spotDone(p, 300);
  }
  const fine = "“Other room” is about as fast as beside the router.";
  assert.ok(await has(p, WIFI, fine), await p.text(WIFI));
  await p.eval(() => document.querySelector<HTMLElement>("[aria-labelledby=history] button[aria-label^='Delete test']")!.click());
  await p.settle();
  assert.ok(!(await has(p, WIFI, fine)), "the verdict goes with the test");
  assert.equal(await enabled(p, WIFI, "I'm in the room, test it"), true, "the room is to be tested again");
  await p.click("Start a new check");
  assert.equal(await enabled(p, WIFI, "I'm there, test it"), true);
  assert.equal(await enabled(p, WIFI, "I'm in the room, test it"), false, "a new check starts at the router");
  await p.close();
});
});
