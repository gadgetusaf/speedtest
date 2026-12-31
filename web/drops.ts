import { median } from "../engine/stats.ts";

/** How often to ping, and when silence means trouble. All in ms. */
export const EVERY = 2000;
/** A reply this late is a dropout, not lag. */
const LOST = 1000;
/** This much above the usual ping is a lag spike. */
const SPIKE = 100;
/** Spikes closer together than this are one event. */
const JOIN = 10_000;
/** A longer gap in our own clock means the device slept or the page was frozen. */
const ASLEEP = 10_000;
/** After waking, Wi-Fi needs a moment to reconnect. Silence until then says nothing,
 * unless it lasts longer than this. */
const WAKING = 60_000;

export interface Drop {
  kind: "dropout" | "spike";
  /** ms since 1970. */
  start: number;
  end: number;
  /** Highest ping in a spike, ms. */
  worst?: number;
  /** The device itself said it had no network. */
  offline?: boolean;
}
export interface Watch {
  start: number;
  end: number;
  pings: number;
  /** Usual ping, ms; 0 until there is one. */
  usual: number;
  /** Time not watched: speed tests, sleep and waking up. */
  paused: number;
  drops: Drop[];
  /** A dropout that hasn't ended yet began here. */
  since?: number;
  /** When the person said "It just froze". */
  froze?: number[];
}

/** The device's clock, but one that is set back goes on from where it was. */
export function steady(): () => number {
  let last = 0;
  let behind = 0;
  return () => {
    const now = Date.now();
    behind = Math.max(behind, last - now);
    return (last = now + behind);
  };
}

/** Turns pings and silences into events. Knows nothing about networks, so it can be tested. */
export class DropLog {
  readonly watch: Watch;
  private recent: number[] = [];
  private sent = 0; // the ping we are waiting for, or 0
  private heard = 0; // last reply
  private ticked = 0;
  private offline = false;
  private woke = 0; // when the device woke, until the first reply after it
  private excused = false; // a question is asked anew only once

