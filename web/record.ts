import { surest, type Unsure } from "./crowded.ts";
import type { Latency, Result } from "../engine/index.ts";
import { groupBy } from "../engine/compat.ts";
import { median } from "../engine/stats.ts";
import { diagnose, fair } from "./diagnose.ts";
import { localTime, speed, utcOffset } from "./format.ts";

/** One finished test. */
export interface Entry {
  /** When it finished, ms since 1970. */
  at: number;
  result: Result;
  /** What the person called it, such as "Kitchen". Never put in links. */
  name?: string;
}
export const MAX_NAME = 30;

const VERSION = "1";
const PING_KEYS = ["median", "min", "max", "jitter", "spikes", "count"] as const;
/** Only the idle ping has these, and only in newer tests. */
const RANGE_KEYS = ["low", "high"] as const;
const round = (n: number) => +n.toFixed(2);

/**
 * Packs a test into text that is safe in a URL, such as
 * "1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_41,30,80,2,0,60_n". Saved tests with a
 * name have it at the end; links leave it out. The history is `plain`: older pages can't
 * read a test with its range.
 */
export function encode({ at, result: r, name }: Entry, withName = false, plain = false): string {
  const ping = (p: Latency | null) => (p ? [...PING_KEYS, ...(!plain && p.low !== undefined && p.high !== undefined ? RANGE_KEYS : [])].map((k) => round(p[k]!)).join(",") : "n");
  return [VERSION, Math.round(at).toString(36), round(r.download), round(r.upload), ping(r.ping), ping(r.downloadPing), ping(r.uploadPing)]
    .concat(withName && name ? encodeURIComponent(name).replaceAll("_", "%5F") : [])
    .join("_");
}

const inOrder = (p: Latency) => p.low === undefined || (p.min <= p.low && p.low <= p.median && p.median <= p.high! && p.high! <= p.max);

/** Links and storage can be edited by anyone, so nothing is taken on trust. */
export function decode(text: string): Entry | null {
  const parts = text.split("_");
  if (parts.length < 7 || parts.length > 8 || parts[0] !== VERSION || !/^[0-9a-z]{1,9}$/.test(parts[1]!)) return null;
  const number = (s: string, max: number) => (/^\d{1,9}(\.\d{1,2})?$/.test(s) && +s <= max ? +s : NaN);
  const ping = (s: string, ranged = false): Latency | null | undefined => {
    if (s === "n") return null;
    const v = s.split(",").map((x) => number(x, 100_000));
    const keys = ranged && v.length > PING_KEYS.length ? [...PING_KEYS, ...RANGE_KEYS] : PING_KEYS;
    if (v.length !== keys.length || v.some(Number.isNaN)) return undefined;
    const p = Object.fromEntries(keys.map((k, i) => [k, v[i]])) as unknown as Latency;
    const sane = p.count >= 1 && p.spikes <= p.count && p.min <= p.median && p.median <= p.max && inOrder(p);
    return sane ? p : undefined;
  };
  const at = parseInt(parts[1]!, 36);
  const [download, upload] = [number(parts[2]!, 1_000_000), number(parts[3]!, 1_000_000)];
  const [idle, downloadPing, uploadPing] = [ping(parts[4]!, true), ping(parts[5]!), ping(parts[6]!)];
  if (Number.isNaN(download + upload) || at > 8.64e15 || !idle || downloadPing === undefined || uploadPing === undefined) return null;
  const name = readName(parts[7]);
  return { at, result: { ping: idle, download, upload, downloadPing, uploadPing }, ...(name && { name }) };
}

function readName(text = ""): string {
  try {
    return tidyName(decodeURIComponent(text));
  } catch {
    return "";
  }
}
/** Cut so that an emoji is never split. Half an emoji, which a damaged file may
 * hold, can't be saved, so it is replaced. */
export function tidyName(s: string): string {
  const name = s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (c) => (c.length === 2 ? c : "\uFFFD")).replace(/\s+/g, " ").trim();
  if ([...name].length <= MAX_NAME) return name;
  let cut = "";
  const parts = Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(name), (s) => s.segment) : name;
  for (const segment of parts) {
    if ([...cut + segment].length > MAX_NAME) break;
    cut += segment;
  }
  return cut.trim();
}

