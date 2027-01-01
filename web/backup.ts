import { decode, encode, type Entry, MAX_ENTRIES } from "./record.ts";
import { cleanCrowded, type Crowded, SURE, type Unsure } from "./crowded.ts";
import { addWatches, cleanWatches, packWatches, type Watch } from "./drops.ts";
import { type Found, merge, packFound, unpackFound } from "./finder.ts";
import { type Numbers, numbersOf, packNumbers, unpackNumbers } from "./number.ts";
import { cleanPlan, type Plan } from "./plan.ts";

/** Far more than a full history needs; anything bigger isn't one of ours. */
export const MAX_FILE = 5_000_000;

/** Everything this browser has saved. */
export interface Saved {
  entries: Entry[];
  plan: Plan;
  crowded: Crowded;
  /** Left out if there are none. */
  unsure?: Unsure;
  /** Tests on mobile data. Left out if there are none. */
  mobile?: Crowded;
  watches: Watch[];
  found: Found | null;
  /** Of the site's records of these tests. Left out if there are none. */
  numbers?: Numbers;
}

const KINDS = ["hidden", "shared"] as const;
/** Only those there are, so that most files stay as they were. */
const marksOf = (entries: Entry[], u: Unsure) =>
  Object.fromEntries(KINDS.flatMap((k) => { const ats = entries.flatMap((e) => (u[k].has(e.at) ? e.at : [])); return ats.length ? [[k, ats]] : []; }));

/** Without spaces between, as a full one with them would be over MAX_FILE, and couldn't be restored. */
export const toBackup = ({ entries, plan, crowded, unsure = SURE, mobile = new Set(), watches, found, numbers = new Map() }: Saved): string => {
  const mine = numbersOf(numbers, entries);
  const away = entries.flatMap((e) => (mobile.has(e.at) ? e.at : []));
  return JSON.stringify({
    app: "speedtest", version: 1, plan,
    crowded: entries.flatMap((e) => (crowded.has(e.at) ? e.at : [])),
    ...marksOf(entries, unsure),
    ...(away.length > 0 && { mobile: away }), // older pages pass over it
    watches: packWatches(watches),
    ...(found && { finder: packFound(found) }),
    ...(mine.size > 0 && { records: packNumbers(mine) }), // older pages pass over it
    tests: entries.map((e) => encode(e, true)),
  });
};

export interface Restored {
  entries: Entry[];
  /** From the file; zeros if it had none. */
  plan: Plan;
  /** Tests in the file that others may have slowed. */
  crowded: number[];
  /** Those that a background tab or a shared connection may have. */
  hidden: number[];
  shared: number[];
  /** Those on mobile data. Left out if there are none. */
  mobile?: number[];
  /** Drop monitor sessions and problem finder results in the file. */
  watches: Watch[];
  found: Found | null;
  /** Left out if it has none of this site. */
  numbers?: Numbers;
  /** Tests. */
  added: number;
  known: number;
  unreadable: number;
  /** Didn't fit. */
  dropped: number;
}

/** Adds a backup's tests to `mine`, which always wins, and names to those without one. Null if it isn't a backup. */
export function restore(text: string, mine: Entry[]): Restored | null {
  let file: Partial<Record<"app" | "version" | "plan" | "crowded" | "hidden" | "shared" | "mobile" | "watches" | "finder" | "records" | "tests", unknown>> | null;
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
  /** For tests here without one. */
  const names = new Map<number, string>();
  const nameless = new Set(mine.flatMap((e) => (e.name ? [] : e.at)));
  for (const t of file.tests as unknown[]) {
    const e = typeof t === "string" ? decode(t) : null;
    if (!e) unreadable++;
    else if (have.has(e.at)) {
      known++;
      if (e.name && nameless.has(e.at) && !names.has(e.at)) names.set(e.at, e.name);
    } else {
      have.add(e.at);
      fresh.push(e);
    }
  }
  const finder = unpackFound(file.finder);
  const numbers = unpackNumbers(file.records);
  const mobile = cleanCrowded(file.mobile);
  const newest = (es: Entry[]) => es.sort((a, b) => b.at - a.at);
  // Older tests in the file never push out ones that are already here.
  const fits = newest(fresh).slice(0, Math.max(0, MAX_ENTRIES - mine.length));
  return {
    entries: newest([...mine.map((e) => (names.has(e.at) ? { ...e, name: names.get(e.at)! } : e)), ...fits]), plan: cleanPlan(file.plan), crowded: cleanCrowded(file.crowded), hidden: cleanCrowded(file.hidden), shared: cleanCrowded(file.shared), ...(mobile.length > 0 && { mobile }),
    watches: cleanWatches(file.watches), found: finder?.hours.length || finder?.outages.length ? finder : null,
    ...(numbers.size > 0 && { numbers }),
    added: fits.length, known, unreadable, dropped: fresh.length - fits.length,
  };
}

