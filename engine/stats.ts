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

/** Whether two samples lie after the warm-up, as a speed needs. In a very long queue,
 * the first upload reports can take longer than the whole test should. */
export function measured(samples: Sample[], warmupMs: number): boolean {
  const start = startIndex(samples);
  return start >= 0 && samples.length > 1 && samples.at(-2)!.t >= samples[start]!.t + warmupMs;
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

/** Where most round trips lie, without the lowest and the highest tenth. */
export function usual(rtts: number[]): { low: number; high: number } {
  const sorted = [...rtts].sort((a, b) => a - b);
  const cut = Math.floor(sorted.length / 10);
  return { low: sorted[cut]!, high: sorted[sorted.length - 1 - cut]! };
}

/** What has to hold still before a test may end early, and how still. The problem finder
 * has the same numbers in server/cmd/finder/speed.go; change both together. */
const STEADY_MS = 3_000;
const SLICES = 6;
const STEADY_PINGS = 20;

/** Bytes at a moment between two samples, as if they had arrived evenly. */
function bytesAt(samples: Sample[], t: number): number {
  const i = samples.findIndex((s) => s.t >= t);
  if (i < 0) return samples.at(-1)!.bytes; // rounding can put the last moment just past the end
  if (i === 0) return samples[0]!.bytes;
  const [a, b] = [samples[i - 1]!, samples[i]!];
  return a.bytes + ((b.bytes - a.bytes) * (t - a.t)) / (b.t - a.t || 1);
}

/**
 * Whether measuring longer would hardly change the result: for 3 seconds after
 * warm-up the speed neither jumped nor drifted, and agrees with all that came
 * before. Slow, distant and uneven links rarely pass, and get the whole test.
 */
export function steadySpeed(samples: Sample[], warmupMs: number): boolean {
  const start = startIndex(samples);
  if (start < 0) return false;
  const end = samples.at(-1)!.t;
  const from = end - STEADY_MS;
  if (samples[start]!.t + warmupMs > from) return false;
  const slice = STEADY_MS / SLICES;
  // Fewer samples than slices would be guesses in between, which are always even.
  for (let i = samples.length - 1; i > 0 && samples[i]!.t > from; i--) if (samples[i]!.t - samples[i - 1]!.t > slice) return false;
  const edges = Array.from({ length: SLICES + 1 }, (_, i) => bytesAt(samples, from + i * slice));
  const parts = edges.slice(1).map((b, i) => b - edges[i]!);
  const mean = (edges[SLICES]! - edges[0]!) / SLICES;
  if (!(mean > 0) || Math.max(...parts) - Math.min(...parts) > mean * 0.1) return false;
  const half = edges[SLICES / 2]!;
  if (Math.abs(edges[SLICES]! - half - (half - edges[0]!)) > mean * (SLICES / 2) * 0.03) return false;
  const now = (mean * 8) / slice / 1000;
  return Math.abs(throughput(samples, warmupMs) - now) <= now * 0.03;
}

/** Whether there are enough pings, and they aren't still climbing as a queue fills. */
export function steadyPing(rtts: number[]): boolean {
  if (rtts.length < STEADY_PINGS) return false;
  const [a, b] = [median(rtts.slice(0, rtts.length >> 1)), median(rtts.slice(rtts.length >> 1))];
  return Math.abs(a - b) <= Math.max(5, Math.min(a, b) * 0.2);
}
