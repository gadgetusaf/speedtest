import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { askPermission, isSlow, notifySlow, suggestLimit } from "../../web/alerts.ts";
import { changes, optionText } from "../../web/compare.ts";
import { alone, cleanCrowded, loadCrowded, saveCrowded } from "../../web/crowded.ts";
import { cleanWatches, type Drop, loadWatches, type Watch } from "../../web/drops.ts";
import { type Found, loadFound } from "../../web/finder.ts";
import { dateTime } from "../../web/format.ts";
import { cleanPlan, NO_PLAN } from "../../web/plan.ts";
import { encode, type Entry, load } from "../../web/record.ts";
import { finderNews, historyNews, loadOpen, monitorNews, saveOpen, timesNews, type Tool, TOOLS } from "../../web/tools.ts";

const OPEN = "speedtest.open";
const CROWDED = "speedtest.crowded";
const ALL = Object.keys(TOOLS) as Tool[];
const DAY = 86_400_000;

/** Storage with real keys, which can also be full or blocked. */
function box(start: Record<string, string> = {}) {
  const kept = new Map(Object.entries(start));
  const refuse = (name: string) => { throw new DOMException("refused", name); };
  return {
    kept, full: false, blocked: false,
    getItem(k: string) { return this.blocked ? refuse("SecurityError") : (kept.get(k) ?? null); },
    setItem(k: string, v: string) { if (this.full) refuse("QuotaExceededError"); kept.set(k, v); },
  };
}
const opened = (o: Record<string, boolean>) => Object.keys(o).filter((k) => o[k]);
const openFrom = (saved: string) => opened(loadOpen(box({ [OPEN]: saved })));

const ping = (median = 10, jitter = 1): Latency => ({ median, min: 0, max: 100_000, jitter, spikes: 0, count: 20 });
const result = (download: number, upload = 40, p = ping()): Result => ({ ping: p, download, upload, downloadPing: null, uploadPing: null });
const entry = (at: number, download = 100, name?: string): Entry => ({ at, result: result(download), ...(name !== undefined && { name }) });
/** By the local clock, so the part of the day is the same in every time zone. */
const local = (day: number, hour: number, download: number) => entry(new Date(2026, 5, day, hour).getTime(), download);