/** Rounds a new test once, so it reads the same live, saved and shared. */
export const settle = (e: Entry): Entry => decode(encode(e, true)) ?? e;

const HASH = "#r=";
export const toHash = (e: Entry) => HASH + encode(e);
/** Undefined if the address has no result in it; null if it has a broken one. */
export const fromHash = (hash: string) => {
  if (!hash.startsWith(HASH)) return undefined;
  const e = decode(hash.slice(HASH.length));
  return e?.name ? null : e; // links never carry a name
};

const KEY = "speedtest.history";
/** Three months of a test every 30 minutes, 12 hours a day. */
export const MAX_ENTRIES = 5000;
type Store = Pick<Storage, "getItem" | "setItem">;

/** What ping usually lies between, by the test's time. Kept apart from the history, because a tab
 * still open with an older page would drop saved tests it can't read. */
const RANGES = "speedtest.ranges";
type Ranges = Map<number, [low: number, high: number]>;
function loadRanges(store: Pick<Storage, "getItem">): Ranges {
  try {
    const saved: unknown = JSON.parse(store.getItem(RANGES) ?? "[]");
    const good = (r: unknown): r is number[] => Array.isArray(r) && r.length === 3 && r.every(Number.isFinite);
    return new Map(Array.isArray(saved) ? saved.filter(good).map(([at, low, high]) => [at!, [round(low!), round(high!)]]) : []);
  } catch {
    return new Map();
  }
}
/** Tests without one here may have one that another tab saved, so that stays. */
function saveRanges(store: Store, entries: Entry[]): void {
  const had = loadRanges(store);
  const ranges = entries.flatMap(({ at, result: { ping: { low, high } } }) => {
    const r = low !== undefined && high !== undefined ? [round(low), round(high)] : had.get(at);
    return r ? [[at, ...r]] : [];
  });
  if (!ranges.length && !had.size) return;
  try {
    store.setItem(RANGES, JSON.stringify(ranges));
  } catch {
    // The tests themselves are saved, which matters more.
  }
}
function withRange(e: Entry, ranges: Ranges): Entry {
  const r = e.result.ping.low === undefined && ranges.get(e.at);
  if (!r) return e;
  const ping = { ...e.result.ping, low: r[0], high: r[1] };
  return inOrder(ping) ? { ...e, result: { ...e.result, ping } } : e;
}
/** For a while, the ranges were saved in the history itself. Takes them out of it before a tab
 * with an older page saves. Anything else in there stays as it is, readable or not. */
