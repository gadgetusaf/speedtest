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
  /** Time not watched: speed tests, sleep and waking up, and restarts of the site. */
  paused: number;
  drops: Drop[];
  /** A dropout that hasn't ended yet began here. */
  since?: number;
  /** The device itself had no network during that one. */
  offline?: boolean;
  /** When the person said "It just froze". */
  froze?: number[];
  /** What the events that didn't fit when this was saved came to. They were the earliest. */
  cut?: Cut;
}
/** Times are in ms. `own` are those dropouts when the device itself had no network. */
export interface Cut { dropouts: number; spikes: number; time: number; own: number; ownTime: number; worst: number }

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

/** Why silence doesn't count: the device woke, the site restarted, or the site answers
 * again and only the browser still holds new connections back. */
type Why = "sleep" | "restart" | "back";

/** Turns pings and silences into events. Knows nothing about networks, so it can be tested. */
export class DropLog {
  readonly watch: Watch;
  private recent: number[] = [];
  private sent = 0; // the ping we are waiting for, or 0
  private heard = 0; // last reply
  private ticked = 0;
  private offline = false;
  private woke = 0; // when silence stopped counting, until the first reply after it
  private until = 0; // from here on it counts again
  private why: Why = "sleep";
  private kept: { until: number; why: Why } | null = null; // the same, for after a pause
  private idled = 0; // in a pause, when it was last known to be awake
  private reachable = false; // the site answered a plain request since the last reply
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
    this.reachable = false;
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
    delete w.offline;
    return false;
  }
  /** Call often. Returns true if the device slept, which makes any silence meaningless. */
  tick(now: number, online: boolean): boolean {
    const w = this.watch;
    if (this.slept(now)) return true;
    this.ticked = w.end = now;
    if (this.woke) {
      if (now < this.until) return false;
      this.skip(0);
      this.sent = now; // still nothing, so from here on it counts
    }
    if (this.sent && !online) this.offline = true;
    if (this.sent && now - this.sent >= LOST) {
      w.since = this.began();
      if (this.offline) w.offline = true;
    }
    return false;
  }
  private slept(now: number): boolean {
    const gap = now - this.ticked;
    if (gap <= ASLEEP) return false;
    this.ticked = this.watch.end = now;
    this.skip(gap);
    this.excuse(now, "sleep");
    return true;
  }
  private excuse(now: number, why: Why, until = now + WAKING): void {
    this.woke = now;
    this.why = why;
    this.until = until;
    this.reachable = false;
  }
  /** The server said that it stops, as it does for an update. Silence until the next answer
   * isn't the connection's fault, unless it lasts as long as after sleep. Returns true if
   * the device slept, like tick(). */
  restarted(now: number): boolean {
    const w = this.watch;
    if (this.slept(now)) return true;
    this.ticked = w.end = now;
    if (this.woke) return false; // the time already runs
    // What was silent until now was a dropout.
    if (this.sent && now - this.sent >= LOST) w.since = this.began();
    this.skip(0);
    this.excuse(now, "restart");
    return false;
  }
  /** The site answered a plain request, so the silence is over, even if no connection is open
   * yet: Firefox holds new ones back for up to a minute after many were refused. Only once
   * until the next reply, or a network that lets no connection through would look fine.
   * Returns true if the device slept, like tick(). */
  reached(now: number): boolean {
    const w = this.watch;
    if (this.slept(now)) return true;
    this.ticked = w.end = now;
    if (this.reachable || (w.since === undefined && !this.woke)) return false;
    const why = this.woke ? this.why : "back";
    this.skip(0);
    this.excuse(now, why);
    this.reachable = true;
    return false;
  }
  /** A plain request sent at `asked` failed too, so the site is gone again. */
  unreached(now: number, asked: number): void {
    if (!this.woke || this.why !== "back" || asked < this.woke) return;
    this.until = now;
    this.reachable = false;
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
    return this.woke > 0 && this.why === "sleep";
  }
  /** The same after the site restarted. */
  get restarting(): boolean {
    return this.woke > 0 && this.why === "restart";
  }
  /** The same while the browser holds new connections back. */
  get back(): boolean {
    return this.woke > 0 && this.why === "back";
  }
  /** Time that wasn't watched. An open dropout ends where it was last seen. */
  skip(ms: number): void {
    const w = this.watch;
    if (w.since !== undefined) w.drops.push({ kind: "dropout", start: w.since, end: Math.max(w.since, w.end - ms), ...(this.offline && { offline: true }) });
    delete w.since;
    delete w.offline;
    w.paused += ms;
    if (this.woke) w.paused += Math.max(0, w.end - ms - this.woke);
    this.woke = 0;
    this.sent = this.heard = 0;
    this.excused = this.offline = false;
  }
  /** Nothing ticks until resume(). If the Wi-Fi or the site is still on its way back, it will be after that too. */
  pause(now: number): void {
    this.tick(now, true);
    this.kept = this.woke ? { until: this.until, why: this.why } : null;
    this.skip(0);
    this.reachable = false;
    this.idled = now;
  }
  /** Call often during a pause, to notice sleep. */
  idle(now: number): void {
    if (this.idled && now - this.idled > ASLEEP) this.kept = { until: now + WAKING, why: "sleep" };
    this.idled = now;
  }
  /** Back from a pause. */
  resume(now: number): void {
    const gap = now - this.ticked;
    this.ticked = this.watch.end = now;
    this.skip(gap);
    // From now and not from before the pause, or that time would be left out twice.
    if (this.kept && now < this.kept.until) this.excuse(now, this.kept.why, this.kept.until);
    this.kept = null;
    this.idled = 0;
  }
  /** The silence until now was no dropout. */
  forgive(): void {
    this.sent = 0;
    this.offline = false;
    delete this.watch.since;
    delete this.watch.offline;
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
export function cutOff({ since, offline, ...w }: Watch): Watch {
  return since === undefined ? w : { ...w, drops: [...w.drops, { kind: "dropout", start: since, end: Math.max(since, w.end), ...(offline && { offline }) }] };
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
  // Nobody knows any more what happened around those before the events that were kept.
  const first = w.cut && w.drops[0];
  const all = (w.froze ?? []).filter((at) => !first || at >= first.start);
  if (!all.length) return "";
  const hit = all.filter((at) => seenAt(w, at) || outages.some((o) => o.start <= at + AFTER && o.end >= at - LOOK)).length;
  return `${hit} of ${all.length} ${all.length === 1 ? "freeze" : "freezes"} matched trouble here.`;
}

const KEY = "speedtest.watches";
export const MAX_WATCHES = 20;
const MAX_DROPS = 300;
/** How much watching a crash may lose, if nothing happened in that time. */
const SAVE_EVERY = 30_000;
type Store = Pick<Storage, "getItem" | "setItem">;

const once = <T>(xs: T[], key: (x: T) => unknown) => [...new Map(xs.toReversed().map((x) => [key(x), x])).values()].reverse();

/** Only the latest events fit, so the others are added up. */
function trim(all: Drop[], had?: Cut): Pick<Watch, "drops" | "cut"> {
  const gone = all.slice(0, -MAX_DROPS);
  if (!gone.length) return { drops: all, ...(had && { cut: had }) };
  const cut = { ...(had ?? { dropouts: 0, spikes: 0, time: 0, own: 0, ownTime: 0, worst: 0 }) };
  for (const d of gone) {
    if (d.kind === "spike") {
      cut.spikes++;
      cut.worst = Math.max(cut.worst, d.worst ?? 0);
      continue;
    }
    cut.dropouts++;
    cut.time += d.end - d.start;
    if (!d.offline) continue;
    cut.own++;
    cut.ownTime += d.end - d.start;
  }
  return { drops: all.slice(-MAX_DROPS), cut };
}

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
    const c = w.cut;
    const sane = c && [c.dropouts, c.spikes, c.time, c.own, c.ownTime, c.worst].every(num) && c.dropouts + c.spikes > 0 && c.own <= c.dropouts && c.ownTime <= c.time;
    const had = sane ? { dropouts: c.dropouts, spikes: c.spikes, time: c.time, own: c.own, ownTime: c.ownTime, worst: c.worst } : undefined;
    return [{ start: w.start, end: w.end, pings: w.pings, usual: w.usual, paused: w.paused, ...trim(once(drops, (d) => d.start + d.kind), had), ...(froze.length && { froze }) }];
  });
  return once(watches, (w) => w.start);
}
/** As they are saved and backed up. A dropout that goes on is in there as far as it was seen,
 * as a phone may end the page at any time. The next save of that session replaces it. */
