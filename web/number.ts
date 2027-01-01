import type { Entry } from "./record.ts";

/** Numbers of the records that the site's owner keeps of these tests, by the test's time. They only
 * say which record is meant, and open nothing. Kept apart from the history, for the same
 * reason as in crowded.ts, and so that links, pictures and files for others never have them. */
export type Numbers = ReadonlyMap<number, string>;

export const NUMBERS_KEY = "speedtest.records";
type Store = Pick<Storage, "getItem" | "setItem">;

/** Files and storage can hold anything. */
export function cleanNumbers(from: unknown): Numbers {
  if (typeof from !== "object" || from === null) return new Map();
  return new Map(Object.entries(from).flatMap(([at, n]) => (/^\d{1,16}$/.test(at) && typeof n === "string" && /^[A-Z2-7]{26}$/.test(n) ? [[+at, n] as const] : [])));
}
/** Those of the tests that are here. */
export function numbersOf(numbers: Numbers, entries: Entry[]): Numbers {
  const here = new Set(entries.map((e) => e.at));
  return new Map([...numbers].filter(([at]) => here.has(at)));
}

export function loadNumbers(store: Store): Numbers {
  try {
    return cleanNumbers(JSON.parse(store.getItem(NUMBERS_KEY) ?? "null"));
  } catch {
    return new Map();
  }
}
export function saveNumbers(store: Store, numbers: Numbers): void {
  store.setItem(NUMBERS_KEY, JSON.stringify(Object.fromEntries(numbers)));
}

const here = () => globalThis.location?.origin ?? "";
/** For a backup. Another site has other records, so this one's address goes with them. */
export const packNumbers = (numbers: Numbers) => ({ site: here(), numbers: Object.fromEntries(numbers) });
export function unpackNumbers(from: unknown): Numbers {
  const file = from as { site?: unknown; numbers?: unknown } | null | undefined;
  return file?.site === here() ? cleanNumbers(file.numbers) : new Map();
}
