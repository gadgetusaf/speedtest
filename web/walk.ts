import { median } from "../engine/stats.ts";
import { lasted } from "./drops.ts";
import { tidyName } from "./record.ts";
import { cleanSignal, type Signal, strength } from "./signal.ts";

// A walk through the home with one small check every half second. On this kind
// of connection lost data is sent again, so bad Wi-Fi shows as slow replies and
// gaps. Knows nothing about networks or pages, so it can be tested. All in ms.

/** The most the server allows; see monitorPerSec in server/watch.go. */
export const EVERY = 500;
/** The first moments in a room belong to the way there. */
const SETTLE = 3000;
/** Less time than this in a room says too little. */
export const ENOUGH = 20_000;
/** This much above the usual reply is slow. */
const SLOW = 100;
/** A wait this long is a gap. */
export const GAP = 1000;
/** From this share of trouble on, a visit was bad. Our own judgment. */
const BAD = 0.1;

interface Wait { start: number; ms: number }
export interface Visit { room: string; start: number; waits: Wait[]; /** The latest that an iPhone shortcut read there. */ signal?: Signal }
export interface Way { from: string; to: string; ms: number }
export interface Walk {
  /** In order; the first is beside the router. */
  visits: Visit[];
  /** Gaps on the way from one room to another. */
  ways: Way[];
}
export const NEW_WALK: Walk = { visits: [], ways: [] };

export function enter(w: Walk, room: string, now: number): Walk {
  return w.visits.at(-1)?.room === room ? w : { ...w, visits: [...w.visits, { room, start: now, waits: [] }] };
}
/** Adds the signal to the room you are in. */
export const measured = (w: Walk, signal: Signal): Walk => ({ ...w, visits: w.visits.map((v, i) => (i === w.visits.length - 1 ? { ...v, signal } : v)) });
/** Adds a wait to the visit it was in. */
const add = (w: Walk, i: number, wait: Wait): Walk => ({ ...w, visits: w.visits.map((v, j) => (j === i ? { ...v, waits: [...v.waits, wait] } : v)) });

/** An answer came `now` to what was asked at `asked`, or there is still none. */
export function answer(w: Walk, asked: number, now: number): Walk {
  const settled = (i: number) => w.visits[i]!.start + (i ? SETTLE : 0);
  if (now - asked < GAP) {
    const at = w.visits.findLastIndex((v) => v.start <= asked);
    const moved = w.visits.at(-1)!.start > asked;
    return at < 0 || moved || asked < settled(at) ? w : add(w, at, { start: asked, ms: now - asked });
  }
  // A long one may span rooms. Each room gets the part that was clearly in it, so that
  // a room without any Wi-Fi isn't taken for a gap on the way. The rest was on the way.
  let way = 0;
  w.visits.forEach((v, i) => {
    const next = w.visits[i + 1]?.start ?? Infinity;
    const [from, to] = [Math.max(asked, v.start), Math.min(now, next)];
    if (to <= from) return;
    const start = Math.min(to, Math.max(from, settled(i)));
    way += start - from;
    const inside = to - start;
    const leaving = now > next && inside < 2 * SETTLE;
    if (i && !leaving && way >= GAP) w = { ...w, ways: [...w.ways, { from: w.visits[i - 1]!.room, to: v.room, ms: way }] };
    if (!leaving) way = 0;
    else way += inside;
    if (!leaving && inside >= GAP) w = add(w, i, { start, ms: inside });
  });
  return w;
}

const time = (waits: Wait[]) => waits.reduce((t, x) => t + Math.max(EVERY, x.ms), 0);
/** How long the latest visit to a room was checked, as each visit is judged by itself. Time out of sight has no checks. */
export const checked = (w: Walk, room: string) => time(w.visits.findLast((v) => v.room === room)?.waits ?? []);

