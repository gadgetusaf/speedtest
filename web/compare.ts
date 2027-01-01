import type { Result } from "../engine/index.ts";
import { ms, speed } from "./format.ts";
import type { Entry } from "./record.ts";
import { apart, dateTime } from "./format.ts";

export interface Change {
  name: string;
  before: string;
  after: string;
  change: string;
  /** Null when it is about the same. */
  better: boolean | null;
}

/** Differences this small are normal between two tests; see also record.ts. */
const SAME = 0.1 - 1e-9; // 1 - 0.9 comes out a hair under 0.1
/** On a quick link, 10% of a ping is less than it wobbles anyway. */
const SAME_MS = 3;

/** What changed from one test to another. Ping under load only if both measured it. */
export function changes(before: Result, after: Result): Change[] {
  const row = (name: string, a: number, b: number, unit: string, lowerIsBetter: boolean): Change => {
    const show = (v: number) => `${lowerIsBetter ? ms(v) : speed(v)} ${unit}`;
    const by = b - a;
    const same = a === b || Math.abs(by) < a * SAME || (lowerIsBetter && Math.abs(by) < SAME_MS);
    const word = lowerIsBetter ? (by < 0 ? "lower" : "higher") : by > 0 ? "faster" : "slower";
    // A percentage of zero means nothing, and of a few ms it misleads.
    const size = lowerIsBetter || a === 0 ? `${lowerIsBetter ? ms(Math.abs(by)) : speed(Math.abs(by))} ${unit}` : `${Math.round((Math.abs(by) / a) * 100)}%`;
    return { name, before: show(a), after: show(b), change: same ? "About the same" : `${size} ${word}`, better: same ? null : lowerIsBetter ? by < 0 : by > 0 };
  };
  const busy = (name: string, a: Result["downloadPing"], b: Result["downloadPing"]) => (a && b ? [row(name, a.median, b.median, "ms", true)] : []);
  return [
    row("Download", before.download, after.download, "Mbps", false),
    row("Upload", before.upload, after.upload, "Mbps", false),
    row("Ping", before.ping.median, after.ping.median, "ms", true),
    row("Jitter", before.ping.jitter, after.ping.jitter, "ms", true),
    ...busy("Ping while downloading", before.downloadPing, after.downloadPing),
    ...busy("Ping while uploading", before.uploadPing, after.uploadPing),
  ];
}

export const optionText = (e: Entry) => `${apart(dateTime(e.at))}${e.name ? `, ${apart(e.name)}` : ""}: ${speed(e.result.download)} / ${speed(e.result.upload)} Mbps`;