export const packWatches = (watches: Watch[]) => watches.slice(0, MAX_WATCHES).map(cutOff).map((w) => ({ ...w, ...trim(w.drops, w.cut) }));
/** Saving is slow and wakes other tabs, so a session under way is saved when something
 * happened in it, and otherwise only now and then. `saved` is how it was the last time. */
export const worthSaving = (saved: Watch | undefined, now: Watch): boolean =>
  saved?.start !== now.start || saved.drops.length !== now.drops.length || saved.froze?.at(-1) !== now.froze?.at(-1) || now.end - saved.end >= SAVE_EVERY;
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

/** How many events there were, also those that are no longer listed. Times are in ms. */
export function tally(ws: Watch[]): { dropouts: number; spikes: number; time: number; worst: number } {
  const all = { dropouts: 0, spikes: 0, time: 0, worst: 0 };
  for (const { drops, cut } of ws) {
    for (const d of drops) {
      if (d.kind === "spike") {
        all.spikes++;
        all.worst = Math.max(all.worst, d.worst ?? 0);
      } else {
        all.dropouts++;
        all.time += d.end - d.start;
      }
    }
    if (!cut) continue;
    all.dropouts += cut.dropouts;
    all.spikes += cut.spikes;
    all.time += cut.time;
    all.worst = Math.max(all.worst, cut.worst);
  }
  return all;
}
/** Says so if the earliest events of a saved session aren't listed. Older versions of this
 * page cut them without a word, so a full list is suspect. `when` writes a time. */
export function cutText(w: Watch, when: (at: number) => string): string {
  const first = w.drops[0];
  if (!first) return "";
  if (w.cut) return `Only the latest ${w.drops.length} of ${w.drops.length + w.cut.dropouts + w.cut.spikes} events are listed. The others were before ${when(first.start)}, and are counted above.`;
  return w.drops.length === MAX_DROPS ? `Only the latest ${MAX_DROPS} events are kept. There may have been more before ${when(first.start)}.` : "";
}

export function watchText(ws: Watch[]): string {
  const watched = ws.reduce((t, w) => t + Math.max(0, w.end - w.start - w.paused), 0);
  const all = tally(ws);
  const count = (n: number, one: string) => `${n || "no"} ${one}${n === 1 ? "" : "s"}`;
  return `Watched for ${lasted(watched)}: ${count(all.dropouts, "dropout")}${all.dropouts ? ` (${lasted(all.time)} in total)` : ""} and ${count(all.spikes, "lag spike")}.`;
}