  constructor(now: number) {
    this.watch = { start: now, end: now, pings: 0, usual: 0, paused: 0, drops: [] };
    this.ticked = now;
  }
  /** A ping left. Later ones while waiting are only new attempts at the same question. */
  ping(now: number): void {
    if (!this.sent) this.sent = now;
  }
  /** Call first when this code itself was held up for a while, but not as long as in sleep.
   * An answer may have been waiting all that time, so the wait starts again. Only once
   * for each question, or timers that are always late would hide every dropout. */
  heldUp(now: number): void {
    if (!this.sent || this.excused || this.ticked - this.sent >= LOST) return;
    this.excused = true;
    this.sent = now;
  }
  /** Any reply proves the connection works, unless it waited while the device slept: then
   * this returns true, like tick(). `rtt` is of the ping that was answered,
   * or null if nobody knows. */
  reply(now: number, rtt: number | null): boolean {
    const w = this.watch;
    if (!this.sent) return false;
    if (this.slept(now)) return true;
    if (this.woke) {
      w.end = now;
      this.skip(0);
      this.heard = now;
      return false;
    }
    const waited = now - this.sent;
    w.pings++;
    if (waited >= LOST) {
      w.drops.push({ kind: "dropout", start: this.began(), end: now, ...(this.offline && { offline: true }) });
    } else if (rtt !== null) {
      const last = w.drops.at(-1);
      if (this.recent.length >= 5 && rtt > w.usual + SPIKE) {
        if (last?.kind === "spike" && now - last.end < JOIN) {
          last.end = now;
          last.worst = Math.max(last.worst!, rtt);
        } else w.drops.push({ kind: "spike", start: this.sent, end: now, worst: rtt });
      }
      this.recent = [...this.recent.slice(-59), rtt];
      w.usual = median(this.recent);
    }
    this.sent = 0;
    this.excused = false;
    this.heard = now;
    this.offline = false;
    delete w.since;
    return false;
  }
  /** Call often. Returns true if the device slept, which makes any silence meaningless. */
  tick(now: number, online: boolean): boolean {
    const w = this.watch;
    if (this.slept(now)) return true;
    this.ticked = w.end = now;
    if (this.woke) {
      if (now - this.woke < WAKING) return false;
      this.skip(0);
      this.sent = now; // still nothing, so from here on it counts
    }
    if (this.sent && !online) this.offline = true;
    if (this.sent && now - this.sent >= LOST) w.since = this.began();
    return false;
  }
  private slept(now: number): boolean {
    const gap = now - this.ticked;
    if (gap <= ASLEEP) return false;
    this.ticked = this.watch.end = now;
    this.skip(gap);
    this.woke = now;
    return true;
  }
  /** The person pressed "It just froze". Two quick presses are one. */
  froze(now: number): void {
    const all = this.watch.froze ?? [];
    if (all.length && now - all.at(-1)! < TWICE) return;
    this.watch.froze = [...all, now].slice(-MAX_FROZE);
  }
  get waiting(): number {
    return this.sent;
  }
  /** Awake again, but nothing has answered since, which doesn't count yet. */
  get waking(): boolean {
    return this.woke > 0;
  }
  /** Time that wasn't watched. An open dropout ends where it was last seen. */
  skip(ms: number): void {
    const w = this.watch;
    if (w.since !== undefined) w.drops.push({ kind: "dropout", start: w.since, end: Math.max(w.since, w.end - ms), ...(this.offline && { offline: true }) });
    delete w.since;
    w.paused += ms;
    if (this.woke) w.paused += Math.max(0, w.end - ms - this.woke);
    this.woke = 0;
    this.sent = this.heard = 0;
    this.excused = this.offline = false;
  }
  /** Back from a pause, during which nothing ticked. */
  resume(now: number): void {
    const gap = now - this.ticked;
    this.ticked = this.watch.end = now;
    this.skip(gap);
  }
  stop(now: number): void {
    this.watch.end = this.ticked = now;
    this.skip(0);
  }
  /** It broke somewhere between the last reply and the first lost ping. */
  private began(): number {
    return this.heard ? Math.round((this.heard + this.sent) / 2) : this.sent;
  }
}

/** With the dropout that is still going on as one that ended here, for when watching
 * is cut off. Left out, those hours would look like good ones. */
export function cutOff({ since, ...w }: Watch): Watch {
  return since === undefined ? w : { ...w, drops: [...w.drops, { kind: "dropout", start: since, end: Math.max(since, w.end) }] };
}

/** A freeze is matched with trouble up to this long before it. */
const LOOK = 120_000;
/** People press while it is still frozen, so a check under way counts too. */
export const AFTER = 3000;
const TWICE = 10_000;
const MAX_FROZE = 100;

/** The trouble nearest to a freeze: "now" if there is still no answer, null if none was seen. */
export function seenAt(w: Watch, at: number): Drop | "now" | null {
  if (w.since !== undefined && w.since <= at + AFTER) return "now";
  const ago = (d: Drop) => Math.max(0, at - d.end);
  const near = w.drops.filter((d) => d.start <= at + AFTER && d.end >= at - LOOK);
  return near.sort((a, b) => ago(a) - ago(b) || +(a.kind === "spike") - +(b.kind === "spike"))[0] ?? null;
}
export function frozeText(w: Watch, at: number): string {
  const d = seenAt(w, at);
  if (d === "now") return "There is no answer right now.";
  if (!d) return "No trouble seen here. It may have been the other side, the app, or something too short to see.";
  const when = at - d.end < 1500 ? "just then" : `${lasted(at - d.end)} before`;
  return d.kind === "dropout" ? `Your connection here dropped for ${lasted(d.end - d.start)}, ${when}.` : `Your ping jumped to ${Math.round(d.worst!)} ms, ${when}.`;
}
/** "3 of 5 freezes matched trouble here." `outages` are what the problem finder saw. */
export function frozeCount(w: Watch, outages: { start: number; end: number }[] = []): string {
  const all = w.froze ?? [];
  if (!all.length) return "";
  const hit = all.filter((at) => seenAt(w, at) || outages.some((o) => o.start <= at + AFTER && o.end >= at - LOOK)).length;
  return `${hit} of ${all.length} ${all.length === 1 ? "freeze" : "freezes"} matched trouble here.`;
}

