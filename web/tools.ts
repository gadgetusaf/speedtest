import type { Crowded, Unsure } from "./crowded.ts";
import { tally, type Watch } from "./drops.ts";
import { type Found, realOutages, since } from "./finder.ts";
import { dateTime } from "./format.ts";
import { slowTimesHere } from "./hours.ts";
import type { Entry } from "./record.ts";

/** The rows below the results, in this order. */
export const TOOLS = {
  guide: "What's wrong?",
  history: "Your tests",
  times: "When it's slow",
  wifi: "Wi-Fi check",
  walk: "Wi-Fi walk",
  device: "Is it this device?",
  lasts: "Does the speed last?",
  monitor: "Drop monitor",
  finder: "Problem finder",
  homes: "My homes",
  repeat: "Repeat the test",
  move: "Move to another device",
  help: "Help someone",
};
export type Tool = keyof typeof TOOLS;

/** What a row shows while it is closed. */
export interface State {
  news: string;
  /** What the tool is doing now, such as "Watching"; empty if nothing. */
  on: string;
  /** Said to screen readers when it changes, as they can't read a closed row. */
  say: string;
}

const KEY = "speedtest.open";
type Store = Pick<Storage, "getItem" | "setItem">;
export type Open = Record<Tool, boolean>;

/** The rows that were open last time. At first, only the tests. */
export function loadOpen(store: Store | null): Open {
  let ids: unknown = null;
  try {
    ids = JSON.parse(store?.getItem(KEY) ?? "null");
  } catch {
    // As if nothing was saved.
  }
  const list: unknown[] = Array.isArray(ids) ? ids : ["history"];
  return Object.fromEntries(Object.keys(TOOLS).map((t) => [t, list.includes(t)])) as Open;
}
/** Remembers one row's change, and leaves alone what opened by itself. */
export function saveOpen(store: Store, tool: Tool, open: boolean): void {
  const now = { ...loadOpen(store), [tool]: open };
  store.setItem(KEY, JSON.stringify(Object.keys(TOOLS).filter((t) => now[t as Tool])));
}

/** The two parts below the answer. Both are closed at first, and stay as the person left them. */
export type Layer = "numbers" | "tools";
const LAYERS = "speedtest.layers";
export function loadLayers(store: Store | null): Record<Layer, boolean> {
  let ids: unknown = null;
  try {
    ids = JSON.parse(store?.getItem(LAYERS) ?? "null");
  } catch {
    // As if nothing was saved.
  }
  const list: unknown[] = Array.isArray(ids) ? ids : [];
  return { numbers: list.includes("numbers"), tools: list.includes("tools") };
}
/** Remembers one part's change, and leaves alone what opened by itself. */
export function saveLayer(store: Store, layer: Layer, open: boolean): void {
  const now = { ...loadLayers(store), [layer]: open };
  store.setItem(LAYERS, JSON.stringify(Object.keys(now).filter((l) => now[l as Layer])));
}

const count = (n: number, one: string) => `${n ? n.toLocaleString("en-US") : "no"} ${one}${n === 1 ? "" : "s"}`;
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export function historyNews(entries: Entry[]): string {
  const last = entries[0];
  return last ? `${cap(count(entries.length, "test"))}, the latest on ${dateTime(last.at)}` : "The tests you run are listed here";
}
export function timesNews(entries: Entry[], crowded: Crowded, unsure?: Unsure): string {
  const { enough, brief } = slowTimesHere(entries, crowded, unsure);
  return `${enough ? brief : "Slow times of day and months, once there are enough tests"}. With a report for your provider`;
}
export function monitorNews(watches: Watch[], watching: boolean): string {
  const w = watches[0];
  if (!w) return watching ? "Just started" : "Catches short dropouts that a speed test misses";
  const { dropouts, spikes } = tally([w]);
  const text = `${count(dropouts, "dropout")} and ${count(spikes, "lag spike")}`;
  return watching ? `${cap(text)} so far` : `Last time: ${text}`;
}
export function finderNews(found: Found | null): string {
  if (!found) return "A free program that finds out where outages come from";
  const n = realOutages(since(found, 30, found.made).outages).length;
  return `${cap(count(n, "outage"))} in 30 days, up to ${dateTime(found.made)}`;
}
