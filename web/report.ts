import { median } from "../engine/stats.ts";
import { atLimit } from "./limit.ts";
import { DIRECTIONS, LOW_SHARE, type Plan } from "./plan.ts";
import type { SpeedTest } from "./finder.ts";
import type { Entry } from "./record.ts";
import type { Drop, Watch } from "./drops.ts";

export const PERIODS = [{ days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "All tests" }];
export const within = (entries: Entry[], days: number, now: number) =>
  days ? entries.filter((e) => e.at > now - days * 86_400_000 && e.at <= now) : entries;
/** A session that began before the period counts, but not its events from before. */
export function watchedWithin(watches: Watch[], days: number, now: number): Watch[] {
  if (!days) return watches;
  const from = now - days * 86_400_000;
  return watches.filter((w) => w.end > from && w.start <= now).map((w) => ({ ...w, drops: w.drops.filter((d) => d.end > from) }));
}

/** Dropouts while this device itself had no network say nothing about the provider. */
export function withoutOwn(watches: Watch[]): { watches: Watch[]; own: Drop[] } {
  const own = watches.flatMap((w) => w.drops.filter((d) => d.offline));
  return { watches: own.length ? watches.map((w) => ({ ...w, drops: w.drops.filter((d) => !d.offline) })) : watches, own };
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
/** The same for the problem finder's own tests. */
export const summarizeFinder = (tests: SpeedTest[], plan: Plan): Line[] => sumUp((key) => tests.map((t) => (key === "download" ? t.down : t.up)), plan);
function sumUp(speeds: (key: keyof Plan) => number[], plan: Plan): Line[] {
  return DIRECTIONS.map((key) => {
    const v = speeds(key);
    return {
      name: key === "download" ? "Download" : "Upload", plan: plan[key], usual: median(v), slowest: Math.min(...v),
      low: plan[key] > 0 ? v.filter((x) => x < plan[key] * LOW_SHARE && !atLimit(x, key)).length : null,
    };
  });
}
export const slowest = (entries: Entry[], n = 10) => entries.toSorted((a, b) => a.result.download - b.result.download).slice(0, n);
