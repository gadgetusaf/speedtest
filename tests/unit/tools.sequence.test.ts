// Order, time and failure: things that happen twice, late, at once or halfway.
import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { askPermission, isSlow, notifySlow, suggestLimit } from "../../web/alerts.ts";
import { changes, optionText } from "../../web/compare.ts";
import { alone, loadCrowded, saveCrowded } from "../../web/crowded.ts";
import { DropLog, type Watch } from "../../web/drops.ts";
import { type Found, merge, type Outage } from "../../web/finder.ts";
import { dateTime } from "../../web/format.ts";
import { NO_PLAN } from "../../web/plan.ts";
import type { Entry } from "../../web/record.ts";
import { finderNews, historyNews, loadOpen, monitorNews, saveOpen, timesNews, type Tool } from "../../web/tools.ts";

const DAY = 86_400_000;
const T = 1_800_000_000_000;

const result = (download: number, upload = 40, median = 10, jitter = 1) =>
  ({ download, upload, ping: { median, min: median, max: median, jitter, spikes: 0, count: 20 }, downloadPing: null, uploadPing: null });
const entry = (at: number | string, download = 100, name = ""): Entry => ({ at: new Date(at).getTime(), result: result(download), ...(name && { name }) });

/** Browser storage that can be told to fail. */
function storage(saved: Record<string, string> = {}) {
  const kept = new Map(Object.entries(saved));
  const s = {
    kept, writes: 0, full: false, blocked: false,
    getItem(key: string) {
      if (s.blocked) throw new Error("SecurityError");
      return kept.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (s.full) throw new Error("QuotaExceededError");
      s.writes++;
      kept.set(key, value);
    },
  };
  return s;
}
const OPEN = "speedtest.open";
const MARKS = "speedtest.crowded";
const opened = (store: Parameters<typeof loadOpen>[0]) => Object.entries(loadOpen(store)).filter(([, on]) => on).map(([id]) => id);

/** Replaces a global until the test ends. */
function stub(t: TestContext, name: string, value: unknown) {
  const was = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (was) Object.defineProperty(globalThis, name, was);
    else Reflect.deleteProperty(globalThis, name);
  });
}
function zone(t: TestContext, tz: string) {
  const was = process.env.TZ;
  process.env.TZ = tz;
  t.after(() => {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  });
}
/** Lets everything that is ready to run do so. */
const settled = () => new Promise<void>((done) => setImmediate(done));

type Shown = { by: "page" | "worker"; title: string; options: unknown };
/** A browser with notifications. `prompt` answers the permission question. */
function browser(t: TestContext, permission: string, prompt: () => Promise<string> = async () => "granted") {
  const b = {
    shown: [] as Shown[], asked: 0, lookups: 0,
    show: async () => {},
    find: async (): Promise<unknown> => b.worker,
    worker: { showNotification: (title: string, options: unknown) => (b.shown.push({ by: "worker", title, options }), b.show()) } as object | undefined,
    Notification: class {
      static permission = permission;
      static requestPermission() {
        b.asked++;
        return prompt();
      }
      constructor(title: string, options: unknown) {
        b.shown.push({ by: "page", title, options });
      }
    },
  };
  stub(t, "Notification", b.Notification);
  stub(t, "navigator", { serviceWorker: { getRegistration: () => (b.lookups++, b.find()) } });
  return b;
}
const alert = (by: Shown["by"], got: string, limit: string): Shown =>
  ({ by, title: `Slow: ${got} Mbps`, options: { body: `Download is below your limit of ${limit} Mbps.`, tag: "slow", renotify: true, icon: "/icon-192.png" } });

// Asking for permission

