import type { Entry } from "./record.ts";

/** Tests during which other people's tests ran on the server, by their time.
 * Kept apart from the history, because a tab still open with an older page would
 * drop saved tests it can't read. */
export type Crowded = ReadonlySet<number>;

/** Leaves those tests out, so that a busy server isn't taken for a slow connection. */
export const alone = (es: Entry[], crowded: Crowded) => es.filter((e) => !crowded.has(e.at));

/** Tests that may read low for reasons of their own: the page was in the background, or all
 * transfers had to share one connection. Kept like the crowded ones, each under its own name. */
export interface Unsure { hidden: Crowded; shared: Crowded }
export const SURE: Unsure = { hidden: new Set(), shared: new Set() };
export const isUnsure = (at: number, u: Unsure = SURE) => u.hidden.has(at) || u.shared.has(at);

/** Leaves those out too. If that leaves nothing, there is nothing better than them: repeated
 * tests often run in a background tab. */
export function surest(es: Entry[], u: Unsure = SURE): Entry[] {
  const sure = es.filter((e) => !isUnsure(e.at, u));
  return sure.length ? sure : es;
}

/** Both kinds apart, the sure ones first. To compare times, only tests of one kind will do. */
export const kinds = (es: Entry[], u: Unsure = SURE): Entry[][] => [es.filter((e) => !isUnsure(e.at, u)), es.filter((e) => isUnsure(e.at, u))];

/** Tests on mobile data, as the browser or the person said. They say nothing about the home's
 * plan, provider or Wi-Fi, so unlike those above they never stand in for better ones. */
export const atHome = (es: Entry[], mobile: Crowded = new Set()) => (mobile.size ? es.filter((e) => !mobile.has(e.at)) : es);

export type MarkName = "crowded" | "mobile" | keyof Unsure;
const KEY = (name: MarkName) => `speedtest.${name}`;
type Store = Pick<Storage, "getItem" | "setItem">;

/** Files and storage can hold anything. */
export const cleanCrowded = (from: unknown): number[] => (Array.isArray(from) ? from.filter((t) => Number.isSafeInteger(t) && t >= 0) : []);

/** Only of tests that are still here. */
export function loadCrowded(store: Store, history: Entry[], name: MarkName = "crowded"): Crowded {
  try {
    const here = new Set(history.map((e) => e.at));
    return new Set(cleanCrowded(JSON.parse(store.getItem(KEY(name)) ?? "[]")).filter((t) => here.has(t)));
  } catch {
    return new Set();
  }
}
export function saveCrowded(store: Store, c: Crowded, name: MarkName = "crowded"): void {
  store.setItem(KEY(name), JSON.stringify([...c]));
}
