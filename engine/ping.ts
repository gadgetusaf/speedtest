import { anySignal } from "./compat.ts";
import { latency } from "./stats.ts";
import type { Latency, Session } from "./types.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let count = 0;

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
  await sleep(30); // lets the timing entry get recorded

  // The browser's network timing leaves out script scheduling delays.
  const e = performance.getEntriesByName(new URL(url, location.href).href)[0] as PerformanceResourceTiming | undefined;
  const network = e && e.requestStart > 0 ? e.responseStart - e.requestStart : 0;
  return { rtt: network > 0 ? network : wall, body, protocol: e?.nextHopProtocol ?? "" };
}

export async function measurePing(o: Session, onValue: (ms: number) => void): Promise<Latency> {
  const rtts: number[] = [];
  await probe(o.test); // opens the connection, so it isn't counted
  for (let i = 0; i < o.pings; i++) {
    const { rtt } = await probe(o.test);
    rtts.push(rtt);
    onValue(rtt);
  }
  return latency(rtts);
}

/** Pings alongside a download once `ready`, until stopped. */
export function watchPing(o: Session, stop: AbortSignal, ready: () => boolean): () => Latency | null {
  const rtts: number[] = [];
  void (async () => {
    while (!stop.aborted) {
      if (ready()) rtts.push((await probe(o.test, stop)).rtt);
      await sleep(70);
    }
  })().catch(() => {}); // a real failure also stops the transfer, which reports it
  return () => (rtts.length > 0 ? latency(rtts) : null);
}
