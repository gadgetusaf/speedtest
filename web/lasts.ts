import { runWorker } from "../engine/index.ts";
import type { Lasted } from "../engine/types.ts";
import { speed } from "./format.ts";
import { atLimit, least } from "./limit.ts";
import { about } from "./repeat.ts";
import type { Point } from "./SpeedChart.svelte";

// Some lines start fast and slow down after a while, which a short test can't see.
// This one fills one direction for a minute.

export type Way = "download" | "upload";
/** Gives a tool the connection for a run that needs this many GB. The run adds what it moved. */
export type Borrow = (need: number, use: (signal: AbortSignal, moved: Point[]) => Promise<void>) => Promise<string>;

export const SECONDS = 60;
export const WARMUP = 2;
/** What is compared: this many seconds after the warm-up, and this many at the end. */
const FIRST = 10;
const LAST = 20;
/** Smaller changes are nothing to speak of. Our own judgment, like the next three. */
const CHANGE = 0.15;
/** A change must also be this many times what the end wobbles by itself. */
const CLEAR = 1.5;
/** "About the same" needs a line that stays within this share of its speed all along. */
const UNEVEN = 0.4;
/** Averages over this many seconds show the wobble that matters. */
const PART = 5;
/** Fewer readings than this in a stretch of time say too little. */
const FEWEST = 5;

/** GB in a minute at this many Mbps. */
export const longGB = (mbps: number) => (mbps * SECONDS) / 8 / 1000;
/** For the data limit, if there is no result to go by: a minute at 1,000 Mbps. */
export const longNeed = (mbps: number | undefined) => longGB(mbps ?? 1000);
export const costText = (way: Way, mbps: number | undefined) =>
  mbps === undefined ? "How much data it takes depends on your speed: about 75 MB at 10 Mbps, 750 MB at 100 Mbps and 7.5 GB at 1,000 Mbps."
  : `At your last ${way} speed, it takes ${about(longGB(mbps))}. If your line is faster now, it takes more.`;

export interface LongOptions {
  signal: AbortSignal;
  onValue: (p: Point) => void;
}
/** Tests one direction for a minute. Ten pings first tell how far away the server is. */
export function runLong(way: Way, { signal, onValue }: LongOptions): Promise<Lasted> {
  const config = { server: location.origin, duration: SECONDS - WARMUP, warmup: WARMUP, streams: 5, pings: 10, early: false, long: way };
  return runWorker<Lasted>(config, signal, (data, done) => {
    if (data.type === "progress" && data.progress.phase === way && data.progress.t > 0) onValue({ s: data.progress.t / 1000, mbps: data.progress.value });
    else if (data.type === "lasted") done(data.found);
  });
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
/** The average of every `PART` seconds in a row, each `step` after the one before. */
const parts = (xs: number[], step = PART) => Array.from({ length: Math.floor((xs.length - PART) / step) + 1 }, (_, i) => mean(xs.slice(i * step, i * step + PART)));
const range = (xs: number[]) => Math.max(...xs) - Math.min(...xs);

/** How the start compares with the end, in Mbps. Each reading is the average of the second before it. */
export function compareEnds(points: Point[]): { first: number; last: number; change: "fell" | "rose" | "same" | "uneven" } | null {
  const readings = (from: number, to: number) => points.filter((p) => p.s > from && p.s <= to + 1).length;
  if (readings(WARMUP, WARMUP + FIRST) < FEWEST || readings(SECONDS - LAST, SECONDS) < FEWEST || points.at(-1)!.s < SECONDS - 1) return null;
  const seconds = Array.from({ length: SECONDS }, (_, i) => (points.find((p) => p.s >= i + 1) ?? points.at(-1)!).mbps);
  const [start, end] = [seconds.slice(WARMUP, WARMUP + FIRST), seconds.slice(-LAST)];
  const [first, last] = [mean(start), mean(end)];
  if (!(first > 0 && last > 0)) return null;
  const [a, b] = [parts(start), parts(end)];
  const clear = Math.abs(last - first) >= CHANGE * first && Math.abs(last - first) >= CLEAR * range(b);
  if (clear && Math.max(...b) < Math.min(...a)) return { first, last, change: "fell" };
  if (clear && Math.min(...b) > Math.max(...a)) return { first, last, change: "rose" };
  const even = Math.abs(last - first) < CHANGE * first && range(parts(seconds.slice(WARMUP), 1)) <= UNEVEN * first;
  return { first, last, change: even ? "same" : "uneven" };
}

const UNKNOWN = "It can't be told if your speed lasts.";
const HOW = `This compares the first ${FIRST} seconds after a short warm-up with the last ${LAST} of the minute.`;

/** `hidden`: the page was in the background for a part of it. */
export function longVerdict(way: Way, points: Point[], { crowded, shared, hidden }: Lasted & { hidden: boolean }): { headline: string; notes: string[] } {
  if (crowded) return { headline: UNKNOWN, notes: ["Other people were testing on this site at the same time, which can slow yours. Try again in a few minutes."] };
  if (hidden) return { headline: UNKNOWN, notes: ["This page was in the background for a part of the test, which can slow it. Keep it in view and try again."] };
  const found = compareEnds(points);
  if (!found) return { headline: UNKNOWN, notes: ["Too few readings came back during the test. Pause other downloads and uploads, then try again."] };
  const { first, last, change } = found;
  if (change === "uneven") return {
    headline: UNKNOWN,
    notes: [`Your ${way} went up and down too much: ${speed(first)} Mbps at the start and ${speed(last)} at the end, on average. Pause other downloads and streams, then try again.`],
  };
  const one = shared ? ["This site's setup put all data on one connection, so fast speeds may read low."] : [];
  if (change === "fell") return {
    headline: `Your ${way} fell from ${least(first, way)} to ${least(last, way)} Mbps.`,
    notes: [HOW, `A big ${way} can then take longer than a short test suggests.`, "This can't tell why. Run it again at another time to see if it happens again.", ...one],
  };
  const full = atLimit(first, way) || atLimit(last, way) ? ["That's about all this site's server can deliver, which may hide a drop."] : [];
  return {
    headline: change === "rose" ? `Your ${way} didn't fall. It rose from ${least(first, way)} to ${least(last, way)} Mbps.`
      : `Your ${way} was about the same at the end as at the start: ${least(first, way)} Mbps, then ${least(last, way)}.`,
    notes: [HOW, ...full, ...one],
  };
}
