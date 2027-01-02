// Saved tests, what is worked out from them, and the copy of the page for when there is no internet.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { toBackup, restore } from "../../web/backup.ts";
import { loadData, startOn, tooMuch } from "../../web/data.ts";
import { type Found, type Hour, providerOutages, providerTroubles, providerUse, since, type Steps } from "../../web/finder.ts";
import { onPush } from "../../web/homepush.ts";
import { slowTimes, timedTests } from "../../web/hours.ts";
import { decode, encode, type Entry, load, partRanges, save, toCsv } from "../../web/record.ts";
import { within, watchedWithin } from "../../web/report.ts";
import { trend } from "../../web/trends.ts";

const H = 3_600_000;
const none = new Set<number>();
const lat = (m: number) => ({ median: m, jitter: 1, min: m, max: m + 1, count: 50, spikes: 0 });
const e = (at: number, d = 100): Entry => ({ at, result: { download: d, upload: d / 4, ping: lat(12), downloadPing: lat(13), uploadPing: lat(13) } });
const marks = (hidden: Entry[]) => ({ hidden: new Set(hidden.map((x) => x.at)), shared: none });

// ---- Saved tests and tabs with an older page

const HISTORY = "speedtest.history";
const RANGES = "speedtest.ranges";
function storage(full: (key: string) => boolean = () => false) {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full(k)) throw new DOMException("full", "QuotaExceededError"); kept.set(k, v); },
  };
}
const ranged = (at: number, name?: string): Entry => ({ ...e(at), result: { ...e(at).result, ping: { ...lat(12), min: 10, max: 30, low: 11, high: 14.25 } }, ...(name && { name }) });
/** As pages before 31 December 2026 read and saved the tests: six numbers for a ping, or the test is skipped. */
const old = {
  load: (s: ReturnType<typeof storage>) => (JSON.parse(s.getItem(HISTORY) ?? "[]") as unknown[]).filter((t): t is string => {
    if (typeof t !== "string") return false;
    const p = t.split("_");
    return (p.length === 7 || p.length === 8) && p[0] === "1" && p.slice(4, 7).every((x) => x === "n" || x.split(",").length === 6);
  }),
  save: (s: ReturnType<typeof storage>, tests: string[]) => s.setItem(HISTORY, JSON.stringify(tests)),
};

test("a tab with an older page reads every test, and what it saves loses none", () => {
  const s = storage();
  const mine = [ranged(3000), ranged(2000, "Attic"), e(1000)];
  assert.equal(save(s, mine), true);
  assert.equal(old.load(s).length, 3);
  old.save(s, [encode(e(4000)), ...old.load(s)]);
  assert.deepEqual(load(s), [e(4000), ...mine], "with the usual ping of each");
});

test("tests that are saved with the range in the history are made readable, and nothing else is touched", () => {
  const s = storage();
  const other = ["9_from_a_newer_page", 7, encode(e(1000), true)];
  s.setItem(HISTORY, JSON.stringify([encode(ranged(3000, "Attic"), true), ...other]));
  assert.equal(old.load(s).length, 1);
  partRanges(s);
  assert.deepEqual((JSON.parse(s.getItem(HISTORY)!) as unknown[]).slice(1), other);
  assert.equal(old.load({ ...s, getItem: () => JSON.stringify([(JSON.parse(s.getItem(HISTORY)!) as string[])[0]]) }).length, 1);
  assert.deepEqual(load(s), [ranged(3000, "Attic"), e(1000)]);
  const before = [...s.kept];
  s.kept.delete(RANGES);
  partRanges(s);
  assert.deepEqual([...s.kept], before.slice(0, 1), "nothing left to do");
  for (const bad of ["{", "7", '{"a":1}', "null"]) {
    s.kept.set(HISTORY, bad);
    partRanges(s);
    assert.equal(s.getItem(HISTORY), bad);
  }
});

