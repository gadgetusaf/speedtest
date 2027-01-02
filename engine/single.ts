import { report, sleep } from "./ping.ts";
import { measureDownload, REPORT_MS } from "./transfer.ts";
import type { Session, Single, SingleStep } from "./types.ts";

/** Lets queued data from the step before drain. */
const DRAIN_MS = 500;

/** One connection, then all, then one again: the first and last show whether the
 * line itself changed meanwhile. `fell`: when all ran, WebSockets failed, so some or all of them
 * shared one connection. One alone can't share, so there it doesn't matter. `protocol` is as in `probe`. */
export async function measureSingle(o: Session, onStep: (s: SingleStep) => void): Promise<{ found: Single; fell: boolean; protocol: string }> {
  const speeds: number[] = [];
  let fell = false;
  for (const [i, streams] of [1, o.streams, 1].entries()) {
    if (i) await sleep(DRAIN_MS);
    const step = (i + 1) as SingleStep["step"];
    const one = await measureDownload({ ...o, streams }, (value, t) => onStep({ step, value, t }));
    speeds.push(one.mbps);
    if (step === 2) fell = one.fell;
  }
  // Only the server knows whether others were testing.
  const { body, protocol } = await report(o.test, undefined, REPORT_MS);
  const { crowded } = JSON.parse(body) as { crowded?: unknown };
  return { found: { first: speeds[0]!, all: speeds[1]!, again: speeds[2]!, crowded: crowded === true }, fell, protocol };
}
