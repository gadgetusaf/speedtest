import type { Entry } from "./record.ts";

/** Tests during which other people's tests ran on the server, by their time.
 * Kept apart from the history, because a tab still open with an older page would
 * drop saved tests it can't read. */
export type Crowded = ReadonlySet<number>;

/** Leaves those tests out, so that a busy server isn't taken for a slow connection. */
export const alone = (es: Entry[], crowded: Crowded) => es.filter((e) => !crowded.has(e.at));

const KEY = "speedtest.crowded";
type Store = Pick<Storage, "getItem" | "setItem">;

/** Files and storage can hold anything. */
export const cleanCrowded = (from: unknown): number[] => (Array.isArray(from) ? from.filter((t) => Number.isSafeInteger(t) && t >= 0) : []);

/** Only of tests that are still here. */
export function loadCrowded(store: Store, history: Entry[]): Crowded {
  try {
    const here = new Set(history.map((e) => e.at));
    return new Set(cleanCrowded(JSON.parse(store.getItem(KEY) ?? "[]")).filter((t) => here.has(t)));
  } catch {
    return new Set();
  }
}
export function saveCrowded(store: Store, c: Crowded): void {
  store.setItem(KEY, JSON.stringify([...c]));
}