/** Mulberry32: the same numbers in every run. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const globals = ["Notification", "navigator"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
afterEach(() => {
  for (const [k, d] of globals) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete (globalThis as Record<string, unknown>)[k];
  }
});
const stub = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

// ---- Which rows are open

test("open rows: a list cut off anywhere counts as nothing saved", () => {
  const whole = JSON.stringify(["wifi", "monitor", "move"]);
  for (let n = 0; n < whole.length; n++) assert.deepEqual(openFrom(whole.slice(0, n)), ["history"], `cut to ${whole.slice(0, n)}`);
  assert.deepEqual(openFrom(whole), ["wifi", "monitor", "move"]);
});

test("open rows: an object that looks like a list is not one", () => {
  assert.deepEqual(openFrom('{"0":"wifi","length":1}'), ["history"]);
  assert.deepEqual(openFrom('{"history":false,"wifi":true}'), ["history"]);
});

test("open rows: near misses and built-in names open nothing and add no rows", () => {
  for (const id of ["Wifi", " wifi", "wifi\u200b", "w\u0456fi", "constructor", "toString", "hasOwnProperty", ["wifi"], { id: "wifi" }, true, 0]) {
    const open = loadOpen(box({ [OPEN]: JSON.stringify([id]) }));
    assert.deepEqual(open, Object.fromEntries(ALL.map((t) => [t, false])), JSON.stringify(id));
  }
});

test("open rows: blocked storage shows the page as on a first visit", () => {
  const store = box({ [OPEN]: '["wifi"]' });
  store.blocked = true;
  assert.deepEqual(opened(loadOpen(store)), ["history"]);
});

test("open rows: saving over damaged data leaves clean data", () => {
  const store = box({ [OPEN]: '["wifi",' });
  saveOpen(store, "monitor", true);
  assert.equal(store.kept.get(OPEN), '["history","monitor"]');
});

test("open rows: saving drops unknown, repeated and wrongly typed ids", () => {
  const store = box({ [OPEN]: '["move","gone","wifi","wifi",null,7,"<script>","move"]' });
  saveOpen(store, "times", true);
  assert.equal(store.kept.get(OPEN), '["times","wifi","move"]');
});

test("open rows: a full storage keeps the last good choice", () => {
  const store = box({ [OPEN]: '["wifi"]' });
  store.full = true;
  assert.throws(() => saveOpen(store, "monitor", true), { name: "QuotaExceededError" });
  assert.deepEqual(opened(loadOpen(store)), ["wifi"]);
});

test("open rows: any order of clicks ends with what was chosen last", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const random = seeded(seed);
    const store = box();
    const want = new Set<string>(["history"]);
    for (let i = 0; i < 25; i++) {
      const tool = ALL[Math.floor(random() * ALL.length)]!;
      const open = random() < 0.5;
      saveOpen(store, tool, open);
      if (open) want.add(tool);
      else want.delete(tool);
      assert.deepEqual(opened(loadOpen(store)), ALL.filter((t) => want.has(t)), `seed ${seed}, click ${i}: ${tool} ${open}`);
    }
  }
});

test("rows and crowded marks are saved without touching the tests or each other", () => {
  const before = { "speedtest.history": "tests", "speedtest.plan": "plan", "speedtest.watches": "watches", "speedtest.finder": "finder" };
  const store = box(before);
  saveOpen(store, "wifi", true);
  saveCrowded(store, new Set([5]));
  assert.deepEqual(Object.fromEntries(store.kept), { ...before, [OPEN]: '["history","wifi"]', [CROWDED]: "[5]" });
});

// ---- What closed rows say

test("test news: counts only readable saved tests, and finds the latest in any order", () => {
  const [a, b, c] = [1, 3, 2].map((d) => entry(Date.UTC(2026, 2, d, 12)));
  const saved = [encode(a!), "2_future_format", encode(b!), null, encode(a!), encode(c!).slice(0, -8), 5, encode(c!)];
  const history = load(box({ "speedtest.history": JSON.stringify(saved) }));
  assert.equal(historyNews(history), `3 tests, the latest on ${dateTime(b!.at)}`);
});

const REPORT = ". With a report for your provider";
const NOT_YET = `Slow times of day and months, once there are enough tests${REPORT}`;

test("slow times: only zeros is not a slow time of day", () => {
  const zeros = [1, 2, 3].flatMap((d) => [local(d, 9, 0), local(d, 20, 0)]).map((e) => ({ ...e, result: result(0, 0) }));
  assert.equal(timesNews(zeros, new Set()), `No slow time of day stands out${REPORT}`);
});

test("slow times: a part of the day with no speed at all is 100% slower", () => {
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 0), local(d, 20, 100)]);
  assert.equal(timesNews(es, new Set()), `Mornings have 100% slower download than evenings${REPORT}`);
});

test("slow times: when every test was crowded there is nothing to say yet", () => {
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 500), local(d, 20, 100)]);
  assert.equal(timesNews(es, new Set(es.map((e) => e.at))), NOT_YET);
});

test("slow times: marks for tests that don't exist change nothing", () => {
  const es = [1, 2, 3].flatMap((d) => [local(d, 9, 200), local(d, 20, 100)]);
  const odd = new Set([NaN, -1, Infinity, es[0]!.at + 1, es[1]!.at + 0.5]);
  assert.equal(timesNews(es, odd), `Evenings have 50% slower download than mornings${REPORT}`);
});

const watch = (start: number, drops: Drop[]): Watch => ({ start, end: start + 9e6, pings: 400, usual: 12, paused: 0, drops });
const out = (start: number): Drop => ({ kind: "dropout", start, end: start + 5 });
const spike = (start: number): Drop => ({ kind: "spike", start, end: start + 5, worst: 300 });

test("monitor news: damaged drops in storage are neither dropouts nor spikes", () => {
  const drops = [out(10), { kind: "spike", start: 20, end: 25 }, { ...out(30), end: 1 }, { kind: "DROPOUT", start: 40, end: 45 }, null, "dropout", { ...out(50), start: "50" }, spike(60), spike(70)];
  const saved = JSON.stringify([null, { ...watch(1, []), pings: "9" }, { ...watch(2, []), drops }]);
  assert.equal(monitorNews(loadWatches(box({ "speedtest.watches": saved })), false), "Last time: 1 dropout and 2 lag spikes");
});

test("monitor news: is about the newest watch only", () => {
  assert.equal(monitorNews([watch(9e8, [spike(9e8)]), watch(1, [out(2), out(20), spike(40)])], false), "Last time: no dropouts and 1 lag spike");
});

test("monitor news: storage without one usable watch reads as never used", () => {
  for (const from of [{}, "x", [null], [{ start: 5, end: 1, pings: 0, usual: 0, paused: 0, drops: [] }], [{ ...watch(1, []), drops: {} }]])
    assert.equal(monitorNews(cleanWatches(from), false), "Catches short dropouts that a speed test misses", JSON.stringify(from));
});

test("monitor news: a terrible connection gives readable thousands", () => {
  const drops = Array.from({ length: 3579 }, (_, i) => (i < 1234 ? out(i * 10) : spike(i * 10)));
  assert.equal(monitorNews([watch(1, drops)], true), "1,234 dropouts and 2,345 lag spikes so far");
});

const found = (made: number, outages: Found["outages"]): Found => ({ id: "a", made, outages, hours: [] });

test("finder news: 30 days end at the file's time, to the millisecond", () => {
  const made = Date.UTC(2020, 5, 30); // long ago, so today's date must not matter
  const edge = made - 30 * DAY;
  const o = (end: number) => ({ start: edge - DAY, end, fault: "line" as const });
  assert.equal(finderNews(found(made, [o(edge)])), `No outages in 30 days, up to ${dateTime(made)}`);
  assert.equal(finderNews(found(made, [o(edge + 1)])), `1 outage in 30 days, up to ${dateTime(made)}`);
});

test("finder news: damaged outages in storage are not counted", () => {
  const made = Date.UTC(2026, 0, 31);
  const good = { start: made - DAY, end: made - DAY + 9, fault: "home" };
  const outages = [good, { ...good, start: made }, { ...good, start: 1, fault: "toString" }, { ...good, start: null }, null, [], { ...good, start: made - 2 * DAY }];
  const store = box({ "speedtest.finder": JSON.stringify({ id: "a", made, hours: [], outages }) });
  assert.equal(finderNews(loadFound(store)), `2 outages in 30 days, up to ${dateTime(made)}`);
});

test("finder news: a file with an unusable id or time reads as no file", () => {
  for (const bad of [{ id: "<b>" }, { id: "" }, { id: 5 }, { made: -1 }, { made: 8.64e15 + 2 }, { made: "2026" }, { outages: {} }]) {
    const saved = JSON.stringify({ ...found(5, []), ...bad });
    assert.equal(finderNews(loadFound(box({ "speedtest.finder": saved }))), "A free program that finds out where outages come from", saved);
  }
});

test("finder news: the last date a computer can hold is still a date", () => {
  const f = loadFound(box({ "speedtest.finder": JSON.stringify(found(8.64e15, [])) }));
  const text = finderNews(f);
  assert.match(text, /^No outages in 30 days, up to .*275760/);
});

// ---- Comparing two tests

const row = (name: string, a: Result, b: Result) => changes(a, b).find((c) => c.name === name)!;

test("compare: from nothing to something gives a speed, not a percentage", () => {
  assert.deepEqual(row("Download", result(0), result(50)), { name: "Download", before: "0.00 Mbps", after: "50.0 Mbps", change: "50.0 Mbps faster", better: true });
});

test("compare: a dead direction is 100% slower", () => {
  assert.deepEqual(row("Upload", result(1, 20), result(1, 0)), { name: "Upload", before: "20.0 Mbps", after: "0.00 Mbps", change: "100% slower", better: false });
});

test("compare: all zeros on both sides is about the same everywhere", () => {
  const zero = result(0, 0, ping(0, 0));
  assert.deepEqual(changes(zero, zero).map((c) => [c.name, c.before, c.change, c.better]), [
    ["Download", "0.00 Mbps", "About the same", null], ["Upload", "0.00 Mbps", "About the same", null],
    ["Ping", "0.0 ms", "About the same", null], ["Jitter", "0.0 ms", "About the same", null],
  ]);
});

test("compare: from a ping of zero, 3 ms is the first change worth a word", () => {
  const to = (v: number) => row("Ping", result(1, 1, ping(0)), result(1, 1, ping(v)));
  assert.deepEqual([to(2.99).change, to(2.99).better], ["About the same", null]);
  assert.deepEqual([to(3).change, to(3).better], ["3.0 ms higher", false]);
});

test("compare: the largest values a link can hold stay readable", () => {
  const [low, high] = [result(500_000, 1, ping(100_000, 0)), result(1_000_000, 1, ping(0, 100_000))];
  assert.deepEqual(changes(low, high).map((c) => [c.before, c.after, c.change, c.better]), [
    ["500,000 Mbps", "1,000,000 Mbps", "100% faster", true], ["1.0 Mbps", "1.0 Mbps", "About the same", null],
    ["100,000 ms", "0.0 ms", "100,000 ms lower", true], ["0.0 ms", "100,000 ms", "100,000 ms higher", false],
  ]);
});

test("compare: words, arrow and size always agree with the numbers", () => {
  const random = seeded(7);
  const any = (max: number) => (random() < 0.1 ? 0 : +(max ** random() - 1).toFixed(2));
  for (let i = 0; i < 3000; i++) {
    const [a, b] = [0, 1].map(() => [any(1e6), any(1e6), any(1e5), any(1e5)] as const);
    const rows = changes(result(a![0], a![1], ping(a![2], a![3])), result(b![0], b![1], ping(b![2], b![3])));
    rows.forEach((c, k) => {
      const by = b![k]! - a![k]!;
      const input = `${c.name} ${a![k]} to ${b![k]}: ${c.change}`;
      const time = k > 1;
      if (c.better === null) {
        assert.equal(c.change, "About the same", input);
        assert.ok(Math.abs(by) <= Math.max(a![k]! * 0.1, time ? 3 : 0), input);
        return;
      }
      assert.equal(c.better, time ? by < 0 : by > 0, input);
      assert.match(c.change, time ? /^[\d,]+(\.\d)? ms (lower|higher)$/ : a![k] === 0 ? /^[\d,]+(\.\d+)? Mbps faster$/ : /^\d+% (faster|slower)$/, input);
      assert.equal(/(lower|higher|faster|slower)$/.exec(c.change)![0], time ? (by < 0 ? "lower" : "higher") : by > 0 ? "faster" : "slower", input);
      const size = parseFloat(c.change.replaceAll(",", ""));
      const want = !time && a![k] ? (Math.abs(by) / a![k]!) * 100 : Math.abs(by);
      assert.ok(Math.abs(size - want) <= 0.5 + 1e-6, `${input}, expected about ${want}`);
    });
  }
});

test("picker: a name with markup or placeholders is shown letter for letter", () => {
  for (const name of ['<img src=x onerror="alert(1)">', "</option><script>", "$& $1 ${x}", "a, b: 9 / 9 Mbps", "0", "👩‍👩‍👧".repeat(6)])
    assert.equal(optionText(entry(5e11, 94.25, name)), `${dateTime(5e11)}, ${name}: 94.3 / 40.0 Mbps`);
  assert.equal(optionText(entry(5e11, 94.25, "مطبخ e\u0301")), `${dateTime(5e11)}, \u2068مطبخ e\u0301\u2069: 94.3 / 40.0 Mbps`, "kept apart from the numbers");
});

test("picker: a name of only spaces, or one that can't be decoded, leaves no stray comma", () => {
  const saved = [encode(entry(5e11, 94)) + "_%20%09", encode(entry(4e11, 94)) + "_%E0%A4%A"];
  const history = load(box({ "speedtest.history": JSON.stringify(saved) }));
  assert.deepEqual(history.map(optionText), [5e11, 4e11].map((at) => `${dateTime(at)}: 94.0 / 40.0 Mbps`));
});

// ---- Marks of crowded tests

const marks = (saved: string, history: Entry[]) => [...loadCrowded(box({ [CROWDED]: saved }), history)];

test("crowded: a mark at time zero is kept", () => {
  assert.deepEqual(marks("[0]", [entry(0), entry(5)]), [0]);
});

test("crowded: times of the wrong type don't mark the test they resemble", () => {
  for (const bad of ['["5"]', "[[5]]", '[{"at":5}]', "[5.5]", "[-5]", "[true]", '{"0":5,"length":1}', '"5"'])
    assert.deepEqual(marks(bad, [entry(5), entry(1)]), [], bad);
});

test("crowded: numbers too large to be exact are not times", () => {
  assert.deepEqual(cleanCrowded(JSON.parse("[1e400, 9007199254740993, 9007199254740991, 1e21, 7]")), [9007199254740991, 7]);
});

test("crowded: a list cut off anywhere marks nothing", () => {
  const whole = "[1234,123,12]";
  const history = [1234, 123, 12, 1].map((at) => entry(at));
  for (let n = 0; n < whole.length; n++) assert.deepEqual(marks(whole.slice(0, n), history), [], `cut to ${whole.slice(0, n)}`);
  assert.deepEqual(marks(whole, history), [1234, 123, 12]);
});

test("crowded: blocked storage marks nothing", () => {
  const store = box({ [CROWDED]: "[5]" });
  store.blocked = true;
  assert.deepEqual([...loadCrowded(store, [entry(5)])], []);
});

test("crowded: an oversized list with one real mark still finds it", () => {
  const saved = JSON.stringify([...Array.from({ length: 200_000 }, (_, i) => i + 10), 5, 5]);
  assert.deepEqual(marks(saved, [entry(5), entry(3)]), [5]);
});

test("crowded: leaving tests out keeps the rest complete, in order and untouched", () => {
  const random = seeded(11);
  for (let i = 0; i < 300; i++) {
    const history = Array.from({ length: Math.floor(random() * 30) }, () => entry(Math.floor(random() * 40)));
    const copy = [...history];
    const crowded = new Set(Array.from({ length: Math.floor(random() * 30) }, () => Math.floor(random() * 40)));
    const rest = alone(history, crowded);
    const input = `round ${i}: ${history.map((e) => e.at)} without ${[...crowded]}`;
    assert.deepEqual(rest.map((e) => e.at), copy.map((e) => e.at).filter((at) => ![...crowded].includes(at)), input);
    assert.deepEqual(history, copy, input);
  }
});

// ---- Alerts

test("alerts: a limit that makes no sense never calls a test slow", () => {
  for (const limit of [NaN, -1, -Infinity, 0, -0]) assert.equal(isSlow(result(0), limit), false, `limit ${limit}`);
  assert.equal(isSlow(result(0), 0.1), true, "no speed at all, with a real limit");
});

test("alerts: a damaged plan falls back to the usual speed", () => {
  for (const bad of [null, "500", { download: "500" }, { download: -500 }, { download: 1e7 }, { download: null, upload: 50 }, [500]])
    assert.equal(suggestLimit([result(100)], cleanPlan(bad)), 70, JSON.stringify(bad));
});

test("alerts: only the ten newest tests say what is usual, and they stay in order", () => {
  const recent = [30, 10, 20, 50, 40, 60, 100, 70, 90, 80, ...Array<number>(4990).fill(900)].map((d) => result(d));
  const copy = [...recent];
  assert.equal(suggestLimit(recent, NO_PLAN), 39); // 70% of 55 is 38.5
  assert.deepEqual(recent, copy);
});

test("alerts: the limit on very slow links is above zero and not above the usual speed", () => {
  for (const usual of [0.05, 0.07, 0.08, 0.09]) {
    const limit = suggestLimit([result(usual)], NO_PLAN);
    assert.ok(limit > 0 && limit <= usual, `usual ${usual} Mbps gives a limit of ${limit}`);
  }
});

test("permission: anything but a clear yes is a no", async () => {
  for (const [answer, want] of [["granted", "granted"], ["denied", "denied"], ["default", "denied"], [undefined, "denied"], ["GRANTED", "denied"]] as const) {
    stub("Notification", { permission: "default", requestPermission: async () => answer });
    assert.equal(await askPermission(), want, `answer ${answer}`);
  }
});

/** Records what is shown, and by which way. */
function notifier(permission: string, worker?: "none" | "ready") {
  const shown: unknown[][] = [];
  stub("Notification", class {
    static permission = permission;
    constructor(title: string, options: NotificationOptions) { shown.push(["page", title, options.body]); }
  });
  const registration = { showNotification: async (title: string, options: NotificationOptions) => void shown.push(["worker", title, options.body]) };
  stub("navigator", worker ? { serviceWorker: { getRegistration: async () => (worker === "ready" ? registration : undefined) } } : {});
  return shown;
}

test("notification: none after permission was taken back", async () => {
  for (const p of ["denied", "default"]) {
    const shown = notifier(p, "ready");
    await notifySlow(result(1), 50);
    assert.deepEqual(shown, [], p);
  }
});

test("notification: the page shows it where service workers are missing or not registered", async () => {
  for (const worker of [undefined, "none"] as const) {
    const shown = notifier("granted", worker);
    await notifySlow(result(0), 0.5);
    assert.deepEqual(shown, [["page", "Slow: 0.00 Mbps", "Download is below your limit of 0.50 Mbps."]], `worker: ${worker}`);
  }
});

test("notification: a service worker shows it once, with huge numbers readable", async () => {
  const shown = notifier("granted", "ready");
  await notifySlow(result(999_999), 1_000_000);
  assert.deepEqual(shown, [["worker", "Slow: 999,999 Mbps", "Download is below your limit of 1,000,000 Mbps."]]);
});
