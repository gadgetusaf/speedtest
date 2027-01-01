import type { Single } from "../engine/index.ts";
import { speed } from "./format.ts";
import { atLimit, bytesNote, least, LIMITED } from "./limit.ts";

// One big download against many at once. Games, consoles and some download pages
// use one connection, and get less than a speed test shows.

/** The two single downloads may differ by this share; more means the line changed. */
const VARIED = 0.25;
/** From this share of all together on, one download is about as fast. As in the Wi-Fi check. */
const SAME = 0.8;
/** Three downloads of about 5.5 s each. */
const SECONDS = 16.5;

export const STEPS = ["One download alone", "Several at once", "One download again"] as const;

/** The most it will use, in GB, if no step is faster than the last test. */
export const singleGB = (download: number) => (download * SECONDS) / 8 / 1000;

/** `found` is null if all transfers have to share one connection. `hidden`: the page was in
 * the background for a part of it. */
export function singleVerdict(found: Single | null, hidden = false): { headline: string; notes: string[] } {
  if (!found) return { headline: "This can't be compared here.", notes: ["This site's setup puts all downloads on one connection, so several at once are no different from one."] };
  if (found.crowded) return { headline: "This site's server was busy, so there's no clear answer yet.", notes: ["Other people's tests ran at the same time, which can slow yours. Try again in a few minutes."] };
  if (hidden) return { headline: "This page was in the background, so there's no clear answer yet.", notes: ["Browsers slow down pages that aren't in front. Keep this page open until it's done, and try again."] };
  const { first, all, again } = found;
  const [low, high] = [Math.min(first, again), Math.max(first, again)];
  const one = (first + again) / 2;
  const share = +(one / all).toFixed(6);
  // Rounded, as 1 - 75 / 100 may not be exactly a quarter. All together can't really be much slower than one.
  if (!(low > 0 && all > 0) || +(1 - low / high).toFixed(6) > VARIED || share > 1 / (1 - VARIED)) return {
    headline: "Your speed varied too much to tell.",
    notes: [`One download alone got ${speed(first)} Mbps, then several together ${speed(all)}, then one alone ${speed(again)}. Pause other downloads and streams, then try again.`],
  };
  const numbers = `All together ${least(all, "download")} Mbps, one download alone ${least(one, "download")}.`;
  const bytes = [bytesNote("one download alone", one)].filter(Boolean);
  if (share >= SAME) return atLimit(all, "download")
    ? { headline: "Both reached about all this site's server can deliver, so this can't tell them apart.", notes: [numbers, ...bytes] }
    : { headline: "One download alone is about as fast as several at once.", notes: [numbers, ...bytes] };
  return {
    headline: numbers,
    notes: [
      "Games, consoles and some download pages use one connection, so expect about the lower number there. Programs that open several connections can reach the higher one.",
      ...bytes,
      "The cause can be the distance to the server, this site's server or something in front of it. So this doesn't show that anyone slows your downloads on purpose, and another site may do better.",
      ...(atLimit(all, "download") ? [LIMITED] : []),
    ],
  };
}
