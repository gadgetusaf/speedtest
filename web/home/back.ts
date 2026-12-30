import type { How, Seen, Speeds } from "./verdict.ts";

// The way back to the site: both speeds travel after the #, which browsers never send to
// a server. Links can be edited and cut off, so reading them is strict.

export interface FromHome extends Seen {
  line: Speeds;
  /** When the phone's test finished, ms since 1970. */
  at: number;
}
const HASH = "#inside=";
const HOWS: Record<string, How> = { c: "cable", w: "wifi", u: "unknown" };
/** What can be wrong with a result, one letter each, always in this order. */
const DOUBTS = [["c", "crowded"], ["b", "busy"], ["v", "vpn"], ["s", "slow"]] as const;
/** Two clocks may differ by this much. */
const AHEAD = 5 * 60_000;
const MOST = 1_000_000;

/** Such as "#inside=1_t2k8j4_212.5_94_480_51.2_c_1000_b". */
export function toHash(f: FromHome): string {
  const speeds = [f.phone.download, f.phone.upload, f.line.download, f.line.upload].map((v) => `${+v.toFixed(2)}`);
  const doubts = DOUBTS.map(([letter, key]) => (f[key] ? letter : "")).join("");
  return HASH + ["1", Math.round(f.at / 1000).toString(36), ...speeds, f.how[0], Math.round(f.port), doubts || "n"].join("_");
}

/** Undefined if the address isn't one of these; null if it can't be read. */
export function fromHash(hash: string, now = Date.now()): FromHome | null | undefined {
  if (!hash.startsWith(HASH)) return undefined;
  const m = /^1_([0-9a-z]{1,7})_([\d.]+)_([\d.]+)_([\d.]+)_([\d.]+)_([cwu])_(\d{1,7})_(n|c?b?v?s?)$/.exec(hash.slice(HASH.length, 120));
  if (!m || hash.length >= 120 || !m[8]) return null;
  const at = parseInt(m[1]!, 36) * 1000;
  const [a, b, c, d] = m.slice(2, 6).map((s) => (/^\d{1,7}(\.\d{1,2})?$/.test(s) && +s > 0 && +s <= MOST ? +s : NaN)) as [number, number, number, number];
  const port = +m[7]!;
  if ([a, b, c, d].some(Number.isNaN) || port > MOST || !(at > 0 && at <= now + AHEAD)) return null;
  const doubts = Object.fromEntries(DOUBTS.map(([letter, key]) => [key, m[8]!.includes(letter)])) as Record<(typeof DOUBTS)[number][1], boolean>;
  return { at, phone: { download: a, upload: b }, line: { download: c, upload: d }, how: HOWS[m[6]!]!, port, ...doubts };
}