test("a range that another tab saved stays, and one of a deleted test goes", () => {
  const s = storage();
  save(s, [ranged(2000), ranged(1000)]);
  save(s, [decode(encode(ranged(2000), true, true))!]); // read before the other tab had saved the ranges
  assert.deepEqual(load(s), [ranged(2000)]);
  assert.deepEqual(JSON.parse(s.getItem(RANGES)!), [[2000, 11, 14.25]]);
});

test("without room for the ranges, or with damaged ones, the tests are still all there", () => {
  const s = storage((k) => k === RANGES);
  assert.equal(save(s, [ranged(1000)]), true);
  assert.equal(load(s).length, 1);
  for (const bad of ["{", "null", "[7]", '[[1000,"11",14]]', "[[1000,11]]", "[[1000,13,14]]", "[[1000,1,14]]", "[[1000,11,null]]"]) {
    s.kept.set(RANGES, bad);
    assert.deepEqual(load(s).map((x) => x.result.ping.low), [undefined], bad);
  }
});

test("backups and links keep the range", () => {
  const file = toBackup({ entries: [ranged(1000)], plan: { download: 0, upload: 0 }, crowded: none, watches: [], found: null });
  assert.deepEqual(restore(file, [])!.entries, [ranged(1000)]);
  assert.deepEqual(decode(encode(ranged(1000))), ranged(1000));
});

// ---- The exported file