const KEY = "speedtest.watches";
const MAX_WATCHES = 20;
const MAX_DROPS = 300;
type Store = Pick<Storage, "getItem" | "setItem">;

const once = <T>(xs: T[], key: (x: T) => unknown) => [...new Map(xs.toReversed().map((x) => [key(x), x])).values()].reverse();

/** Files and storage can hold anything, so only what makes sense is copied. */
export function cleanWatches(from: unknown): Watch[] {
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 8.64e15;
  if (!Array.isArray(from)) return [];
  const watches = (from as Watch[]).flatMap((w) => {
    if (![w?.start, w?.end, w?.pings, w?.usual, w?.paused].every(num) || w.end < w.start || !Array.isArray(w.drops)) return [];
    const drops = w.drops.flatMap((d): Drop[] => {
      if (!num(d?.start) || !num(d.end) || d.end < d.start) return [];
      if (d.kind === "spike") return num(d.worst) ? [{ kind: d.kind, start: d.start, end: d.end, worst: d.worst }] : [];
      return d.kind === "dropout" ? [{ kind: d.kind, start: d.start, end: d.end, ...(d.offline === true && { offline: true }) }] : [];
    });
    const froze = Array.isArray(w.froze) ? w.froze.filter((t) => num(t) && t >= w.start && t <= w.end + ASLEEP).slice(-MAX_FROZE) : [];
    return [{ start: w.start, end: w.end, pings: w.pings, usual: w.usual, paused: w.paused, drops: once(drops, (d) => d.start + d.kind).slice(-MAX_DROPS), ...(froze.length && { froze }) }];
  });
  return once(watches, (w) => w.start);
}
/** As they are saved and backed up. */
export const packWatches = (watches: Watch[]) => watches.slice(0, MAX_WATCHES).map(({ since: _, ...w }) => ({ ...w, drops: w.drops.slice(-MAX_DROPS) }));
/** Adds those that aren't here yet, as far as they fit. Newest first. */
export function addWatches(mine: Watch[], more: Watch[]): Watch[] {
  const here = new Set(mine.map((w) => w.start));
  const fresh = more.filter((w) => !here.has(w.start)).sort((a, b) => b.start - a.start).slice(0, Math.max(0, MAX_WATCHES - mine.length));
  return [...mine, ...fresh].sort((a, b) => b.start - a.start);
}

export function loadWatches(store: Store): Watch[] {
  try {
    return cleanWatches(JSON.parse(store.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}
export function saveWatches(store: Store, watches: Watch[]): void {
  store.setItem(KEY, JSON.stringify(packWatches(watches)));
}

/** 3 s, 1 min 5 s, 2 h 10 min, 3 days 4 h. */
export function lasted(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h >= 48) return h % 24 ? `${Math.floor(h / 24)} days ${h % 24} h` : `${h / 24} days`;
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export const dropouts = (ws: Watch[]) => ws.flatMap((w) => w.drops.filter((d) => d.kind === "dropout"));

export function watchText(ws: Watch[]): string {
  const watched = ws.reduce((t, w) => t + Math.max(0, w.end - w.start - w.paused), 0);
  const out = dropouts(ws);
  const spikes = ws.reduce((n, w) => n + w.drops.length, 0) - out.length;
  const count = (n: number, one: string) => `${n || "no"} ${one}${n === 1 ? "" : "s"}`;
  const total = out.reduce((t, d) => t + d.end - d.start, 0);
  return `Watched for ${lasted(watched)}: ${count(out.length, "dropout")}${out.length ? ` (${lasted(total)} in total)` : ""} and ${count(spikes, "lag spike")}.`;
}
