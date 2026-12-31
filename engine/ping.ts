import { anySignal } from "./compat.ts";
import { latency, usual } from "./stats.ts";
import type { Latency, Session } from "./types.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let count = 0;
/** For the browser to record a request's timing. */
const RECORD_MS = 30;
/** From one idle ping to the next. Spread over seconds, a short hiccup can't decide
 * the result; with longer pauses, a phone's radio would doze off in between. */
const EVERY_MS = 100;
/** Enough for a slow link, which would need far longer for all of them. */
const FEWEST = 10;

/** Times one small request. */
export async function probe(url: string, stop?: AbortSignal): Promise<{ rtt: number; body: string; protocol: string }> {
  const timeout = AbortSignal.timeout(10_000);
  url += `?n=${count++}`;
  // The browser stops recording timings once its list is full.
  performance.clearResourceTimings();
  const start = performance.now();
  const res = await fetch(url, { cache: "no-store", signal: stop ? anySignal(stop, timeout) : timeout });
  if (!res.ok) throw new Error(`Ping failed: HTTP ${res.status}`);
  const body = await res.text();
  const wall = performance.now() - start;
  await sleep(RECORD_MS);

  // The browser's network timing leaves out script scheduling delays.
  const e = performance.getEntriesByName(new URL(url, location.href).href)[0] as PerformanceResourceTiming | undefined;
  const network = e && e.requestStart > 0 ? e.responseStart - e.requestStart : 0;
  return { rtt: network > 0 ? network : wall, body, protocol: e?.nextHopProtocol ?? "" };
}

export async function measurePing(o: Session, onValue: (ms: number) => void): Promise<Latency> {
  const rtts: number[] = [];
  await probe(o.test); // opens the connection, so it isn't counted
  const begun = performance.now();
  while (rtts.length < o.pings) {
    const asked = performance.now();
    if (rtts.length >= FEWEST && asked - begun >= o.pings * EVERY_MS) break;
    const { rtt } = await probe(o.test);
    rtts.push(rtt);
    onValue(rtt);
    const left = asked + EVERY_MS - performance.now();
    if (left > 0 && rtts.length < o.pings) await sleep(left);
  }
  return { ...latency(rtts), ...usual(rtts) };
}

/** Pings alongside a download once `ready`, until stopped. They are added to `rtts`. */
export function watchPing(o: Session, stop: AbortSignal, ready: () => boolean, rtts: number[] = []): () => Latency | null {
  let asked = 0;
  let stopped = 0;
  stop.addEventListener("abort", () => (stopped = performance.now()), { once: true });
  void (async () => {
    while (!stop.aborted) {
      if (ready()) {
        asked = performance.now();
        // A failure that matters also stops the transfer, which reports it.
        const answer = await probe(o.test, stop).catch(() => null);
        if (stop.aborted) return;
        asked = 0;
        if (answer) rtts.push(answer.rtt);
      }
      await sleep(70);
    }
  })();
  return () => {
    if (rtts.length === 0) return null;
    // The slowest is the likeliest to be still under way at the end. It took at
    // least this long, and leaving it out would flatter the connection.
    const waited = asked && stopped - asked - RECORD_MS;
    return latency(waited > latency(rtts).median ? [...rtts, waited] : rtts);
  };
}