test("no name becomes a formula where a spreadsheet splits at semicolons", () => {
  for (const name of ["x;=1+1;", 'x;"=1+1;', "x;@A1", "a;-1;+1"]) {
    const [, row] = toCsv([{ ...e(1000), name }]).split("\r\n");
    for (const cell of row!.split(";").slice(1)) assert.doesNotMatch(cell, /^"*[=+\-@]/, `${name}: ${cell}`);
  }
  assert.ok(toCsv([{ ...e(1000), name: "Wi-Fi; well-known" }]).includes('"Wi-Fi; well-known"'));
});

// ---- Data used

test("another first day, on a page left open over the month's end, doesn't bring last month's data along", () => {
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime();
  const page = loadData({ getItem: () => JSON.stringify({ from: "2026-12-01", used: 18, before: 3, limit: 20, day: 1 }) }, day(2026, 12, 20));
  const now = startOn(page, 2, day(2027, 1, 3));
  assert.deepEqual(now, { from: "2027-01-02", used: 0, before: 18, limit: 20, day: 2 });
  assert.equal(tooMuch(now, 3), false);
});

// ---- Times and months

/** Twelve evenings of a month. */
const month = (y: number, m: number, speed: number) => Array.from({ length: 12 }, (_, i) => e(new Date(y, m - 1, i + 1, 20).getTime(), speed));

test("the months compared are the latest that can be, also if those tests ran in the background", () => {
  const sure = [...month(2026, 11, 200), ...month(2026, 12, 200)];
  const later = [...month(2027, 1, 200), ...month(2027, 2, 90)];
  const t = trend([...sure, ...later], none, marks(later));
  assert.match(t.text, /^Compared with January: Evenings in February had 55% slower download/);
  assert.deepEqual(t.months.map((m) => m.month % 12), [0, 1]);
  const both = month(2026, 12, 50).map((x) => ({ ...x, at: x.at + 1 }));
  const older = month(2026, 11, 100).map((x) => ({ ...x, at: x.at + 1 }));
  assert.match(trend([...sure, ...both, ...older], none, marks([...both, ...older])).text, /^No clear change from November to December/, "the sure ones, if both go as far");
});

test("the tests behind the times of day are the ones the text is about", () => {
  const on = (hour: number, speed: number) => [1, 2, 3, 4].map((d) => e(new Date(2026, 11, d, hour).getTime(), speed));
  const sure = on(9, 300).slice(0, 2).map((x) => ({ ...x, at: x.at + 1 }));
  const rest = [...on(9, 200), ...on(20, 120)];
  assert.match(slowTimes([...sure, ...rest], none, marks(rest)).text, /usually 120 Mbps, not 200/);
  assert.deepEqual(timedTests([...sure, ...rest], none, marks(rest)), rest);
  assert.deepEqual(timedTests([...sure, ...rest.slice(0, 4)], none, marks(rest)), sure, "not if those can't tell either");
});

test("a period that goes on keeps its start", () => {
  const [now, DAY] = [100 * 24 * H, 24 * H];
  const at = [now - 7 * DAY, now - 7 * DAY + 1, now, now + H, now + 2 * H];
  assert.deepEqual(within(at.map((t) => e(t)), 7, now, now + H).map((x) => x.at), at.slice(1, 4));
  const watch = (start: number) => ({ start, end: start + 1, pings: 9, usual: 9, paused: 0, drops: [] });
  assert.deepEqual(watchedWithin(at.map(watch), 7, now, now + H).map((w) => w.start), at.slice(0, 4));
});

// ---- The problem finder in the provider's report

const T = 500_000 * H;
const steps = (lost: number, slow: number): Steps => [[1000, 0, 0], [1000, lost, slow], [1000, lost, slow]];
const hour = (n: number, lost = 0, slow = 0): Hour => ({ at: T + n * H, watched: H, rounds: 1000, lost: 0, router: 1000, provider: 1000, vpn: 0, routerPing: 3, internetPing: 12, steps: steps(lost, slow) });
const found = (more: Partial<Found>): Found => ({ id: "ABC", made: T, outages: [], hours: [hour(0), hour(1)], ...more });

test("hours after the report's period are neither counted nor looked up", () => {
  const end = T + H + 1;
  const report = (f: Found) => [providerTroubles(since(f, 30, end, end), f), providerUse(since(f, 30, end, end), f)];
  assert.deepEqual(report(found({ hours: [hour(0), hour(1), hour(2, 0, 80)] })), ["", ""]);
  assert.deepEqual(report(found({ hours: [hour(0), hour(1, 40), hour(2, 40), hour(3, 40), hour(4, 40)] }))[0], "In 1 of 2 hours, at least 1% of pings got lost after the home router.");
});

test("the report doesn't deny outages that the finder couldn't place", () => {
  const out = (n: number, fault: Found["outages"][number]["fault"], more = {}) => ({ start: T + n * 60_000, end: T + n * 60_000 + 30_000, fault, ...more });
  const text = (...outages: Found["outages"]) => providerOutages(found({ outages }))!.text.replace(/^A program .* every 2 seconds for 2 h/, "…");
  const DENIED = "… and found no outages beyond the home router.";
  assert.equal(text(), DENIED);
  assert.equal(text(out(1, "home"), out(2, "dns"), out(3, "site"), out(4, "ipv6"), out(5, "ipv4")), DENIED);
  assert.equal(text(out(1, "unclear"), out(2, "outside", { vpn: true })), "…. It found no outages that were surely beyond the home router, but for 2 outages, 1 min in total, it couldn't tell where the problem was.");
  assert.equal(text(out(1, "line"), out(2, "unclear")), "…. It found 1 outage, 30 s in total, in which the home router still answered but the internet didn't. For 1 more, 30 s in total, it couldn't tell where the problem was.");
});

// ---- Alerts

test("news of a home alerts again, although it takes the place of the news before", async (t) => {
  const home = { id: "a".repeat(32), read: "b".repeat(64), name: "Cabin", news: "" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ heard: T, silent: true, away: null }));
  const shown: NotificationOptions[] = [];
  const show = async (_: string, o: NotificationOptions) => void shown.push(o);
  await onPush(show, { all: async () => [home], put: async () => {} });
  await onPush(show, { all: async () => [], put: async () => {} });
  assert.deepEqual(shown.map((o) => [o.tag, (o as { renotify?: boolean }).renotify]), [[`home-${home.id}`, true], ["homes", true]]);
});

// ---- The chart of a test. Rendered by Svelte without a browser.

