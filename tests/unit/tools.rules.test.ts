import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { askPermission, notifySlow, suggestLimit } from "../../web/alerts.ts";
import { changes, optionText } from "../../web/compare.ts";
import { alone, cleanCrowded, loadCrowded, saveCrowded } from "../../web/crowded.ts";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Found, Outage } from "../../web/finder.ts";
import { dateTime } from "../../web/format.ts";
import { NO_PLAN } from "../../web/plan.ts";
import type { Entry } from "../../web/record.ts";
import { finderNews, historyNews, loadOpen, monitorNews, saveOpen, timesNews, TOOLS, type Tool } from "../../web/tools.ts";

const result = (download: number, upload = 40, median = 10, jitter = 1): Result => ({
  download, upload, ping: { median, min: 0, max: 5000, jitter, spikes: 0, count: 20 }, downloadPing: null, uploadPing: null,
});
/** At a local hour, so the part of the day is the same in every time zone. */
const entry = (day: number, hour: number, download = 100, upload = 40): Entry => ({ at: new Date(2026, 5, day, hour).getTime(), result: result(download, upload) });

/** Storage that keeps its keys apart, as the browser's does. */
function box(from: Record<string, string> = {}) {
  const all = new Map(Object.entries(from));
  return { all, getItem: (k: string) => all.get(k) ?? null, setItem: (k: string, v: string) => void all.set(k, v) };
}
const refusing = { getItem: (): string => { throw new Error("SecurityError"); }, setItem: () => {} };
const opened = (o: Record<string, boolean>) => Object.keys(o).filter((k) => o[k]);

// ---- compare.ts: "Changes under 10% read 'about the same'"

test("comparing lists download, upload, ping and jitter, each with its own numbers and units", () => {
  assert.deepEqual(changes(result(100, 20, 40, 12), result(150, 10, 20, 24)), [
    { name: "Download", before: "100 Mbps", after: "150 Mbps", change: "50% faster", better: true },
    { name: "Upload", before: "20.0 Mbps", after: "10.0 Mbps", change: "50% slower", better: false },
    { name: "Ping", before: "40 ms", after: "20 ms", change: "20 ms lower", better: true },
    { name: "Jitter", before: "12 ms", after: "24 ms", change: "12 ms higher", better: false },
  ]);
});

const speeds: [why: string, from: number, to: number, change: string, better: boolean | null][] = [
  ["just under 10% more", 100, 109.9, "About the same", null],
  ["exactly 10% more", 100, 110, "10% faster", true],
  ["exactly 10% less", 100, 90, "10% slower", false],
  ["a percentage that rounds up", 100, 112.6, "13% faster", true],
  ["a start from nothing, under 1 Mbps", 0, 0.5, "0.50 Mbps faster", true],
];
for (const [why, from, to, change, better] of speeds) {
  test(`a speed from ${from} to ${to} Mbps, ${why}, reads "${change}"`, () => {
    const [download, upload] = changes(result(from, from), result(to, to));
    assert.deepEqual([download!.change, download!.better], [change, better], "download");
    assert.deepEqual([upload!.change, upload!.better], [change, better], "upload");
  });
}

test("exactly 10% is a change on slow connections too", () => {
  assert.deepEqual(changes(result(1), result(0.9))[0], { name: "Download", before: "1.0 Mbps", after: "0.90 Mbps", change: "10% slower", better: false });
});

const pings: [why: string, from: number, to: number, change: string, better: boolean | null][] = [
  ["29% but under 3 ms", 10, 12.9, "About the same", null],
  ["3 ms more", 10, 13, "3.0 ms higher", false],
  ["3 ms less", 13, 10, "3.0 ms lower", true],
  ["over 3 ms but under 10% more", 100, 109, "About the same", null],
  ["exactly 10% more", 100, 110, "10 ms higher", false],
  ["exactly 10% less", 100, 90, "10 ms lower", true],
];
for (const [why, from, to, change, better] of pings) {
  test(`a ping from ${from} to ${to} ms, ${why}, reads "${change}"`, () => {
    const [, , ping, jitter] = changes(result(100, 40, from, from), result(100, 40, to, to));
    assert.deepEqual([ping!.change, ping!.better], [change, better], "ping");
    assert.deepEqual([jitter!.change, jitter!.better], [change, better], "jitter");
  });
}

test("a test to pick shows its time, its name if it has one, and both speeds", () => {
  const e = entry(3, 9, 1234, 5.25);
  assert.equal(optionText(e), `${dateTime(e.at)}: 1,234 / 5.3 Mbps`);
  assert.equal(optionText({ ...e, name: "Kitchen" }), `${dateTime(e.at)}, Kitchen: 1,234 / 5.3 Mbps`);
});