export interface Room {
  room: string;
  /** ms checked. */
  time: number;
  usual: number;
  /** Share of replies that were slow. */
  slow: number;
  /** The longest wait, ms. */
  longest: number;
  trouble: number;
  /** For each visit that was long enough: was it bad? */
  bad: boolean[];
  /** From the latest visit that has one. */
  signal?: Signal;
}
/** Worst first. */
export function rooms(w: Walk): Room[] {
  const base = w.visits.find((v) => v.waits.length)?.waits ?? [];
  const usual = base.length ? median(base.map((x) => x.ms)) : 0;
  const isSlow = (x: Wait) => x.ms > usual + SLOW;
  /** Many slow replies, or few that took long. */
  const trouble = (waits: Wait[]) => (waits.length ? Math.max(waits.filter(isSlow).length / waits.length, time(waits.filter(isSlow)) / time(waits)) : 0);
  return [...new Set(w.visits.map((v) => v.room))].map((room): Room => {
    const visits = w.visits.filter((v) => v.room === room);
    const waits = visits.flatMap((v) => v.waits);
    const signal = visits.findLast((v) => v.signal)?.signal;
    return {
      room, time: time(waits), trouble: trouble(waits),
      usual: waits.length ? median(waits.map((x) => x.ms)) : 0,
      slow: waits.length ? waits.filter(isSlow).length / waits.length : 0,
      longest: Math.max(0, ...waits.map((x) => x.ms)),
      bad: visits.filter((v) => time(v.waits) >= ENOUGH).map((v) => trouble(v.waits) >= BAD),
      ...(signal && { signal }),
    };
  }).sort((a, b) => b.trouble - a.trouble || b.usual - a.usual);
}

export interface WalkVerdict { headline: string; notes: string[]; /** Rooms that are worth a speed test. */ worst?: string }
const list = (names: string[]) => names.map((n) => `“${n}”`).join(names.length > 2 ? ", " : " and ");

export function walkVerdict(w: Walk): WalkVerdict {
  const first = w.visits[0]?.room;
  const all = rooms(w).filter((r) => r.bad.length);
  const router = all.find((r) => r.room === first);
  const others = all.filter((r) => r.room !== first);
  if (!router || !others.length) return { headline: "Not enough yet.", notes: [`Stay at least ${ENOUGH / 1000} seconds beside the router, and then as long in each room.`] };
  if (router.bad.includes(true)) return {
    headline: "There was trouble even beside the router.",
    notes: ["So this can't tell the rooms apart. The router, your provider or this site may be the cause. Try again later, or let the drop monitor watch for a while."],
  };
  const sure = others.filter((r) => r.bad.length > 1 && !r.bad.includes(false));
  const once = others.filter((r) => r.bad.length === 1 && r.bad[0]);
  const mixed = others.filter((r) => r.bad.includes(true) && r.bad.includes(false));
  const notes: string[] = [];
  const how = (r: Room) => (r.signal?.rssi != null ? strength(r.signal.rssi) : null);
  const strong = [...sure, ...once].filter((r) => how(r) === "strong");
  const weak = others.filter((r) => how(r) === "weak");
  if (sure.length) notes.push(`Every visit there had slow replies or gaps, and beside the router there were none.${sure.every((r) => strong.includes(r)) ? "" : ` Try moving the router closer or into the open, or add a mesh unit or access point near ${sure.some((r) => strong.includes(r)) ? list(sure.filter((r) => !strong.includes(r)).map((r) => r.room)) : "there"}.`}`);
  if (strong.length) notes.push(`The signal in ${list(strong.map((r) => r.room))} was strong, which points away from distance. Suspect a crowded channel, this device or the router.`);
  if (weak.length) notes.push(`The signal in ${list(weak.map((r) => r.room))} was weak, usually from distance or thick walls. Speeds suffer there.`);
  if (once.length) notes.push(`To be sure, walk again and visit ${list(once.map((r) => r.room))} twice${once.length > 1 ? " each" : ""} in that walk, with another room in between. A short problem on the internet looks the same as bad Wi-Fi, so one visit isn't proof.`);
  if (mixed.length) notes.push(`${list(mixed.map((r) => r.room))} had trouble on one visit but not on another, so that may have been the internet.`);
  if (w.ways.length) notes.push("Gaps on the way between rooms can come from changing to another mesh unit or access point.");
  if (!sure.length && !once.length && !mixed.length) notes.push("Replies came quickly everywhere you stayed long enough. This says nothing about speed.");
  const worst = (sure[0] ?? once[0])?.room;
  return {
    headline: sure.length ? `The Wi-Fi is bad in ${list(sure.map((r) => r.room))}.` : once.length ? `${list(once.map((r) => r.room))} may have bad Wi-Fi.` : "No bad spot found.",
    notes, ...(worst !== undefined && { worst }),
  };
}