test("asking: a browser without notifications says so at once", async (t) => {
  stub(t, "Notification", undefined);
  assert.equal(await askPermission(), "unsupported");
});
test("asking: the question comes within the click, and its answer is waited for", async (t) => {
  let answer!: (p: string) => void;
  const b = browser(t, "default", () => new Promise((done) => (answer = done)));
  let got = "";
  const asking = askPermission().then((p) => (got = p));
  assert.equal(b.asked, 1, "asked before the click handler returned");
  await settled();
  assert.equal(got, "", "no answer before the person gave one");
  answer("granted");
  await asking;
  assert.equal(got, "granted");
});
test("asking: closing the question without an answer is not a yes", async (t) => {
  browser(t, "default", async () => "default");
  assert.equal(await askPermission(), "denied");
});
for (const known of ["granted", "denied"]) {
  test(`asking: someone who already chose ${known} isn't asked again`, async (t) => {
    const b = browser(t, known, async () => (known === "granted" ? "denied" : "granted"));
    assert.deepEqual([await askPermission(), await askPermission(), b.asked], [known, known, 0]);
  });
}
test("asking: a block lifted in the browser's settings counts the next time", async (t) => {
  const b = browser(t, "denied");
  assert.equal(await askPermission(), "denied");
  b.Notification.permission = "granted";
  assert.equal(await askPermission(), "granted");
});

// Sending alerts

test("alert: goes through the service worker, and only once", async (t) => {
  const b = browser(t, "granted");
  await notifySlow(result(9.44), 1250);
  assert.deepEqual(b.shown, [alert("worker", "9.4", "1,250")]);
});
test("alert: comes from the page while no service worker is registered, then from the worker", async (t) => {
  const b = browser(t, "granted");
  const worker = b.worker;
  b.worker = undefined;
  await notifySlow(result(20), 50);
  b.worker = worker;
  await notifySlow(result(30), 50);
  assert.deepEqual(b.shown, [alert("page", "20.0", "50.0"), alert("worker", "30.0", "50.0")]);
});
test("alert: comes from the page if the browser has no service workers", async (t) => {
  const b = browser(t, "granted");
  stub(t, "navigator", {});
  await notifySlow(result(0.5), 3.5);
  assert.deepEqual(b.shown, [alert("page", "0.50", "3.5")]);
});
for (const permission of ["default", "denied"]) {
  test(`alert: with permission ${permission}, nothing is shown and nobody is asked`, async (t) => {
    const b = browser(t, permission);
    await notifySlow(result(1), 50);
    assert.deepEqual([b.shown, b.asked], [[], 0]);
  });
}
test("alert: a browser without notifications is left alone", async (t) => {
  const b = browser(t, "granted");
  stub(t, "Notification", undefined);
  await notifySlow(result(1), 50);
  assert.deepEqual([b.shown, b.lookups], [[], 0]);
});
test("alert: permission taken back between two slow tests silences the second", async (t) => {
  const b = browser(t, "granted");
  await notifySlow(result(20), 50);
  b.Notification.permission = "denied";
  await notifySlow(result(10), 50);
  assert.deepEqual(b.shown, [alert("worker", "20.0", "50.0")]);
});
test("alert: isn't done until the worker has shown it", async (t) => {
  const b = browser(t, "granted");
  let finish!: () => void;
  b.show = () => new Promise<void>((done) => (finish = done));
  let done = false;
  const sending = notifySlow(result(20), 50).then(() => (done = true));
  await settled();
  assert.deepEqual([b.shown.length, done], [1, false]);
  finish();
  await sending;
  assert.equal(done, true);
});
test("alert: a worker that fails to show it is reported to the caller, and the next alert works", async (t) => {
  const b = browser(t, "granted");
  b.show = () => Promise.reject(new Error("no active worker"));
  await assert.rejects(notifySlow(result(20), 50), { message: "no active worker" });
  b.show = async () => {};
  b.shown.length = 0;
  await notifySlow(result(30), 50);
  assert.deepEqual(b.shown, [alert("worker", "30.0", "50.0")]);
});
test("alert: two at once keep their own numbers when the first lookup is the slower one", async (t) => {
  const b = browser(t, "granted");
  const waiting: (() => void)[] = [];
  b.find = () => new Promise((done) => waiting.push(() => done(b.worker)));
  const both = [notifySlow(result(20), 50), notifySlow(result(30), 60)];
  waiting[1]!();
  await both[1];
  waiting[0]!();
  await both[0];
  assert.deepEqual(b.shown, [alert("worker", "30.0", "60.0"), alert("worker", "20.0", "50.0")]);
});

// The limit

