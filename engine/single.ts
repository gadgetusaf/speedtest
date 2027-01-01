import { report, sleep } from "./ping.ts";
import { measureDownload, REPORT_MS } from "./transfer.ts";
import type { Session, Single, SingleStep } from "./types.ts";

/** Lets queued data from the step before drain. */
const DRAIN_MS = 500;

/** One connection, then all, then one again: the first and last show whether the
 * line itself changed meanwhile. */
export async function measureSingle(o: Session, onStep: (s: SingleStep) => void): Promise<Single> {
  const speeds: number[] = [];
  for (const [i, streams] of [1, o.streams, 1].entries()) {
    if (i) await sleep(DRAIN_MS);
    const step = (i + 1) as SingleStep["step"];
    speeds.push((await measureDownload({ ...o, streams }, (value, t) => onStep({ step, value, t }))).mbps);
  }
  // Only the server knows whether others were testing.
  const { crowded } = JSON.parse((await report(o.test, undefined, REPORT_MS)).body) as { crowded?: unknown };
  return { first: speeds[0]!, all: speeds[1]!, again: speeds[2]!, crowded: crowded === true };
}