test("readings after the planned end have their own place in the chart and the table", async () => {
  const base = new URL("../../web/", import.meta.url);
  const { js } = compile(readFileSync(new URL("SpeedChart.svelte", base), "utf8"), { generate: "server", filename: "SpeedChart.svelte" });
  const code = js.code.replace(/(from\s+|import\s+)(['"])([^'"]+)\2/g, (_, how: string, q: string, to: string) => `${how}${q}${to.startsWith(".") ? new URL(to, base).href : import.meta.resolve(to)}${q}`);
  const SpeedChart = (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
  const draw = (upload: number[], ended: boolean) => {
    const page = render(SpeedChart, { props: { download: [], upload: upload.map((s) => ({ s, mbps: s })), warmup: 2, length: 10, ended } }).body.replace(/<!--.*?-->/g, "");
    const line = /class="line upload[^"]*" d="([^"]+)"/.exec(page)![1]!;
    const rows = [...page.matchAll(/<th scope="row"[^>]*>(\d+)<\/th>\s*<td[^>]*>([^<]*)<\/td>\s*<td[^>]*>([^<]*)<\/td>/g)].map((m) => [+m[1]!, m[3]!] as const);
    return { xs: [...line.matchAll(/[ML]([\d.]+)/g)].map((m) => +m[1]!), rows };
  };
  const late = draw([12, 24], true);
  assert.ok(late.xs[1]! - late.xs[0]! > 200, String(late.xs));
  assert.deepEqual(late.rows.filter(([, v]) => v !== "–"), [[12, "12.0"], [24, "24.0"]]);
  const live = draw([3, 12], false);
  assert.ok(live.xs[1]! - live.xs[0]! > 200, String(live.xs));
  assert.equal(live.rows.length, 12);
  assert.equal(draw([3, 10.2], true).rows.length, 10, "one that ends just after the plan looks as before");
  assert.equal(draw([3, 5], true).rows.length, 5);
  assert.equal(draw([3, 5], false).rows.length, 10);
});

// ---- The saved privacy policy

test("the saved policy follows the server's, also when the page itself stays the same", async (t) => {
  const ORIGIN = "https://speed.test";
  const site: Record<string, string> = { "/": "page", "/privacy": "up to 7 days", "/icon.svg": "svg", "/icon-192.png": "png", "/site.webmanifest": "{}" };
  const all = new Map<string, Map<string, string>>();
  const puts: string[] = [];
  let down = false;
  const caches = {
    keys: async () => [...all.keys()],
    open: async (name: string) => {
      const c = all.get(name) ?? new Map<string, string>();
      all.set(name, c);
      return { put: async (p: string, r: Response) => { puts.push(p); c.set(p, await r.text()); }, keys: async () => [], match: async () => undefined };
    },
    delete: async (name: string) => all.delete(name),
    match: async (p: string, o?: { cacheName: string }) => {
      for (const [name, c] of all) if ((o?.cacheName ?? name) === name && c.has(p)) return new Response(c.get(p));
      return undefined;
    },
  };
  const on = new Map<string, (e: unknown) => void>();
  const globals = {
    caches, location: new URL(`${ORIGIN}/sw.js`),
    self: { skipWaiting: async () => {}, clients: { claim: async () => {}, matchAll: async () => [] }, addEventListener: (type: string, f: (e: unknown) => void) => on.set(type, f) },
    fetch: async (what: string | { url: string }) => {
      const path = typeof what === "string" ? what : new URL(what.url).pathname;
      if (down) throw new TypeError("offline");
      return path in site ? new Response(site[path]) : new Response("", { status: 404 });
    },
  };
  const before = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of before) { if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k); } });
  await import(`../../web/sw.ts?solid=history`);
  const send = async (type: string, extra = {}) => {
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    on.get(type)!({ ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => (answer = p) });
    await Promise.all(waits);
    return (await answer)?.text();
  };
  const open = (path: string) => send("fetch", { request: { url: ORIGIN + path, method: "GET", mode: "navigate" }, resultingClientId: path + Math.random() });
  await send("install");
  site["/privacy"] = "up to 90 days";
  puts.length = 0;
  await open("/");
  await open("/");
  assert.deepEqual(puts, ["/privacy"], "saved once, and nothing else with it");
  delete site["/privacy"]; // a server that can't give it leaves the saved one
  await open("/");
  down = true;
  assert.equal(await open("/privacy"), "up to 90 days");
});
