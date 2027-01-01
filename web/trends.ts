import { groupBy } from "../engine/compat.ts";
import { median } from "../engine/stats.ts";
import { alone, type Crowded, kinds, type Unsure } from "./crowded.ts";
import { least } from "./limit.ts";
import { days, partOf, PARTS, quarter } from "./hours.ts";
import type { Entry } from "./record.ts";

type Key = "download" | "upload";
export interface Month {
  /** Years times 12, plus the month; so one more is the next month. */
  month: number;
  count: number;
  download: number;
  upload: number;
}
export interface Trend {
  text: string;
  /** Typical speeds of each month, oldest first, for one name only. */
  months: Month[];
  /** The name these are for; "" if the tests have none. */
  name: string;
}

/** Our own judgment: with fewer tests, one bad week could decide it. */
export const MIN_TESTS = 10;
export const MIN_DAYS = 5;
const SAME = 0.1 - 1e-9; // 90 / 100 - 1 comes out a hair under 0.1
/** Months further apart say little about each other. */
const APART = 12;
const SHOWN = 12;

const monthOf = (at: number) => new Date(at).getFullYear() * 12 + new Date(at).getMonth();
export function monthName(m: number, short = false): string {
  return new Date(Math.floor(m / 12), m % 12, 1).toLocaleString("en-US", short ? { month: "short", year: "2-digit" } : { month: "long" });
}
/** Says the year unless both are in the year of the latest test. */
const pair = (a: number, b: number, latest: number) =>
  [a, b].every((m) => Math.floor(m / 12) === Math.floor(latest / 12)) ? [monthName(a), monthName(b)] : [a, b].map((m) => `${monthName(m)} ${Math.floor(m / 12)}`);

const enough = (es: Entry[] | undefined): es is Entry[] => es !== undefined && es.length >= MIN_TESTS && days(es) >= MIN_DAYS;

/** The change in one direction, if most tests agree on it. */
function change(old: Entry[], now: Entry[], key: Key): string | null {
  const [was, is] = [old, now].map((es) => median(es.map((e) => e.result[key]))) as [number, number];
  if (was <= 0 || is <= 0) return null;
  const by = is / was - 1;
  if (Math.abs(by) < SAME) return null;
  // Medians differ by luck, so three quarters of each month must be on its own side.
  const [low, high] = by < 0 ? [now, old] : [old, now];
  if (quarter(low, key, 0.75) >= quarter(high, key, 0.25)) return null;
  const how = by < 0 ? `${Math.round(-by * 100)}% slower ${key}` : by >= 1 ? `${key} ${(1 + by).toFixed(1)} times as fast` : `${Math.round(by * 100)}% faster ${key}`;
  return `${how}, usually ${least(is, key)} instead of ${least(was, key)} Mbps`;
}

/** Compares the latest two months that can be, at the same times of day. Of the two kinds of
 * tests, the one that goes on for longer, or the sure one if both do. */
export function trend(entries: Entry[], crowded: Crowded, unsure?: Unsure): Trend {
  const quiet = alone(entries, crowded);
  const { trend, until } = kinds(quiet, unsure).map(trendOf).reduce((a, b) => (b.until > a.until ? b : a));
  return until ? trend : { ...trendOf(quiet).trend, text: NOT_ENOUGH };
}
const NOT_ENOUGH = `Not enough tests to compare months yet. It takes ${MIN_TESTS} tests on at least ${MIN_DAYS} days in each of two months, at the same time of day, such as evenings.`;

/** `until` is the later month it compares, or 0 if it can't. */
function trendOf(entries: Entry[]): { trend: Trend; until: number } {
  // Places differ more than months do, so only one name is looked at.
  const names = groupBy(entries, (e) => e.name ?? "");
  const [name, es] = [...names].sort((a, b) => b[1].length - a[1].length)[0] ?? ["", []];
  const byMonth = [...groupBy(es, (e) => monthOf(e.at))].sort((a, b) => a[0] - b[0]);
  const months = byMonth.slice(-SHOWN).map(([month, m]) => ({
    month, count: m.length, download: median(m.map((e) => e.result.download)), upload: median(m.map((e) => e.result.upload)),
  }));

  const latest = byMonth.at(-1)?.[0] ?? 0;
  const parts = byMonth.map(([month, m]) => ({ month, parts: groupBy(m, (e) => partOf(e.at)) }));
  for (let i = parts.length - 1; i > 0; i--) {
    for (let j = i - 1; j >= 0 && parts[i]!.month - parts[j]!.month <= APART; j--) {
      const [old, now] = [parts[j]!, parts[i]!];
      const both = PARTS.filter((p) => enough(old.parts.get(p)) && enough(now.parts.get(p)));
      if (!both.length) continue;
      const [before, after] = pair(old.month, now.month, latest);
      const changes = both.flatMap((p) => {
        const found = (["download", "upload"] as const).flatMap((key) => change(old.parts.get(p)!, now.parts.get(p)!, key) ?? []);
        return found.length ? [`${p} in ${after} had ${found.join(", and ")}.`] : [];
      });
      const list = both.map((p) => p.toLowerCase()).join(", ");
      const text = changes.length
        ? `Compared with ${before}: ${changes.join(" ")}`
        : `No clear change from ${before} to ${after}. Compared: ${list}.`;
      return { trend: { text, months, name }, until: now.month };
    }
  }
  return { trend: { text: NOT_ENOUGH, months, name }, until: 0 };
}