const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
const list = (xs: string[]) => (xs.length < 2 ? xs.join() : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** `news` and `left` are from `combine`. */
export function restoredText(r: Restored | null, news: string[], added = true, left: string[] = []): string {
  if (!r) return "That file isn't a backup from this site, or it's damaged. Nothing was changed.";
  const tests = (n: number) => count(n, "test");
  return [
    news.length ? `${added ? "Added" : "Ready to add:"} ${list(news)}.` : "Nothing new to add.",
    r.known && `${tests(r.known)} ${r.known === 1 ? "is" : "are"} already here.`,
    r.unreadable && `${tests(r.unreadable)} couldn't be read.`,
    r.dropped && `${tests(r.dropped)} didn't fit: this page keeps up to ${MAX_ENTRIES.toLocaleString("en-US")}.`,
    ...left,
  ].filter(Boolean).join(" ");
}

/** Tests that had no name in `before` and have one in `after`. */
function namedSince(before: Entry[], after: Entry[]): Map<number, string> {
  const nameless = new Set(before.flatMap((e) => (e.name ? [] : e.at)));
  return new Map(after.flatMap((e) => (e.name && nameless.has(e.at) ? [[e.at, e.name] as const] : [])));
}

/** Adds a backup to what is here, which always wins. Names what is new, and says what was `left` out. */
export function combine(have: Saved, r: Restored): { next: Saved; news: string[]; left: string[] } {
  const { unsure = SURE } = have;
  const mine = new Set(have.entries.map((e) => e.at));
  const fresh = new Set(r.entries.map((e) => e.at).filter((t) => !mine.has(t)));
  const watches = addWatches(have.watches, r.watches);
  // Another finder's results would replace these, so they are only taken if there are none.
  const joins = r.found && (!have.found || have.found.id === r.found.id);
  const merged = joins ? merge(have.found, r.found!) : have.found;
  const found = joins && have.found && JSON.stringify(merged) === JSON.stringify(have.found) ? have.found : merged;
  // A plan entered here is newer than one in a file.
  const planned = !have.plan.download && !have.plan.upload && (r.plan.download > 0 || r.plan.upload > 0);
  const marks = (old: Crowded, more: number[]) => new Set([...old, ...more.filter((t) => fresh.has(t))]);
  const n = watches.length - have.watches.length;
  const numbers = new Map([...(have.numbers ?? []), ...[...(r.numbers ?? [])].filter(([at]) => fresh.has(at))]);
  const named = namedSince(have.entries, r.entries).size;
  const here = new Set(have.watches.map((w) => w.start));
  const over = r.watches.filter((w) => !here.has(w.start)).length - n;
  return {
    next: { entries: r.entries, plan: planned ? r.plan : have.plan, crowded: marks(have.crowded, r.crowded), ...((have.unsure || r.hidden.length + r.shared.length > 0) && { unsure: { hidden: marks(unsure.hidden, r.hidden), shared: marks(unsure.shared, r.shared) } }), ...((have.mobile || r.mobile) && { mobile: marks(have.mobile ?? new Set(), r.mobile ?? []) }), watches, found, ...(numbers.size > 0 && { numbers }) },
    news: [
      r.added && count(r.added, "test"), named && `${named === 1 ? "a name" : "names"} for ${count(named, "test")}`, n && count(n, "drop monitor session"), found !== have.found && "problem finder results", planned && "plan speeds",
    ].filter((s) => typeof s === "string"),
    left: [
      over > 0 && `${count(over, "drop monitor session")} didn't fit.`,
      r.found && !joins && "Its problem finder results weren't added, because the ones here are from another finder.",
    ].filter((s) => typeof s === "string"),
  };
}

/** Takes back what `combine` added to `before`, and nothing that came or was changed since. */
export function takeBack(now: Saved, before: Saved, next: Saved): Saved {
  const added = <T>(key: (x: T) => number, a: T[], b: T[]) => {
    const old = new Set(a.map(key));
    return new Set(b.map(key).filter((k) => !old.has(k)));
  };
  const marks = (now: Crowded, before: Crowded, next: Crowded) => new Set([...now].filter((t) => before.has(t) || !next.has(t)));
  const undo = (k: keyof Unsure) => marks((now.unsure ?? SURE)[k], (before.unsure ?? SURE)[k], (next.unsure ?? SURE)[k]);
  const tests = added((e) => e.at, before.entries, next.entries);
  const names = namedSince(before.entries, next.entries);
  const numbers = new Map([...(now.numbers ?? [])].filter(([at]) => !tests.has(at)));
  const watches = added((w) => w.start, before.watches, next.watches);
  return {
    entries: now.entries.filter((e) => !tests.has(e.at)).map((e) => (e.name && names.get(e.at) === e.name ? { at: e.at, result: e.result } : e)),
    plan: now.plan.download === next.plan.download && now.plan.upload === next.plan.upload ? before.plan : now.plan,
    crowded: marks(now.crowded, before.crowded, next.crowded),
    ...(now.unsure && { unsure: { hidden: undo("hidden"), shared: undo("shared") } }),
    ...(now.mobile && { mobile: marks(now.mobile, before.mobile ?? new Set(), next.mobile ?? new Set()) }),
    watches: now.watches.filter((w) => !watches.has(w.start)),
    found: now.found === next.found ? before.found : now.found,
    ...(numbers.size > 0 && { numbers }),
  };
}