test("limit: follows the ten newest tests, however fast older ones were", () => {
  const recent = [...Array.from({ length: 10 }, () => result(100)), ...Array.from({ length: 30 }, () => result(900))];
  assert.equal(suggestLimit(recent, NO_PLAN), 70);
});
test("limit: entering a plan replaces the usual speed, and clearing it brings that back", () => {
  const recent = [result(200)];
  const limits = [NO_PLAN, { download: 500, upload: 50 }, { download: 0, upload: 50 }].map((p) => suggestLimit(recent, p));
  assert.deepEqual(limits, [140, 350, 140]);
});
test("limit: after nothing but dead tests there is none, so no test counts as slow", () => {
  const limit = suggestLimit([result(0), result(0)], NO_PLAN);
  assert.deepEqual([limit, isSlow(result(0), limit)], [0, false]);
});

// Which rows are open

test("rows: opening one twice, or closing one twice, is the same as once", () => {
  const store = storage();
  saveOpen(store, "wifi", true);
  saveOpen(store, "wifi", true);
  assert.equal(store.kept.get(OPEN), '["history","wifi"]');
  saveOpen(store, "wifi", false);
  saveOpen(store, "wifi", false);
  assert.equal(store.kept.get(OPEN), '["history"]');
});
test("rows: a change in one tab keeps what another tab changed in the meantime", () => {
  const store = storage();
  loadOpen(store); // this tab starts
  saveOpen(store, "move", true); // the other tab
  saveOpen(store, "history", false); // the other tab
  saveOpen(store, "times", true); // this tab
  assert.deepEqual(opened(store), ["times", "move"]);
});
test("rows: storage that can't be read shows the tests, as on a first visit", () => {
  const store = storage({ [OPEN]: '["wifi"]' });
  store.blocked = true;
  assert.deepEqual(opened(store), ["history"]);
  store.blocked = false;
  assert.deepEqual(opened(store), ["wifi"], "and what was saved is still there");
});
test("rows: full storage tells the caller and loses nothing, and the next click is saved", () => {
  const store = storage({ [OPEN]: '["wifi"]' });
  store.full = true;
  assert.throws(() => saveOpen(store, "move", true), { message: "QuotaExceededError" });
  assert.deepEqual(opened(store), ["wifi"]);
  store.full = false;
  saveOpen(store, "finder", true);
  assert.deepEqual(opened(store), ["wifi", "finder"]);
});
test("rows: a click repairs damaged storage", () => {
  const store = storage({ [OPEN]: '["wifi",' });
  saveOpen(store, "monitor", true);
  assert.equal(store.kept.get(OPEN), '["history","monitor"]');
});
test("rows: what one load returned can be changed without touching the next", () => {
  for (const store of [null, storage()]) {
    const first = loadOpen(store);
    first.history = false;
    first.move = true;
    assert.deepEqual(opened(store), ["history"], store ? "empty storage" : "no storage");
  }
});
test("rows and crowded marks are saved side by side", () => {
  const store = storage();
  saveOpen(store, "repeat" satisfies Tool, true);
  saveCrowded(store, new Set([T]));
  saveOpen(store, "history", false);
  assert.deepEqual(Object.fromEntries(store.kept), { [OPEN]: '["repeat"]', [MARKS]: `[${T}]` });
});

// News of closed rows

