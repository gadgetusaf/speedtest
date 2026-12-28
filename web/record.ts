import type { Latency, Result } from "../engine/index.ts";
import { diagnose } from "./diagnose.ts";
import { speed } from "./format.ts";

/** One finished test. */
export interface Entry {
  /** When it finished, ms since 1970. */
  at: number;
  result: Result;
}

const VERSION = "1";
const PING_KEYS = ["median", "min", "max", "jitter", "spikes", "count"] as const;
const round = (n: number) => +n.toFixed(2);

/**
 * Packs a test into text that is safe in a URL, such as
 * "1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_41,30,80,2,0,60_n".
 */
export function encode({ at, result: r }: Entry): string {
  const ping = (p: Latency | null) => (p ? PING_KEYS.map((k) => round(p[k])).join(",") : "n");
  return [VERSION, Math.round(at).toString(36), round(r.download), round(r.upload), ping(r.ping), ping(r.downloadPing), ping(r.uploadPing)].join("_");
}

/** Links and storage can be edited by anyone, so nothing is taken on trust. */
export function decode(text: string): Entry | null {
  const parts = text.split("_");
  if (parts.length !== 7 || parts[0] !== VERSION || !/^[0-9a-z]{1,9}$/.test(parts[1]!)) return null;
  const number = (s: string, max: number) => (/^\d{1,9}(\.\d{1,2})?$/.test(s) && +s <= max ? +s : NaN);
  const ping = (s: string): Latency | null | undefined => {
    if (s === "n") return null;
    const v = s.split(",").map((x) => number(x, 100_000));
    if (v.length !== PING_KEYS.length || v.some(Number.isNaN)) return undefined;
    const p = Object.fromEntries(PING_KEYS.map((k, i) => [k, v[i]])) as unknown as Latency;
    const sane = p.count >= 1 && p.spikes <= p.count && p.min <= p.median && p.median <= p.max;
    return sane ? p : undefined;
  };
  const at = parseInt(parts[1]!, 36);
  const [download, upload] = [number(parts[2]!, 1_000_000), number(parts[3]!, 1_000_000)];
  const [idle, downloadPing, uploadPing] = [ping(parts[4]!), ping(parts[5]!), ping(parts[6]!)];
  if (Number.isNaN(download + upload) || at > 8.64e15 || !idle || downloadPing === undefined || uploadPing === undefined) return null;
  return { at, result: { ping: idle, download, upload, downloadPing, uploadPing } };
}

/** Rounds a new test once, so it reads the same live, saved and shared. */
export const settle = (e: Entry): Entry => decode(encode(e)) ?? e;

const HASH = "#r=";
export const toHash = (e: Entry) => HASH + encode(e);
/** Undefined if the address has no result in it; null if it has a broken one. */
export const fromHash = (hash: string) => (hash.startsWith(HASH) ? decode(hash.slice(HASH.length)) : undefined);

const KEY = "speedtest.history";
export const MAX_ENTRIES = 500;
type Store = Pick<Storage, "getItem" | "setItem">;

/** Newest first. Unreadable and repeated entries are skipped. */
export function load(store: Store): Entry[] {
  try {
    const saved: unknown = JSON.parse(store.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const entries = saved.flatMap((s) => (typeof s === "string" ? (decode(s) ?? []) : []));
    return [...new Map(entries.map((e) => [e.at, e])).values()].sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/** False if the browser refused, as it may in private windows. */
export function save(store: Store, entries: Entry[]): boolean {
  try {
    store.setItem(KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES).map(encode)));
    return true;
  } catch {
    return false;
  }
}

/** How a test compares with the tests before it, or null if there are too few. */
export function compare(entry: Entry, history: Entry[]): string | null {
  const before = history.filter((e) => e.at < entry.at).slice(0, 10);
  if (before.length < 2) return null;
  const part = (key: "download" | "upload") => {
    const sorted = before.map((e) => e.result[key]).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const usual = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    if (usual <= 0) return null;
    const change = Math.round((entry.result[key] / usual - 1) * 100);
    const how = Math.abs(change) < 10 ? "about the same as" : `${Math.abs(change)}% ${change > 0 ? "above" : "below"}`;
    return `${key} is ${how} your usual ${speed(usual)} Mbps`;
  };
  const text = [part("download"), part("upload")].filter((p) => p !== null).join(", and ");
  return text && `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

export function toCsv(entries: Entry[]): string {
  const header = [
    "time_utc", "download_mbps", "upload_mbps", "ping_ms", "jitter_ms", "ping_max_ms", "ping_spikes", "ping_count",
    "ping_while_downloading_ms", "ping_while_uploading_ms", "busy_ping_grade", "streaming", "video_calls", "online_games",
  ];
  const rows = entries.map(({ at, result: r }) => {
    const d = diagnose(r);
    return [
      new Date(at).toISOString(), round(r.download), round(r.upload), round(r.ping.median), round(r.ping.jitter),
      round(r.ping.max), r.ping.spikes, r.ping.count, r.downloadPing ? round(r.downloadPing.median) : "",
      r.uploadPing ? round(r.uploadPing.median) : "", d.busy?.grade ?? "", ...d.ratings.map((x) => x.level),
    ];
  });
  return [header, ...rows].map((row) => row.join(",")).join("\r\n") + "\r\n";
}