// ---- crowded.ts

test("leaving out crowded tests keeps the others in order", () => {
  const es = [entry(4, 9), entry(3, 9), entry(2, 9), entry(1, 9)];
  assert.deepEqual(alone(es, new Set([es[1]!.at, es[3]!.at, 5])), [es[0], es[2]]);
});

test("only whole, safe times from 0 on count as marks", () => {
  assert.deepEqual(cleanCrowded([0, 1, -1, 1.5, "7", null, [8], 2 ** 53 - 1, 2 ** 53, Infinity, NaN]), [0, 1, 2 ** 53 - 1]);
});

test("unreadable storage marks nothing as crowded", () => {
  assert.deepEqual(loadCrowded(refusing, [entry(1, 9)]), new Set());
});

test("marks are saved under their own key and leave the history alone", () => {
  const store = box({ "speedtest.history": "[]" });
  saveCrowded(store, new Set([30, 10]));
  assert.deepEqual([...store.all], [["speedtest.history", "[]"], ["speedtest.crowded", "[30,10]"]]);
});

// ---- alerts.ts

const limits: [why: string, plan: number, limit: number][] = [
  ["a tenth below 10", 14.2, 9.9],
  ["whole from 10 up", 16, 11],
  ["a tenth on a very slow plan", 3.1, 2.2],
];
for (const [why, plan, limit] of limits) {
  test(`suggests ${limit} Mbps for a plan of ${plan}: ${why}`, () => {
    assert.equal(suggestLimit([], { download: plan, upload: 0 }), limit);
  });
}

test("what is usual means the newest ten tests, not older ones", () => {
  const newest = [100, 100, 100, 100, 100, 200, 200, 200, 200, 200];
  assert.equal(suggestLimit([...newest, 900, 900, 900].map((d) => result(d)), NO_PLAN), 105); // 70% of 150
});

test("a plan with only an upload speed still suggests from the usual download", () => {
  assert.equal(suggestLimit([result(100)], { download: 0, upload: 500 }), 70);
});

