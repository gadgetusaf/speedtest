import type { Result } from "../engine/index.ts";
import { atLimit } from "./limit.ts";

/** Mbps the person pays for; 0 if they didn't say. */
export interface Plan {
  download: number;
  upload: number;
}
export const NO_PLAN: Plan = { download: 0, upload: 0 };
export const DIRECTIONS = ["download", "upload"] as const;

/** Share of the plan below which something is probably wrong. Our own judgment:
 * plans are sold as "up to", and Wi-Fi takes its part. */
export const LOW_SHARE = 0.7;

/** From here on, a plan is about delivered. Also our own judgment. */
export const CLOSE_SHARE = 0.9;

const KEY = "speedtest.plan";
type Store = Pick<Storage, "getItem" | "setItem">;
/** From 0.01, the least that is shown. */
const clean = (v: unknown) => (typeof v === "number" && v >= 0.01 && v <= 1_000_000 ? v : 0);

/** Files and storage can hold anything. */
export function cleanPlan(from: unknown): Plan {
  const p = from as Partial<Plan> | null | undefined;
  return { download: clean(p?.download), upload: clean(p?.upload) };
}

export function loadPlan(store: Store): Plan {
  try {
    return cleanPlan(JSON.parse(store.getItem(KEY) ?? "null"));
  } catch {
    return NO_PLAN;
  }
}
export function savePlan(store: Store, p: Plan): void {
  store.setItem(KEY, JSON.stringify(cleanPlan(p)));
}

/** The part of the plan a test reached, such as 0.69; null if unknown. */
export const share = (r: Result, plan: Plan, key: "download" | "upload") => (plan[key] > 0 ? r[key] / plan[key] : null);

export function planText(r: Result, plan: Plan): string | null {
  const parts = DIRECTIONS.flatMap((key) => {
    const s = share(r, plan, key);
    return s === null ? [] : [`${s < 1 && atLimit(r[key], key) ? "at least " : ""}${Math.round(s * 100)}% of the ${key} speed`];
  });
  return parts.length ? `You got ${parts.join(" and ")} you pay for.` : null;
}