test("news: deleting tests one by one always names the latest that is left", () => {
  const all = [entry(T), entry(T - 9 * DAY), entry(T - 40 * DAY)];
  assert.deepEqual([0, 1, 2, 3].map((gone) => historyNews(all.slice(gone))), [
    `3 tests, the latest on ${dateTime(T)}`,
    `2 tests, the latest on ${dateTime(T - 9 * DAY)}`,
    `1 test, the latest on ${dateTime(T - 40 * DAY)}`,
    "The tests you run are listed here",
  ]);
});
test("news: mornings start by the clock on the wall, before and after it changes", (t) => {
  zone(t, "America/New_York");
  // 10:30 UTC is 5:30 at night until 8 March 2026, and 6:30 in the morning after it.
  const es = [11, 10, 9].map((d) => entry(Date.UTC(2026, 2, d, 10, 30), 50)).concat([7, 6, 5].map((d) => entry(Date.UTC(2026, 2, d, 10, 30), 100)));
  assert.equal(timesNews(es, new Set()), "Mornings have 50% slower download than nights. With a report for your provider");
});
test("news: one evening is one day, even if it is already tomorrow in UTC", (t) => {
  zone(t, "America/New_York");
  const mornings = [1, 2, 3].map((d) => entry(Date.UTC(2026, 6, d, 13), 100));
  const evening = [Date.UTC(2026, 6, 3, 22, 30), Date.UTC(2026, 6, 3, 23, 30), Date.UTC(2026, 6, 4, 1)].map((at) => entry(at, 50));
  const later = entry(Date.UTC(2026, 6, 4, 23), 50);
  assert.equal(timesNews([...evening, ...mornings], new Set()), "Slow times of day and months, once there are enough tests. With a report for your provider");
  assert.equal(timesNews([later, ...evening, ...mornings], new Set()), "Evenings have 50% slower download than mornings. With a report for your provider");
});
test("news: marking a test as crowded later takes the verdict back, and unmarking restores it", (t) => {
  zone(t, "UTC");
  const es = [1, 2, 3].flatMap((d) => [entry(Date.UTC(2026, 6, d, 20), 50), entry(Date.UTC(2026, 6, d, 9), 100)]);
  const slow = "Evenings have 50% slower download than mornings. With a report for your provider";
  const few = "Slow times of day and months, once there are enough tests. With a report for your provider";
  assert.deepEqual([[], [es[0]!.at], []].map((marks) => timesNews(es, new Set(marks))), [slow, few, slow]);
});
test("news: the monitor's row follows it from idle, through a session, to the next one", () => {
  const drop = (start: number) => ({ kind: "dropout" as const, start, end: start + 5000 });
  const session = (start: number, drops: Watch["drops"]): Watch => ({ start, end: start + DAY, pings: 9, usual: 10, paused: 0, drops });
  const old = session(T, [drop(T), drop(T + 60_000)]);
  const fresh = session(T + 2 * DAY, [{ kind: "spike", start: T, end: T + 1, worst: 300 }]);
  assert.deepEqual([monitorNews([], false), monitorNews([], true), monitorNews([old], true), monitorNews([old], false), monitorNews([fresh, old], true)], [
    "Catches short dropouts that a speed test misses",
    "Just started",
    "2 dropouts and no lag spikes so far",
    "Last time: 2 dropouts and no lag spikes",
    "No dropouts and 1 lag spike so far",
  ]);
});
test("news: a night asleep during a ping is no dropout", () => {
  const log = new DropLog(T);
  log.ping(T);
  log.reply(T + 15, 15);
  log.ping(T + 2000);
  assert.equal(log.tick(T + 8 * 3_600_000, true), true);
  log.ping(T + 8 * 3_600_000 + 10);
  log.reply(T + 8 * 3_600_000 + 5000, 4990); // Wi-Fi came back
  assert.equal(monitorNews([log.watch], true), "No dropouts and no lag spikes so far");
});
test("news: a dropout cut off by stopping the monitor is counted once, also if it stops twice", () => {
  const log = new DropLog(T);
  log.ping(T);
  log.reply(T + 15, 15);
  log.ping(T + 2000);
  for (let ms = 2250; ms <= 6000; ms += 250) log.tick(T + ms, true);
  log.stop(T + 6000);
  log.stop(T + 6000);
  assert.equal(monitorNews([log.watch], false), "Last time: 1 dropout and no lag spikes");
});

const outage = (start: number, end = start + 5000): Outage => ({ start, end, fault: "line" });
const found = (made: number, outages: Outage[]): Found => ({ id: "a", made, outages, hours: [] });

test("news: the finder's 30 days end when its file was made, not today", (t) => {
  mock.timers.enable({ apis: ["Date"], now: T + 200 * DAY });
  t.after(() => mock.timers.reset());
  assert.equal(finderNews(found(T, [outage(T - 3 * DAY), outage(T - 2 * DAY)])), `2 outages in 30 days, up to ${dateTime(T)}`);
});
test("news: an outage under way when the 30 days began counts, one that had just ended doesn't", () => {
  const from = T - 30 * DAY;
  assert.equal(finderNews(found(T, [outage(from - 9000, from), outage(from - 1000, from + 1)])), `1 outage in 30 days, up to ${dateTime(T)}`);
});
test("news: finder files opened twice or in the wrong order count each outage once", () => {
  const first = found(T - DAY, [outage(T - 5 * DAY), outage(T - 2 * DAY)]);
  const second = found(T, [outage(T - 2 * DAY), outage(T - DAY / 2)]);
  const want = `3 outages in 30 days, up to ${dateTime(T)}`;
  assert.equal(finderNews(merge(merge(first, second), second)), want, "in order, the last one twice");
  assert.equal(finderNews(merge(second, first)), want, "newest first");
});

