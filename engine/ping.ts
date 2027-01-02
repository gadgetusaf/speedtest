import { anySignal } from "./compat.ts";
import { latency, usual } from "./stats.ts";
import { StatusError } from "./session.ts";
import type { Latency, Session } from "./types.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let count = 0;
// The idle pings of server/cmd/finder/speed.go are a copy: change both together.
/** For the browser to record a request's timing. */
const RECORD_MS = 30;
/** From one idle ping to the next. Spread over seconds, a short hiccup can't decide
 * the result; with longer pauses, a phone's radio would doze off in between. */
const EVERY_MS = 100;
/** Enough for a slow link, which would need far longer for all of them. */
const FEWEST = 10;
/** The one-minute test still has 60 s of transfer after this. Ten slow pings would
 * otherwise run past the server's 90 s test lifetime. */
export const LONG_PING_MS = 15_000;

/** How long an answer may take. */
const PATIENCE_MS = 10_000;
/** With no answer at all, one that was awaited this long still says how slow they are. */
const TELLING_MS = 1_000;

/** A connection that breaks is tried again this often, a little later each time. */
export const RETRIES = 3;
export const RETRY_MS = 250;

/** Times one small request. */
export async function probe(url: string, stop?: AbortSignal, patience = PATIENCE_MS): Promise<{ rtt: number; body: string; protocol: string }> {
  const timeout = AbortSignal.timeout(patience);
  url += `?n=${count++}`;
  // The browser stops recording timings once its list is full.
  performance.clearResourceTimings();
  const start = performance.now();
  const res = await fetch(url, { cache: "no-store", signal: stop ? anySignal(stop, timeout) : timeout });
  if (!res.ok) throw new StatusError(`Ping failed: HTTP ${res.status}`);
  const body = await res.text();
  const wall = performance.now() - start;
  await sleep(RECORD_MS);

  // The browser's network timing leaves out script scheduling delays.
  const e = performance.getEntriesByName(new URL(url, location.href).href)[0] as PerformanceResourceTiming | undefined;
  const network = e && e.requestStart > 0 ? e.responseStart - e.requestStart : 0;
  return { rtt: network > 0 ? network : wall, body, protocol: e?.nextHopProtocol ?? "" };
}

/** `probe`, asking again if the connection breaks. fetch says so with a TypeError. */
export async function report(test: string, stop?: AbortSignal, patience?: number): Promise<Awaited<ReturnType<typeof probe>> & { broken: number }> {
  for (let broken = 0; ; ) {
    try {
      return { ...(await probe(test, stop, patience)), broken };
    } catch (e) {
      if (stop?.aborted || !(e instanceof TypeError) || ++broken > RETRIES) throw e;
      await sleep(RETRY_MS * broken);
    }
  }
}

/** `heard` gets the protocol of each request, which is empty if the browser doesn't say. */
export async function measurePing(o: Session, onValue: (ms: number) => void, heard?: (protocol: string) => void): Promise<Latency> {
  const rtts: number[] = [];
  const opened = performance.now();
  const first = await report(o.test); // opens the connection, so it isn't counted
  heard?.(first.protocol);
  const begun = performance.now();
  while (rtts.length < o.pings) {
    const asked = performance.now();
    if (rtts.length >= FEWEST && asked - begun >= o.pings * EVERY_MS) break;
    // Counted from the opening request: a high-latency line can spend 10 s there.
    if (o.long && rtts.length > 0 && asked - opened >= LONG_PING_MS) break;
    // One that had to be sent again took all of that time, so a break shows as a spike.
    const answer = await report(o.test);
    heard?.(answer.protocol);
    const rtt = answer.broken ? performance.now() - asked - RECORD_MS : answer.rtt;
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
  let given = 0; // the longest wait that was given up
  stop.addEventListener("abort", () => (stopped = performance.now()), { once: true });
  void (async () => {
    while (!stop.aborted) {
      if (ready()) {
        asked = performance.now();
        // A failure that matters also stops the transfer, which reports it.
        const answer = await probe(o.test, stop).catch(() => null);
        if (stop.aborted) return;
        if (!answer) given = Math.max(given, performance.now() - asked);
        asked = 0;
        if (answer) rtts.push(answer.rtt);
      }
      await sleep(70);
    }
  })();
  return () => {
    if (rtts.length === 0) {
      // None got through the queue in time. That is no missing number, but the worst one.
      const most = Math.max(given, asked && stopped - asked - RECORD_MS);
      return most >= TELLING_MS ? latency([most]) : null;
    }
    // The slowest is the likeliest to be still under way at the end. It took at
    // least this long, and leaving it out would flatter the connection.
    const waited = asked && stopped - asked - RECORD_MS;
    return latency(waited > latency(rtts).median ? [...rtts, waited] : rtts);
  };
}
