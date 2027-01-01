import { groupBy } from "../engine/compat.ts";
import { FailedError, LoadError, RefusedError, type Result } from "../engine/index.ts";

export const CHOICES = [15, 30, 60];
/** Forgotten tabs shouldn't use data forever. */
export const HOURS = 12;

/** The most a test moves, in GB: 10.5 s each way, warm-up included. Steady ones end sooner. */
export const testGB = (r: Result) => ((r.download + r.upload) * 10.5) / 8 / 1000;

export function gb(n: number): string {
  return n < 0.01 ? "under 10 MB" : n < 0.995 ? `${Math.round(n * 100) * 10} MB` : `${n < 10 ? n.toFixed(1) : Math.round(n)} GB`;
}

/** "about 1.2 GB", or "under 10 MB", which needs no "about". */
export const about = (n: number) => (n < 0.01 ? gb(n) : `about ${gb(n)}`);

/** "up to 1.2 GB", likewise. */
export const upTo = (n: number) => (n < 0.01 ? gb(n) : `up to ${gb(n)}`);

export function dataText(r: Result, minutes: number): string {
  const each = testGB(r);
  return `At your last speeds, that's ${upTo(each)} a test, or ${gb((each * HOURS * 60) / minutes)} over ${HOURS} hours.`;
}

/** A test of a series that couldn't run. */
export interface Missed {
  why: string;
  /** Seconds until the server expects to have room, if it was only busy. */
  wait?: number;
}
/** Why a test of a series didn't finish, in a few words. `online` is what the device says. */
export function missed(e: unknown, online: boolean): Missed {
  if (e instanceof RefusedError) {
    const { reason, retryAfter } = e.refusal;
    switch (reason) {
      case "busy": return { why: "the server was busy", wait: retryAfter };
      case "client_busy": return { why: "your network was already running tests here", wait: retryAfter };
      case "hourly": return { why: "your network had run a lot of tests" };
      case "daily": return { why: "this site had reached its data limit for the day" };
      case "client_daily": return { why: "your network had used its share of this site's data for the day" };
      case "blocked": return { why: "this site doesn't accept tests from your network" };
      default: return { why: "the server couldn't run a test" };
    }
  }
  const failure = e instanceof FailedError ? e.failure : undefined;
  return {
    why: failure === "site" ? "this site answered with an error"
      : !online ? "this device was offline"
      : e instanceof LoadError ? "the page couldn't load the test"
      : failure === "stall" ? "the connection stopped moving data"
      : failure === "reach" || e instanceof TypeError ? "this site couldn't be reached"
      : "the test broke off",
  };
}

/** "Couldn't run at 3:00 AM and 4:00 AM: this device was offline." One sentence for each reason. */
export function missedText(all: { at: number; why: string }[], time: (at: number) => string): string {
  const times = groupBy(all, (m) => m.why);
  return [...times].map(([why, ms]) => {
    const at = ms.map((m) => time(m.at));
    return `Couldn't run at ${at.length < 2 ? at.join() : `${at.slice(0, -1).join(", ")} and ${at.at(-1)}`}: ${why}.`;
  }).join(" ");
}

/** When to ask again after a refusal, or 0 to wait for the next turn: only once for each
 * turn, and only if that is sooner. A little later each, or all who were refused come back
 * at the same moment. */
export const askAgain = (m: Missed, again: boolean, now: number, next: number, random = Math.random()): number => {
  const at = now + ((m.wait ?? Infinity) + random * 10) * 1000;
  return !again && at < next ? at : 0;
};