// Tests marked as crowded

test("crowded: reading while the history is empty finds none, and erases nothing", () => {
  const store = storage({ [MARKS]: `[${T}]` });
  assert.deepEqual([...loadCrowded(store, [])], []);
  assert.equal(store.writes, 0);
  assert.deepEqual([...loadCrowded(store, [entry(T)])], [T], "back with its test");
});
test("crowded: saving again replaces the marks, so one can be taken off", () => {
  const store = storage();
  const es = [entry(T + 2), entry(T + 1), entry(T)];
  saveCrowded(store, new Set([T, T + 1]));
  saveCrowded(store, new Set([T + 2]));
  assert.deepEqual([...loadCrowded(store, es)], [T + 2]);
});
test("crowded: full storage tells the caller and keeps the old marks", () => {
  const store = storage({ [MARKS]: `[${T}]` });
  store.full = true;
  assert.throws(() => saveCrowded(store, new Set([T, T + 1])), { message: "QuotaExceededError" });
  assert.deepEqual([...loadCrowded(store, [entry(T + 1), entry(T)])], [T]);
});
test("crowded: storage that can't be read marks nothing", () => {
  const store = storage({ [MARKS]: `[${T}]` });
  store.blocked = true;
  assert.deepEqual([...loadCrowded(store, [entry(T)])], []);
});
test("crowded: leaving tests out keeps the others in order, and the list itself whole", () => {
  const es = [entry(T + 3), entry(T + 2), entry(T + 1), entry(T)];
  assert.deepEqual(alone(es, new Set([T + 2, T])).map((e) => e.at - T), [3, 1]);
  assert.deepEqual(es.map((e) => e.at - T), [3, 2, 1, 0]);
});

// Comparing two tests

test("compare: ping under load is listed only if both tests have it", () => {
  const busy = (down: number | null, up: number | null) => {
    const at = (median: number | null) => (median === null ? null : { median, min: median, max: median, jitter: 1, spikes: 0, count: 20 });
    return { ...result(100, 40, 20, 2), downloadPing: at(down), uploadPing: at(up) };
  };
  const extra = (a: ReturnType<typeof busy>, b: ReturnType<typeof busy>) => changes(a, b).slice(4).map((c) => [c.name, c.before, c.after, c.change, c.better]);
  assert.deepEqual(extra(busy(300, 30), busy(25, 31)), [
    ["Ping while downloading", "300 ms", "25 ms", "275 ms lower", true], ["Ping while uploading", "30 ms", "31 ms", "About the same", null],
  ]);
  assert.deepEqual(extra(busy(300, null), busy(25, 31)).map((r) => r[0]), ["Ping while downloading"]);
  assert.deepEqual(extra(busy(300, 30), busy(null, null)), []);
});

test("compare: swapping the two tests turns every verdict around", () => {
  const [a, b] = [result(100, 40, 20, 2), result(200, 10, 50, 12)];
  const said = (from: typeof a, to: typeof a) => changes(from, to).map((c) => [c.name, c.before, c.after, c.change, c.better]);
  assert.deepEqual(said(a, b), [
    ["Download", "100 Mbps", "200 Mbps", "100% faster", true], ["Upload", "40.0 Mbps", "10.0 Mbps", "75% slower", false],
    ["Ping", "20 ms", "50 ms", "30 ms higher", false], ["Jitter", "2.0 ms", "12 ms", "10 ms higher", false],
  ]);
  assert.deepEqual(said(b, a), [
    ["Download", "200 Mbps", "100 Mbps", "50% slower", false], ["Upload", "10.0 Mbps", "40.0 Mbps", "300% faster", true],
    ["Ping", "50 ms", "20 ms", "30 ms lower", true], ["Jitter", "12 ms", "2.0 ms", "10 ms lower", true],
  ]);
});
test("compare: a renamed test reads by its new name, and by none once it is removed", () => {
  const e = entry(T, 94.2, "Attic");
  const texts = [e, { ...e, name: "Kitchen" }, { at: e.at, result: e.result }].map(optionText);
  assert.deepEqual(texts, [", Attic", ", Kitchen", ""].map((name) => `${dateTime(T)}${name}: 94.2 / 40.0 Mbps`));
});