const real = { Notification: Object.getOwnPropertyDescriptor(globalThis, "Notification"), navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
afterEach(() => {
  for (const [key, was] of Object.entries(real)) {
    if (was) Object.defineProperty(globalThis, key, was);
    else Reflect.deleteProperty(globalThis, key);
  }
});
/** A browser. `worker` is its service worker's registration; null if it has no support for them. */
function browser(permission: string, { answer = "", worker }: { answer?: string; worker?: object | null } = {}) {
  const seen = { asked: 0, shown: [] as unknown[][] };
  class Fake {
    static permission = permission;
    static async requestPermission() {
      seen.asked++;
      return answer;
    }
    constructor(...args: unknown[]) {
      seen.shown.push(["page", ...args]);
    }
  }
  const set = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  set("Notification", Fake);
  set("navigator", worker === null ? {} : { serviceWorker: { getRegistration: async () => worker } });
  return seen;
}

const asks: [now: string, answer: string, asked: number, says: string][] = [
  ["default", "granted", 1, "granted"],
  ["default", "denied", 1, "denied"],
  ["default", "default", 1, "denied"], // closed without an answer
  ["granted", "denied", 0, "granted"],
  ["denied", "granted", 0, "denied"],
];
for (const [now, answer, asked, says] of asks) {
  test(`permission "${now}"${asked ? `, answered "${answer}",` : " isn't asked for again and"} counts as ${says}`, async () => {
    const seen = browser(now, { answer });
    assert.deepEqual([await askPermission(), seen.asked], [says, asked]);
  });
}

test("a browser without notifications says so, and a slow test there does no harm", async () => {
  browser("granted", { worker: { showNotification: () => assert.fail("shown") } });
  Reflect.deleteProperty(globalThis, "Notification");
  assert.equal(await askPermission(), "unsupported");
  await notifySlow(result(5), 10);
});

const note = ["Slow: 9.4 Mbps", { body: "Download is below your limit of 1,200 Mbps.", tag: "slow", renotify: true, icon: "/icon-192.png" }];

test("a slow test is told through the service worker, and only once", async () => {
  const told: unknown[][] = [];
  const seen = browser("granted", { worker: { showNotification: async (...args: unknown[]) => void told.push(args) } });
  await notifySlow(result(9.4), 1200);
  assert.deepEqual([told, seen.shown], [[note], []]);
});

for (const [why, worker] of [["has no service worker yet", undefined], ["doesn't support service workers", null]] as const) {
  test(`a page that ${why} shows the notification itself`, async () => {
    const seen = browser("granted", { worker });
    await notifySlow(result(9.4), 1200);
    assert.deepEqual(seen.shown, [["page", ...note]]);
  });
}

test("nothing is shown or asked without permission", async () => {
  for (const permission of ["default", "denied"]) {
    const seen = browser(permission, { answer: "granted", worker: { showNotification: () => assert.fail(`shown while ${permission}`) } });
    await notifySlow(result(5), 10);
    assert.deepEqual(seen, { asked: 0, shown: [] }, permission);
  }
});

test("a notification the service worker can't show is reported to the caller", async () => {
  browser("granted", { worker: { showNotification: async () => { throw new Error("no room"); } } });
  await assert.rejects(notifySlow(result(5), 10), /^Error: no room$/);
});

// ---- tools.ts: which rows are open

test("storage that can't be read opens only the tests", () => {
  assert.deepEqual(opened(loadOpen(refusing)), ["history"]);
});

test("every row can be remembered as open", () => {
  const all = Object.keys(TOOLS) as Tool[];
  const store = box({ "speedtest.open": "[]" });
  for (const t of all.toReversed()) saveOpen(store, t, true);
  assert.deepEqual([opened(loadOpen(store)), store.all.get("speedtest.open")], [all, JSON.stringify(all)]);
});

test("a change drops rows that no longer exist and doesn't repeat one that is open", () => {
  const store = box({ "speedtest.open": '["gone","wifi",5,"wifi"]' });
  saveOpen(store, "wifi", true);
  assert.equal(store.all.get("speedtest.open"), '["wifi"]');
});

// ---- tools.ts: news

test("the news of the tests gives the time of the newest, which is first", () => {
  const es = [entry(9, 14), entry(2, 8)];
  assert.equal(historyNews(es), `2 tests, the latest on ${dateTime(es[0]!.at)}`);
});

const TAIL = ". With a report for your provider";
const WAITING = `Slow times of day and months, once there are enough tests${TAIL}`;
const EVEN = `No slow time of day stands out${TAIL}`;
const three = (hour: number, download: number, upload = 40) => [1, 2, 3].map((d) => entry(d, hour, download, upload));

test("slow uploads make the news when downloads are fine", () => {
  assert.equal(timesNews([...three(9, 500, 100), ...three(20, 500, 50)], new Set()), `Evenings have 50% slower upload than mornings${TAIL}`);
});

test("a time of day is slow from 20% on", () => {
  assert.equal(timesNews([...three(9, 100), ...three(20, 81)], new Set()), EVEN, "19%");
  assert.equal(timesNews([...three(9, 100), ...three(20, 79)], new Set()), `Evenings have 21% slower download than mornings${TAIL}`, "21%");
});

test("the news doesn't count tests that ran beside other people's", () => {
  const es = [...three(9, 500), ...three(20, 300)];
  assert.equal(timesNews(es, new Set([es[5]!.at])), WAITING);
});

const watch = (dropouts: number, spikes: number): Watch => {
  const drops: Drop[] = [
    ...Array.from({ length: dropouts }, (_, i) => ({ kind: "dropout" as const, start: i * 100, end: i * 100 + 50 })),
    ...Array.from({ length: spikes }, (_, i) => ({ kind: "spike" as const, start: i * 100 + 60, end: i * 100 + 70, worst: 300 })),
  ];
  return { start: 0, end: 900_000, pings: 400, usual: 12, paused: 0, drops };
};

test("the drop monitor's news is of the newest watch only", () => {
  assert.equal(monitorNews([watch(1, 2), watch(5, 7)], false), "Last time: 1 dropout and 2 lag spikes");
});

test("a quiet watch that is running starts its news with a capital", () => {
  assert.equal(monitorNews([watch(0, 0)], true), "No dropouts and no lag spikes so far");
});

test("a drop monitor never used says what it is good for", () => {
  assert.equal(monitorNews([], false), "Catches short dropouts that a speed test misses");
});

const DAY = 86_400_000;
const made = new Date(2026, 5, 30, 12).getTime();
const found = (ends: number[]): Found => ({ id: "a", made, hours: [], outages: ends.map((end): Outage => ({ start: end - 5000, end, fault: "line" })) });

test("the finder's 30 days end when its file was made, and include an outage that reached into them", () => {
  const edge = made - 30 * DAY;
  assert.equal(finderNews(found([edge])), `No outages in 30 days, up to ${dateTime(made)}`);
  assert.equal(finderNews(found([edge + 1])), `1 outage in 30 days, up to ${dateTime(made)}`);
});
