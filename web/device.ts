import type { Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import { speed } from "./format.ts";
import { atLimit, least } from "./limit.ts";
import { tidyName } from "./record.ts";
import { type Doubt, HIDDEN, MOBILE, ONE } from "./wifi.ts";

// Is it this device, or everything here? The first device's speeds travel to a
// second one in a link, after the #, which browsers never send to the server.

/** Tests on each device: one alone could be a fluke. */
export const EACH = 2;
/** The network changes, so both must be tested close together. */
export const FRESH = 3_600_000;
/** Two devices' clocks may differ by this much. */
const AHEAD = 5 * 60_000;
/** Smaller differences are normal, as in the Wi-Fi check. */
const LOSS = 0.2;
const KEYS = ["download", "upload"] as const;

type Speeds = Pick<Result, (typeof KEYS)[number]>;
export interface Device {
  /** When its last test finished, ms since 1970. */
  at: number;
  name: string;
  tests: Speeds[];
}

const HASH = "#d=";
/** Such as "#d=1_t2k8j4_94.2_18.1_95_18_Laptop". */
export function toHash(d: Device): string {
  const speeds = d.tests.flatMap((t) => [t.download, t.upload]).map((v) => `${+v.toFixed(2)}`);
  return HASH + ["1", Math.round(d.at / 1000).toString(36), ...speeds, encodeURIComponent(d.name).replaceAll("_", "%5F")].join("_");
}
/** Undefined if the address isn't one of these; null if it is damaged. */
export function fromHash(hash: string): Device | null | undefined {
  if (!hash.startsWith(HASH)) return undefined;
  const [version, at, ...rest] = hash.slice(HASH.length).split("_");
  if (version !== "1" || !/^[0-9a-z]{1,7}$/.test(at ?? "") || rest.length !== EACH * 2 + 1 || hash.length > 500) return null;
  const v = rest.slice(0, -1).map((s) => (/^\d{1,7}(\.\d{1,2})?$/.test(s) && +s <= 1_000_000 ? +s : NaN));
  if (v.some(Number.isNaN)) return null;
  let name: string;
  try {
    name = tidyName(decodeURIComponent(rest.at(-1)!));
  } catch {
    return null;
  }
  return { at: parseInt(at!, 36) * 1000, name, tests: Array.from({ length: EACH }, (_, i) => ({ download: v[i * 2]!, upload: v[i * 2 + 1]! })) };
}
export const isFresh = (d: Device, now: number) => now - d.at < FRESH && d.at - now < AHEAD;
export const nameOf = (d: Device) => d.name || "the other device";

/** `slow` is the device in question, `here` this one's tests. */
export function deviceVerdict(slow: Device, here: Speeds[], crowded = false, { hidden, shared, mobile }: Doubt = {}): { headline: string; notes: string[] } | null {
  if (slow.tests.length < EACH || here.length < EACH) return null;
  if (mobile) return { headline: MOBILE, notes: ["Connect both devices to the same Wi-Fi and turn mobile data off, then start again."] };
  if (crowded) return { headline: "This site's server was busy, so there's no clear answer yet.", notes: ["Other people's tests ran during some of yours, which can slow them. Start again in a few minutes."] };
  if (hidden) return { headline: HIDDEN, notes: ["Browsers slow down pages that aren't in front. Start again, and keep this page open until it's done."] };
  const quoted = slow.name ? `“${slow.name}”` : "the other device";
  const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  const compared = KEYS.map((key) => {
    const [theirs, mine] = [slow.tests.map((t) => t[key]), here.map((t) => t[key])];
    const [a, b] = [median(theirs), median(mine)];
    const loss = (x: number, y: number) => (y > 0 ? +(1 - x / y).toFixed(6) : 0);
    return {
      key, a, b, share: loss(a, b),
      slower: loss(a, b) >= LOSS && Math.max(...theirs) < Math.min(...mine),
      faster: loss(b, a) >= LOSS && Math.max(...mine) < Math.min(...theirs),
      far: Math.max(loss(a, b), loss(b, a)) >= LOSS,
      held: atLimit(a, key) && atLimit(b, key),
    };
  });
  const both = compared.map((c) => `${cap(c.key)}: ${speed(c.a)} Mbps on ${quoted}, ${least(c.b, c.key)} on this one.`);
  const lost = compared.filter((c) => c.slower).sort((x, y) => y.share - x.share);
  if (lost.length && !compared.some((c) => c.faster)) return {
    headline: `${cap(quoted)} gets ${lost[0]!.a > 0 ? Math.min(99, Math.round(lost[0]!.share * 100)) : 100}% less ${lost[0]!.key} than this device in the same spot, so suspect ${quoted}.`,
    notes: [...both, "Restart it, update its system, and look for a VPN, a security program or a download running in the background. An older device can also simply have slower Wi-Fi."],
  };
  if (shared) return { headline: ONE, notes: [...both, "That comes from how this site is set up. It can hide a difference between the devices."] };
  if (compared.some((c) => c.faster)) return {
    headline: lost.length ? "Each device was faster in one direction, so this can't tell." : `This device is slower than ${quoted}, so it can't tell.`,
    notes: [...both, "Try again with a newer device as the second one."],
  };
  if (compared.some((c) => c.far)) return { headline: "The tests varied too much to tell.", notes: [...both, "Pause other downloads and streams, then start again."] };
  if (compared.some((c) => c.held)) return { headline: "Both devices reached about all this site's server can deliver, so this can't tell them apart.", notes: both };
  return { headline: `Both are about as fast, so it isn't ${quoted}.`, notes: [...both, "If that's slower than it should be, check the Wi-Fi next."] };
}
