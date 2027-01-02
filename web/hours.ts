import { groupBy } from "../engine/compat.ts";
import { median } from "../engine/stats.ts";
import { speed } from "./format.ts";
import { alone, type Crowded, kinds, type Unsure } from "./crowded.ts";
import { least } from "./limit.ts";
import type { Entry } from "./record.ts";

type Key = "download" | "upload";
export interface Hour { hour: number; count: number; download: number; upload: number }

const typical = (es: Entry[], key: Key) => median(es.map((e) => e.result[key]));

/** Typical speeds for each hour of the day, by this device's clock. */
export function byHour(entries: Entry[]): Hour[] {
  const groups = groupBy(entries, (e) => new Date(e.at).getHours());
  return Array.from({ length: 24 }, (_, hour) => {
    const es = groups.get(hour) ?? [];
    return { hour, count: es.length, download: es.length ? typical(es, "download") : 0, upload: es.length ? typical(es, "upload") : 0 };
  });
}
export const hourName = (h: number) => new Date(2026, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric" });

export const PARTS = ["Nights", "Mornings", "Afternoons", "Evenings"];
export const partOf = (at: number) => PARTS[Math.floor(new Date(at).getHours() / 6)]!;
/** On how many different days. */
export const days = (es: Entry[]) => new Set(es.map((e) => new Date(e.at).toDateString())).size;
/** Our own judgment: fewer tests than this could be one bad evening. */
export const MIN_TESTS = 3;
export const MIN_DAYS = 2;
const GAP = 0.2 - 1e-9; // 1 - 80 / 100 comes out a hair under 0.2

export function quarter(es: Entry[], key: Key, q: number): number {
  const v = es.map((e) => e.result[key]).sort((a, b) => a - b);
  return v[Math.round((v.length - 1) * q)]!;
}

function verdict(parts: { name: string; es: Entry[] }[], key: Key): { slow: boolean; text: string; brief?: string } {
  const sorted = parts.map((p) => ({ ...p, mbps: typical(p.es, key) })).sort((a, b) => a.mbps - b.mbps);
  const [slow, fast] = [sorted[0]!, sorted.at(-1)!];
  const gap = fast.mbps > 0 ? 1 - slow.mbps / fast.mbps : 0;
  if (gap < GAP) return { slow: false, text: `${key} is about the same` };
  // Medians of a few tests differ by luck, so most tests must agree as well.
  if (quarter(slow.es, key, 0.75) >= fast.mbps || quarter(fast.es, key, 0.25) <= slow.mbps)
    return { slow: false, text: `${key} varies too much to say` };
  const range = PARTS.indexOf(slow.name) * 6;
  const brief = `${slow.name} have ${Math.round(gap * 100)}% slower ${key} than ${fast.name.toLowerCase()}`;
  return {
    slow: true,
    brief,
    text: `${slow.name.toLowerCase()} (${hourName(range)} to ${hourName((range + 6) % 24)}) have ${Math.round(gap * 100)}% slower ${key} than ${fast.name.toLowerCase()}: usually ${speed(slow.mbps)} Mbps, not ${least(fast.mbps, key)}`,
  };
}

/** How far the parts of the day have got, while there are too few tests to compare them. */
export function soFar(entries: Entry[], crowded: Crowded, unsure?: Unsure): string {
  const [sure, rest] = kinds(alone(entries, crowded), unsure) as [Entry[], Entry[]];
  const groups = groupBy(rest.length > sure.length ? rest : sure, (e) => partOf(e.at));
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const parts = PARTS.flatMap((p) => {
    const es = groups.get(p);
    return es ? [`${p.toLowerCase()} ${count(es.length, "test")} on ${count(days(es), "day")}`] : [];
  });
  return parts.length ? `So far: ${parts.join(", ")}.` : "";
}

export const NO_SLOW = "No slow time of day stands out";
/** The tests that `slowTimes` goes by: the sure ones, unless only the others can tell. */
export function timedTests(entries: Entry[], crowded: Crowded, unsure?: Unsure): Entry[] {
  const [sure, rest] = kinds(alone(entries, crowded), unsure) as [Entry[], Entry[]];
  return comparable(sure).length < 2 && comparable(rest).length >= 2 ? rest : sure;
}
/** Says when the connection is slow, or what is missing to tell. */
export const slowTimes = (entries: Entry[], crowded: Crowded, unsure?: Unsure): Times => timesOf(timedTests(entries, crowded, unsure));
/** The same for the name with the most tests that can tell. Another room is slower at any
 * time of day, so tests of several names say nothing about the hours. */
export function slowTimesHere(entries: Entry[], crowded: Crowded, unsure?: Unsure): Times {
  const all = [...groupBy(entries, (e) => e.name ?? "").values()].sort((a, b) => b.length - a.length).map((es) => slowTimes(es, crowded, unsure));
  return all.find((t) => t.enough) ?? all[0] ?? slowTimes([], crowded, unsure);
}
interface Times { enough: boolean; text: string; /** In a few words. */ brief: string }
/** The parts of the day with enough tests. */
const comparable = (entries: Entry[]) =>
  [...groupBy(entries, (e) => partOf(e.at))].map(([name, es]) => ({ name, es })).filter((p) => p.es.length >= MIN_TESTS && days(p.es) >= MIN_DAYS);
function timesOf(entries: Entry[]): Times {
  const parts = comparable(entries);
  if (parts.length < 2)
    return { enough: false, brief: "", text: `Not enough tests to compare times of day yet. It takes ${MIN_TESTS} tests on at least ${MIN_DAYS} days in two parts of the day, such as mornings and evenings.` };
  const [down, up] = [verdict(parts, "download"), verdict(parts, "upload")];
  const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const names = parts.sort((a, b) => PARTS.indexOf(a.name) - PARTS.indexOf(b.name)).map((p) => p.name.toLowerCase()).join(", ");
  const text = [down, up].map((v) => cap(v.text) + ".").join(" ");
  return { enough: true, brief: down.brief ?? up.brief ?? NO_SLOW, text: down.slow || up.slow ? text : `No slow time of day stands out. ${text} Compared: ${names}.` };
}