export function partRanges(store: Store): void {
  try {
    const saved: unknown = JSON.parse(store.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return;
    const ranged = new Map(saved.flatMap((s) => {
      const e = typeof s === "string" ? decode(s) : null;
      return e?.result.ping.low === undefined ? [] : [[s as string, e] as const];
    }));
    if (!ranged.size) return;
    const all = load(store);
    store.setItem(KEY, JSON.stringify(saved.map((s) => (ranged.has(s) ? encode(ranged.get(s)!, true, true) : s))));
    saveRanges(store, all);
  } catch {
    // The next test that is saved does the same.
  }
}

/** Newest first. Unreadable and repeated entries are skipped. */
export function load(store: Store): Entry[] {
  try {
    const saved: unknown = JSON.parse(store.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const entries = saved.flatMap((s) => (typeof s === "string" ? (decode(s) ?? []) : []));
    const ranges = loadRanges(store);
    return [...new Map(entries.map((e) => [e.at, withRange(e, ranges)])).values()].sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/** False if the browser refused, as it may in private windows. */
export function save(store: Store, entries: Entry[]): boolean {
  const kept = entries.slice(0, MAX_ENTRIES);
  try {
    store.setItem(KEY, JSON.stringify(kept.map((e) => encode(e, true, true))));
  } catch {
    return false;
  }
  saveRanges(store, kept);
  return true;
}

/** What is saved now, with what changed here since `before` was read or saved:
 * another tab may have changed it too. New and changed ones come first. */
export function rebase<T>(saved: T[], before: T[], after: T[], at: (x: T) => number): T[] {
  const old = new Map(before.map((x) => [at(x), x]));
  const mine = after.filter((x) => old.get(at(x)) !== x);
  const [changed, here] = [new Set(mine.map(at)), new Set(after.map(at))];
  return [...mine, ...saved.filter((x) => !changed.has(at(x)) && (here.has(at(x)) || !old.has(at(x))))];
}

/** How a test compares with the tests before it, or null if they can't tell.
 * Those that ran alongside others don't show what is usual. */
export function compare(entry: Entry, history: Entry[], crowded: ReadonlySet<number> = new Set(), unsure?: Unsure, mobile: ReadonlySet<number> = new Set()): string | null {
  // Mobile data and the line at home have little to do with each other.
  const away = mobile.has(entry.at);
  // A named test is compared with others of that name, if there are enough.
  const earlier = surest(history.filter((e) => e.at < entry.at && !crowded.has(e.at) && mobile.has(e.at) === away), unsure);
  const alike = entry.name ? earlier.filter((e) => e.name === entry.name) : [];
  const named = alike.length >= 2;
  const before = (named ? alike : earlier).slice(0, 10);
  if (before.length < 2) return null;
  const part = (key: "download" | "upload") => {
    const usual = median(before.map((e) => e.result[key]));
    if (usual <= 0) return null;
    const change = Math.round((entry.result[key] / usual - 1) * 100);
    const how = Math.abs(change) < 10 ? "about the same as" : `${Math.abs(change)}% ${change > 0 ? "above" : "below"}`;
    return `${key} is ${how} your usual ${speed(usual)} Mbps${named ? ` for “${entry.name}”` : ""}${away ? " on mobile data" : ""}`;
  };
  const text = [part("download"), part("upload")].filter((p) => p !== null).join(", and ");
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.` : null;
}

export interface Group {
  name: string;
  count: number;
  download: number;
  upload: number;
  /** Null if no test of this name measured it. */
  busy: number | null;
}

/** Typical results for each name, fastest first. Empty until there are two names. */
export function byName(entries: Entry[]): Group[] {
  const groups = groupBy(entries.filter((e) => e.name), (e) => e.name!);
  if (groups.size < 2) return [];
  return [...groups]
    .map(([name, es]) => {
      // As `diagnose` has it, but without writing its advice for each of thousands of tests.
      const busy = es.flatMap((e) => {
        const { downloadPing: down, uploadPing: up } = fair(e.result);
        return down || up ? Math.max(down?.median ?? 0, up?.median ?? 0) : [];
      });
      return {
        name, count: es.length, busy: busy.length ? median(busy) : null,
        download: median(es.map((e) => e.result.download)), upload: median(es.map((e) => e.result.upload)),
      };
    })
    .sort((a, b) => b.download - a.download);
}

/** Quoted, and never something a spreadsheet would run as a formula. Where a comma marks
 * decimals, it may start a new cell at each semicolon. */
const csvText = (s: string) => `"${s.replace(/(^|[;,\t]"*)(?=[=+\-@])/g, "$1'").replaceAll('"', '""')}"`;

export function toCsv(entries: Entry[], crowded: ReadonlySet<number> = new Set(), mobile: ReadonlySet<number> = new Set()): string {
  const header = [
    "time_utc", "download_mbps", "upload_mbps", "ping_ms", "jitter_ms", "ping_max_ms", "ping_spikes", "ping_count",
    "ping_while_downloading_ms", "ping_while_uploading_ms", "busy_ping_grade", "streaming", "video_calls", "online_games", "name", "other_tests_running",
    // New ones go at the end, as people's spreadsheets may count columns.
    "ping_usual_low_ms", "ping_usual_high_ms", "time_local", "utc_offset", "mobile_data",
  ];
  const rows = entries.map(({ at, result, name }) => {
    const r = fair(result);
    const d = diagnose(r);
    return [
      new Date(at).toISOString(), round(r.download), round(r.upload), round(r.ping.median), round(r.ping.jitter),
      round(r.ping.max), r.ping.spikes, r.ping.count, r.downloadPing ? round(r.downloadPing.median) : "",
      r.uploadPing ? round(r.uploadPing.median) : "", d.busy?.grade ?? "", ...d.ratings.map((x) => x.level),
      name ? csvText(name) : "", crowded.has(at) ? "yes" : "",
      r.ping.low === undefined ? "" : round(r.ping.low), r.ping.high === undefined ? "" : round(r.ping.high), localTime(at), utcOffset(at), mobile.has(at) ? "yes" : "",
    ];
  });
  return [header, ...rows].map((row) => row.join(",")).join("\r\n") + "\r\n";
}
