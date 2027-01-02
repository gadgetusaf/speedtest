import type { Refusal } from "../engine/index.ts";

/** By number of decimals. Made once, as making one takes far longer than using it and a long history has thousands of speeds. */
const DIGITS = [0, 1, 2].map((n) => new Intl.NumberFormat("en-US", { minimumFractionDigits: n, maximumFractionDigits: n }));
/** Speed with sensible precision: 0.94, 9.4, 94, 1,435. */
export function speed(mbps: number): string {
  return DIGITS[mbps < 0.995 ? 2 : mbps < 99.95 ? 1 : 0]!.format(mbps);
}

/** The same as download programs show it, in megabytes: "38 MB/s", "4.7 MB/s" or "120 KB/s". */
export function megabytes(mbps: number, round = Math.round): string {
  const mb = +(mbps / 8).toFixed(6);
  if (mb < 0.995) return `${round(+(mb * 100).toFixed(4)) * 10} KB/s`;
  return `${DIGITS[mb < 9.95 ? 1 : 0]!.format(mb < 9.95 ? round(+(mb * 10).toFixed(6)) / 10 : round(mb))} MB/s`;
}

export function ms(value: number): string {
  return value < 9.95 ? value.toFixed(1) : Math.round(value).toLocaleString("en-US");
}

/** "14 to 18", or nothing for a test that didn't measure it. */
export function usualRange(p: { low?: number; high?: number } | null | undefined): string {
  if (p?.low === undefined || p.high === undefined) return "";
  const [low, high] = [ms(p.low), ms(p.high)];
  return low === high ? low : `${low} to ${high}`;
}

export const GAUGE_TICKS = [0, 5, 10, 50, 100, 250, 500, 1000, 2500];
/** For lines beyond the end of that. */
export const FAST_TICKS = [0, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
/** The dial that has room for this speed. */
export const gaugeTicks = (mbps: number): number[] => (mbps > GAUGE_TICKS.at(-1)! ? FAST_TICKS : GAUGE_TICKS);

/** Position on the usual dial, 0 to 1. */
export const gaugePosition = (mbps: number): number => dialPosition(mbps, GAUGE_TICKS);

/** Position on a dial with these stops, 0 to 1. Stops are evenly spaced so slow links are readable too. */
export function dialPosition(mbps: number, stops: number[]): number {
  const last = stops.length - 1;
  for (let i = 1; i <= last; i++) {
    const from = stops[i - 1]!;
    const to = stops[i]!;
    if (mbps <= to) return (i - 1 + Math.max(0, mbps - from) / (to - from)) / last;
  }
  return 1;
}

/** Round axis values from 0 to at least `max`. */
export function axisTicks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw * 0.999)!;
  const count = Math.ceil(max / step - 0.001);
  return Array.from({ length: count + 1 }, (_, i) => +(i * step).toPrecision(6));
}

export const dateTime = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Keeps Hebrew, Arabic and the like apart from what follows, or the numbers after it swap places. */
export const apart = (s: string) => (/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u.test(s) ? `\u2068${s}\u2069` : s);

/** Local date and time that is safe in a file name: 2026-12-28-0930. */
export function fileStamp(at: number): string {
  const d = new Date(at);
  const two = (n: number) => `${n}`.padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
}

/** Local time as spreadsheets read it: 2026-12-28 09:30:00. */
export function localTime(at: number): string {
  const d = new Date(at);
  const two = (n: number) => `${n}`.padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
/** How far that was from UTC: UTC-05:00. The letters keep spreadsheets from reading a time or a formula. */
export function utcOffset(at: number): string {
  const east = -new Date(at).getTimezoneOffset();
  const m = Math.round(Math.abs(east));
  return `UTC${east < 0 ? "-" : "+"}${`${Math.floor(m / 60)}`.padStart(2, "0")}:${`${m % 60}`.padStart(2, "0")}`;
}

export function refusalText({ reason, retryAfter }: Refusal): string {
  const minutes = Math.ceil(retryAfter / 60);
  const wait = minutes < 60 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : minutes < 90 ? "1 hour" : `${Math.round(minutes / 60)} hours`;
  switch (reason) {
    case "busy": return "This server is busy with other tests, and squeezing yours in would give a wrong result. Try again in a minute.";
    case "client_busy": return "Your network is already running several tests here, and they'd slow each other down. Try again when they finish.";
    case "hourly": return `Your network has run a lot of tests recently. You can run another in about ${wait}.`;
    case "daily": return `This site has reached its data limit for today. It resets in about ${wait}.`;
    case "client_daily": return `Your network has used its share of this site's data for today. You can test again in about ${wait}.`;
    case "blocked": return "This site doesn't accept tests from your network. Its privacy policy says whom to ask.";
    default: return `The server can't run a test right now. Try again in about ${wait}.`;
  }
}
