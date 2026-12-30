import type { Result } from "../engine/index.ts";

export const CHOICES = [15, 30, 60];
/** Forgotten tabs shouldn't use data forever. */
export const HOURS = 12;

/** Roughly what a test moves, in GB: about 10.5 s each way, warm-up included. */
export const testGB = (r: Result) => ((r.download + r.upload) * 10.5) / 8 / 1000;

export function gb(n: number): string {
  return n < 0.01 ? "under 10 MB" : n < 0.995 ? `${Math.round(n * 100) * 10} MB` : `${n < 10 ? n.toFixed(1) : Math.round(n)} GB`;
}

/** "about 1.2 GB", or "under 10 MB", which needs no "about". */
export const about = (n: number) => (n < 0.01 ? gb(n) : `about ${gb(n)}`);

export function dataText(r: Result, minutes: number): string {
  const each = testGB(r);
  return `At your last speeds, that's ${about(each)} a test, or ${gb((each * HOURS * 60) / minutes)} over ${HOURS} hours.`;
}