export function repliesText(r: Room): string {
  if (!r.time) return "Not checked";
  if (!r.slow) return `Steady, ${Math.max(1, Math.round(r.usual))} ms`;
  const n = Math.round(1 / r.slow);
  return n > 1 ? `1 in ${n} slow` : "Most were slow";
}
export const gapText = (r: Room) => (r.longest >= GAP ? lasted(r.longest) : "–");

// The walk is kept for a while: reading the signal on an iPhone can open the page
// in a new tab, and phones drop pages from memory.

export { WALK_KEY } from "./codes.ts";
/** How long after the last change. */
export const KEEP = 3_600_000;
const MOST_VISITS = 1000;
const MOST_WAITS = 20_000;

export interface KeptWalk {
  /** The page that walks, or did. Another that takes over puts its own here. */
  owner: string;
  /** Still under way. */
  on: boolean;
  /** When it was saved, and when the walk began. */
  at: number;
  began: number;
  walk: Walk;
}
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 8.64e15;
const isWait = (v: unknown): v is number => isTime(v) && v <= KEEP;

/** Waits are kept short, as there can be thousands. */
export function packWalk(k: KeptWalk): string {
  const visits = k.walk.visits.map(({ waits, ...v }) => ({ ...v, waits: waits.map((x) => [Math.round(x.start - v.start), Math.round(x.ms)]) }));
  return JSON.stringify({ ...k, walk: { visits, ways: k.walk.ways } });
}
/** Null if there is none, it is too old, or anything in it is damaged. */
export function unpackWalk(text: string | null, now: number): KeptWalk | null {
  try {
    const k = JSON.parse(text ?? "null") as KeptWalk | null;
    if (typeof k?.owner !== "string" || typeof k.on !== "boolean" || !isTime(k.at) || !isTime(k.began) || Math.abs(now - k.at) > KEEP) return null;
    const raw = k.walk as unknown as { visits: { room: unknown; start: unknown; waits: unknown[][]; signal?: unknown }[]; ways: Record<keyof Way, unknown>[] };
    if (!raw.visits.length || raw.visits.length > MOST_VISITS || raw.ways.length > MOST_VISITS) return null;
    let last = 0;
    let count = 0;
    const visits = raw.visits.map(({ room, start, waits, signal }): Visit => {
      const name = typeof room === "string" ? tidyName(room) : "";
      if (!name || !isTime(start) || start < last || (count += waits.length) > MOST_WAITS) throw new Error();
      last = start;
      const read = cleanSignal(signal);
      return { room: name, start, ...(read && { signal: read }), waits: waits.map(([from, ms]) => {
        if (!isWait(from) || !isWait(ms)) throw new Error();
        last = Math.max(last, start + from);
        return { start: start + from, ms };
      }) };
    });
    const ways = raw.ways.map((w): Way => {
      const [from, to] = [w.from, w.to].map((n) => (typeof n === "string" ? tidyName(n) : ""));
      if (!from || !to || !isWait(w.ms)) throw new Error();
      return { from, to, ms: w.ms };
    });
    // If the clock was set back since, new checks would seem older than the last room.
    const ahead = Math.max(0, last - now);
    const back = (v: Visit): Visit => ({ ...v, start: v.start - ahead, waits: v.waits.map((x) => ({ ...x, start: x.start - ahead })) });
    return { owner: k.owner, on: k.on, at: k.at, began: Math.min(k.began - ahead, now), walk: { visits: ahead ? visits.map(back) : visits, ways } };
  } catch {
    return null;
  }
}
