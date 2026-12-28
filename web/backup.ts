import { decode, encode, type Entry, MAX_ENTRIES } from "./record.ts";
import { cleanPlan, type Plan } from "./plan.ts";

/** Far more than a full history needs; anything bigger isn't one of ours. */
export const MAX_FILE = 1_000_000;

export const toBackup = (entries: Entry[], plan: Plan): string =>
  JSON.stringify({ app: "speedtest", version: 1, plan, tests: entries.map((e) => encode(e, true)) }, null, 1);

export interface Restored {
  entries: Entry[];
  /** From the file; zeros if it had none. */
  plan: Plan;
  added: number;
  known: number;
  unreadable: number;
  /** Didn't fit. */
  dropped: number;
}

/** Adds a backup's tests to `mine`, which always wins. Null if it isn't a backup. */
export function restore(text: string, mine: Entry[]): Restored | null {
  let file: { app?: unknown; version?: unknown; plan?: unknown; tests?: unknown } | null;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file?.app !== "speedtest" || file.version !== 1 || !Array.isArray(file.tests)) return null;
  const have = new Set(mine.map((e) => e.at));
  const fresh: Entry[] = [];
  let known = 0;
  let unreadable = 0;
  for (const t of file.tests as unknown[]) {
    const e = typeof t === "string" ? decode(t) : null;
    if (!e) unreadable++;
    else if (have.has(e.at)) known++;
    else {
      have.add(e.at);
      fresh.push(e);
    }
  }
  const newest = (es: Entry[]) => es.sort((a, b) => b.at - a.at);
  // Older tests in the file never push out ones that are already here.
  const fits = newest(fresh).slice(0, Math.max(0, MAX_ENTRIES - mine.length));
  return { entries: newest([...mine, ...fits]), plan: cleanPlan(file.plan), added: fits.length, known, unreadable, dropped: fresh.length - fits.length };
}

export function restoredText(r: Restored | null): string {
  if (!r) return "That file isn't a backup from this site, or it's damaged. Nothing was changed.";
  const tests = (n: number) => `${n} ${n === 1 ? "test" : "tests"}`;
  return [
    r.added ? `Added ${tests(r.added)}.` : "No new tests to add.",
    r.known && `${tests(r.known)} ${r.known === 1 ? "was" : "were"} already here.`,
    r.unreadable && `${tests(r.unreadable)} couldn't be read.`,
    r.dropped && `${tests(r.dropped)} didn't fit: this page keeps up to ${MAX_ENTRIES}.`,
  ].filter(Boolean).join(" ");
}
