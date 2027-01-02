import type { Point } from "./SpeedChart.svelte";
import { gb, upTo } from "./repeat.ts";

// How much data the tests here used, for people whose plan has a limit. Only
// totals are kept. They stay in this browser: another device has its own plan.

export interface DataUse {
  /** The day the count began: a local date, such as 2026-12-01. */
  from: string;
  /** GB since then, and in the month before. */
  used: number;
  before: number;
  /** GB a month; 0 for no limit. */
  limit: number;
  /** The day of the month a new count begins, 1 to 28. */
  day: number;
}
export const LIMITS = [1, 5, 20, 50];
const KEY = "speedtest.data";
type Store = Pick<Storage, "getItem" | "setItem">;

const amount = (v: unknown, most: number) => (typeof v === "number" && v > 0 && v <= most ? v : 0);
const stamp = (d: Date) => `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, "0")}-${`${d.getDate()}`.padStart(2, "0")}`;
/** The day the month under way began, or the one `back` months earlier. */
const start = (now: number, day: number, back = 0): string => {
  const d = new Date(now);
  return stamp(new Date(d.getFullYear(), d.getMonth() - (d.getDate() < day ? 1 : 0) - back, day));
};

/** What a full storage didn't take. The count is read again before each test,
 * which would take a limit just set off without a word. */
let unsaved: { store: object; data: DataUse } | null = null;

/** What is saved, moved on to the month that `now` is in. */
export function loadData(store: Pick<Storage, "getItem">, now = Date.now()): DataUse {
  let d: Partial<DataUse> | null = null;
  try {
    d = unsaved?.store === store ? unsaved.data : (JSON.parse(store.getItem(KEY) ?? "null") as Partial<DataUse> | null);
  } catch {
    // As if nothing was saved.
  }
  const day = Number.isInteger(d?.day) && d!.day! >= 1 && d!.day! <= 28 ? d!.day! : 1;
  const [from, used, before] = [start(now, day), amount(d?.used, 1e6), amount(d?.before, 1e6)];
  const kept = { from, limit: amount(d?.limit, 1e5), day };
  const saved = typeof d?.from === "string" ? d.from : "";
  // A clock that was ahead for a while doesn't lose the count.
  if (saved >= from) return { ...kept, used, before };
  return { ...kept, used: 0, before: saved >= start(now, day, 1) ? used : 0 };
}
/** Throws if the browser refuses. It is then remembered until the page is closed. */
export function saveData(store: Store, d: DataUse): void {
  unsaved = { store, data: d };
  store.setItem(KEY, JSON.stringify(d));
  unsaved = null;
}
/** Another day to begin keeps the count: what was used isn't known by day. Unless its month is
 * over, as on a page that stayed open. */
export const startOn = (d: DataUse, day: number, now = Date.now()): DataUse => ({ ...loadData({ getItem: () => JSON.stringify(d) }, now), day, from: start(now, day) });

/** GB moved in one direction, from the speeds a test showed on the way. */
export function movedGB(points: Point[]): number {
  let mbits = 0;
  points.forEach((p, i) => (mbits += p.mbps * (p.s - (points[i - 1]?.s ?? 0))));
  return mbits / 8 / 1000;
}

/** Whether tests that use this much would pass the limit. */
export const tooMuch = (d: DataUse, gigabytes: number) => d.limit > 0 && d.used + gigabytes > d.limit;

export function useText(d: DataUse, each: number | null): string {
  const used = d.used > 0 ? `${gb(d.used)} used for tests this month${d.limit ? `, of ${gb(d.limit)}` : ""}` : "";
  const test = each === null ? "" : `${upTo(each).replace(/^./, (c) => c.toUpperCase())} per test at your last speed`;
  return [test, used].filter(Boolean).join(". ");
}
export const askText = (d: DataUse, need: number, tests: number) =>
  `${tests === 1 ? "This test needs" : `These ${tests} tests need`} ${upTo(need)}, and you've used ${gb(d.used)} of the ${gb(d.limit)} you set for this month.`;
