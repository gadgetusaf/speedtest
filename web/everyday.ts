import type { Result } from "../engine/index.ts";
import { atLimit } from "./limit.ts";

// What a result means for things people do. Mbps says little to most of them.

export interface Everyday {
  what: string;
  /** How big it is, so that the time can be checked. */
  size: string;
  takes: string;
}

/** Mbps for a 4K stream, as in diagnose.ts, and the most of them worth counting. */
const UHD = 15;
const MANY = 50;

/** "45 seconds", "7 minutes", "3.5 hours" or "4 days". */
export function duration(seconds: number): string {
  if (!(seconds < 86_400 * 365)) return "over a year";
  if (seconds < 1) return "under a second";
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (Math.round(seconds) < 60) return say(Math.round(seconds), "second");
  if (Math.round(seconds / 60) < 60) return say(Math.round(seconds / 60), "minute");
  const hours = seconds / 3600;
  if (hours < 47.5) return say(hours < 9.75 ? Math.round(hours * 2) / 2 : Math.round(hours), "hour");
  return say(Math.round(hours / 24), "day");
}

export function everyday(r: Result): Everyday[] {
  const time = (gigabytes: number, key: "download" | "upload") => {
    const text = duration((gigabytes * 8000) / r[key]);
    // Where this site's server was the limit, the line may be faster.
    return atLimit(r[key], key) && !text.startsWith("under") ? `${text} or less` : text;
  };
  const streams = Math.floor(r.download / UHD);
  return [
    { what: "Download a big game", size: "100 GB", takes: time(100, "download") },
    { what: "Save a film in HD", size: "4 GB", takes: time(4, "download") },
    { what: "Back up 1,000 photos", size: "3 GB", takes: time(3, "upload") },
    { what: "Watch in 4K at once", size: `${UHD} Mbps each`, takes: streams > MANY ? `over ${MANY} screens` : streams ? `${streams} screen${streams === 1 ? "" : "s"}${atLimit(r.download, "download") ? " or more" : ""}` : "not quite one" },
  ];
}
