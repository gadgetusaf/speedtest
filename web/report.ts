import { median } from "../engine/stats.ts";
import { alone, type Crowded, SURE, surest, type Unsure } from "./crowded.ts";
import { speed } from "./format.ts";
import { atLimit } from "./limit.ts";
import { DIRECTIONS, LOW_SHARE, type Plan } from "./plan.ts";
import { fillsPort, type SpeedTest } from "./finder.ts";
import type { Entry } from "./record.ts";
import type { Drop, Watch } from "./drops.ts";

export const PERIODS = [{ days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "All tests" }];
/** A report that stays open keeps its start, and goes on until `end`. */
export const within = (entries: Entry[], days: number, now: number, end = now) =>
  days ? entries.filter((e) => e.at > now - days * 86_400_000 && e.at <= end) : entries;
/** A session that began before the period counts, but not its events from before. Nobody knows
 * when those were that are only counted, so they are left out of such a session. */
export function watchedWithin(watches: Watch[], days: number, now: number, end = now): Watch[] {
  if (!days) return watches;
  const from = now - days * 86_400_000;
  return watches.filter((w) => w.end > from && w.start <= end).map(({ cut, ...w }) => ({ ...w, drops: w.drops.filter((d) => d.end > from), ...(cut && w.start > from && { cut }) }));
}

/** Dropouts while this device itself had no network say nothing about the provider. `left` counts
 * them all, in ms, also those that are no longer in the list `own`. */
export function withoutOwn(watches: Watch[]): { watches: Watch[]; own: Drop[]; left: { dropouts: number; time: number } } {
  const own = watches.flatMap((w) => w.drops.filter((d) => d.offline));
  const left = {
    dropouts: watches.reduce((n, w) => n + (w.cut?.own ?? 0), own.length),
    time: watches.reduce((t, w) => t + (w.cut?.ownTime ?? 0), own.reduce((t, d) => t + d.end - d.start, 0)),
  };
  if (!left.dropouts) return { watches, own, left };
  const others = ({ cut, ...w }: Watch): Watch => ({
    ...w, drops: w.drops.filter((d) => !d.offline),
    ...(cut && { cut: { ...cut, dropouts: cut.dropouts - cut.own, time: cut.time - cut.ownTime, own: 0, ownTime: 0 } }),
  });
  return { watches: watches.map(others), own, left };
}

/** The tests to judge the line by: a busy server says nothing against the provider, and
 * neither does a page in the background or a test that had to share one connection.
 * If all of them are like that, there is nothing better than those. */
export function telling(entries: Entry[], crowded: Crowded, unsure: Unsure = SURE): Entry[] {
  const es = alone(entries, crowded);
  return surest(es.length ? es : entries, unsure);
}

export interface Line {
  name: string;
  plan: number;
  usual: number;
  slowest: number;
  /** Tests that got under LOW_SHARE of the plan; null without a plan. */
  low: number | null;
}
export const summarize = (entries: Entry[], plan: Plan): Line[] => sumUp((key) => entries.map((e) => e.result[key]), plan);
/** The same for the problem finder's own tests. One that its computer's port held back isn't low. */
export const summarizeFinder = (tests: SpeedTest[], plan: Plan): Line[] => {
  const of = (t: SpeedTest, key: keyof Plan) => (key === "download" ? t.down : t.up);
  return sumUp((key) => tests.map((t) => of(t, key)), plan, (key, i) => fillsPort(tests[i]!, of(tests[i]!, key)));
};
function sumUp(speeds: (key: keyof Plan) => number[], plan: Plan, held = (_key: keyof Plan, _i: number) => false): Line[] {
  return DIRECTIONS.map((key) => {
    const v = speeds(key);
    return {
      name: key === "download" ? "Download" : "Upload", plan: plan[key], usual: median(v), slowest: Math.min(...v),
      low: plan[key] > 0 ? v.filter((x, i) => x < plan[key] * LOW_SHARE && !atLimit(x, key) && !held(key, i)).length : null,
    };
  });
}
/** What the tests say about the plan, in a sentence or two; "" without a plan. */
export function planSummary(lines: Line[], n: number): string {
  const was = n === 1 ? "was" : "was usually";
  return lines.flatMap((l, i) => {
    if (l.low === null) return [];
    // The line may be faster than what the server can deliver, so a share would mislead.
    if (atLimit(l.usual, DIRECTIONS[i]!)) return [`${l.name} ${was} at least ${speed(l.usual)} Mbps, about the most this server can deliver.`];
    const under = `under ${Math.round(LOW_SHARE * 100)}% of it`;
    const many = n === 1 ? "" : l.low === 0 ? ` No test was ${under}.` : ` ${l.low} of ${n} tests ${l.low === 1 ? "was" : "were"} ${under}.`;
    return [`${l.name} ${was} ${speed(l.usual)} Mbps, ${Math.round((l.usual / l.plan) * 100)}% of the ${speed(l.plan)} Mbps in the plan.${many}`];
  }).join(" ");
}
export const slowest = (entries: Entry[], n = 10) => entries.toSorted((a, b) => a.result.download - b.result.download).slice(0, n);
