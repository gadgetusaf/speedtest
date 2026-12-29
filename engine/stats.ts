import type { Latency, Sample } from "./types.ts";

function mbps(from: Sample, to: Sample): number {
  const ms = to.t - from.t;
  return ms > 0 ? ((to.bytes - from.bytes) * 8) / ms / 1000 : 0;
}

/** Index of the last sample before any data arrived; -1 if none has. */
function startIndex(samples: Sample[]): number {
  const first = samples.findIndex((s) => s.bytes > 0);
  return first < 0 ? -1 : Math.max(0, first - 1);
}

/** Ms of actual transfer covered by the samples. */
export function elapsed(samples: Sample[]): number {
  const start = startIndex(samples);
  return start < 0 ? 0 : samples.at(-1)!.t - samples[start]!.t;
}

/** Average throughput after discarding the first `warmupMs` of transfer. */
export function throughput(samples: Sample[], warmupMs: number): number {
  const start = startIndex(samples);
  if (start < 0) throw new Error("No data was transferred");
  const from = samples.find((s) => s.t >= samples[start]!.t + warmupMs);
  const to = samples.at(-1)!;
  if (!from || to.t <= from.t) throw new Error("The test ended before warm-up finished");
  return mbps(from, to);
}

/** Throughput over roughly the last `windowMs`, for live display. */
export function recent(samples: Sample[], windowMs = 1000): number {
  const to = samples.at(-1);
  if (!to) return 0;
  // At least one step back: slow pings can leave more than a window between samples.
  const from = Math.min(samples.findIndex((s) => s.t >= to.t - windowMs), samples.length - 2);
  return mbps(samples[Math.max(0, from)]!, to);
}

export function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function latency(rtts: number[]): Latency {
  if (rtts.length === 0) throw new Error("No latency probes succeeded");
  const mid = median(rtts);
  return {
    median: mid,
    min: Math.min(...rtts),
    max: Math.max(...rtts),
    jitter: median(rtts.map((r) => Math.abs(r - mid))),
    spikes: rtts.filter((r) => r > mid * 1.5 + 10).length,
    count: rtts.length,
  };
}
