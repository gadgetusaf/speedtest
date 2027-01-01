import { elapsed, latency, measured, recent, steadyPing, steadySpeed, throughput } from "./stats.ts";
import { report, RETRIES, RETRY_MS, sleep, watchPing } from "./ping.ts";
import { gather, SilentError, socketDownload, socketUpload } from "./sockets.ts";
import { StalledError, StatusError } from "./session.ts";
import type { Latency, Sample, Session } from "./types.ts";

const SAMPLE_MS = 100;
const STALL_MS = 10_000;
/** A download that began and then brings nothing for this long was cut off. Averaged in,
 * the gap would pass for a slow connection. */
const CUT_MS = 5_000;
/** How long an upload's count may take: it waits in the same queue as the upload. */
export const REPORT_MS = 25_000;
/** A longer gap means the device slept or the browser froze the page. */
const FROZEN_MS = 2_000;
const DOWNLOAD_BYTES = 1 << 30;
// Safari reads each upload into memory first: bigger pieces cost gigabytes
// across the streams and add pauses that understate fast links.
const UPLOAD_BYTES = 4 << 20;
// Each piece is followed by a wait for its answer, and all streams began together,
// so they often wait together and leave the link idle. On a distant link that adds
// up, so there they grow, unless something in between won't take them.
const UPLOAD_MOST = 16 << 20;
/**
 * Ms from which on a server is distant. Even the biggest pieces read low there, so
 * uploads go over WebSockets if those work: they never wait for an answer, and keep
 * less in memory. Uploads also take their whole time, as pieces would still be
 * growing when the speed looks settled.
 */
export const DISTANT_MS = 80;
// Browsers open WebSockets to one server one after another, each taking several
// round trips. On a distant link the last would still be speeding up after the
// warm-up, so there they start together, but don't wait longer than this.
const GATHER_MS = 4_000;
// How long one may take to open before its stream uses plain requests. Longer than
// that wait, as the last ones may only be slow, but well within STALL_MS.
const OPEN_MS = 7_000;

/** Whether a direction has been measured for long enough. */
const enough = (o: Session, samples: Sample[], rtts: number[]) =>
  (elapsed(samples) >= (o.warmup + o.duration) * 1000 && measured(samples, o.warmup * 1000)) || (o.early === true && steadyPing(rtts) && steadySpeed(samples, o.warmup * 1000));

type OnValue = (mbps: number, elapsedMs: number) => void;

export interface Transfer {
  mbps: number;
  ping: Latency | null;
  /** WebSockets failed on the way, so some or all of it shared one connection. */
  fell: boolean;
}
/** What the server says about a test so far. */
type Count = Sample & { crowded?: boolean };

/** Runs a task on parallel connections, forever, until aborted. One that breaks
 * is opened again: the time that takes is part of how the link performs. */
function runStreams(count: number, signal: AbortSignal, stream: () => () => Promise<void>): Promise<never>[] {
  return Array.from({ length: count }, async () => {
    const task = stream();
    for (let broken = 0; ; ) {
      signal.throwIfAborted();
      try {
        await task();
      } catch (e) {
        if (signal.aborted || e instanceof StatusError || ++broken > RETRIES) throw e;
        await sleep(RETRY_MS * broken);
      }
    }
  });
}

/** Plain requests take over from a stream's WebSocket that fails. One trial got through, but
 * several at once, or this much data, may not. Where requests would all share one connection,
 * a socket gets a second chance, as any connection can break once. */
function fallback(o: Session, stop: AbortSignal, fell: () => void) {
  let left = o.distant ? 1 : 2;
  return {
    get use() { return o.sockets && left > 0; },
    async run(use: () => Promise<void>): Promise<void> {
      try {
        return await use();
      } catch (e) {
        if (stop.aborted) throw e; // the end of the measurement is no failure
        // A silent one would be as silent again.
        left = e instanceof SilentError ? 0 : left - 1;
        if (left === 0) fell();
        throw e;
      }
    },
  };
}

/** Notices time in which nothing here ran. Data didn't flow either, so it would
 * count as a slow connection. */
class Pulse {
  private last = performance.now();
  beat(): void {
    const now = performance.now();
    if (now - this.last > FROZEN_MS) throw new Error(INTERRUPTED);
    this.last = now;
  }
}
export const INTERRUPTED = "it was interrupted, as when a device sleeps";

/** Remembers whether there was such a pause, for the parts of a test that can go on after one. */
export class Pause {
  private last = [performance.now(), Date.now()]; // some clocks stop while a computer sleeps
  private found = false;
  private timer = setInterval(() => this.seen(), SAMPLE_MS);
  /** Also looks now, as the timer may be later than whoever asks. */
  seen(): boolean {
    const now = [performance.now(), Date.now()];
    this.found ||= now.some((t, i) => t - this.last[i]! > FROZEN_MS);
    this.last = now;
    return this.found;
  }
  end(): void { clearInterval(this.timer); }
}

/** Measured in the browser: counts bytes as they arrive. */
export async function measureDownload(o: Session, onValue: OnValue): Promise<Transfer> {
  const stop = new AbortController();
  let bytes = 0;
  let fell = false;
  const streams = runStreams(o.streams, stop.signal, () => {
    const socket = fallback(o, stop.signal, () => (fell = true));
    return async () => {
      if (socket.use) return socket.run(() => socketDownload(o.test, stop.signal, (n) => (bytes += n)));
      const res = await fetch(`${o.test}/download?bytes=${DOWNLOAD_BYTES}`, {
        cache: "no-store",
        signal: stop.signal,
      });
      if (!res.ok || !res.body) throw new StatusError(`Download failed: HTTP ${res.status}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        bytes += value.byteLength;
      }
    };
  });

  const samples: Sample[] = [];
  const rtts: number[] = [];
  const ping = watchPing(o, stop.signal, () => elapsed(samples) >= o.warmup * 1000, rtts);
  let timer: ReturnType<typeof setInterval> | undefined;
  const sampling = new Promise<void>((resolve, reject) => {
    const begun = performance.now();
    const pulse = new Pulse();
    let moved = begun;
    timer = setInterval(() => {
      try {
        pulse.beat();
      } catch (e) {
        return reject(e);
      }
      const now = performance.now();
      if (bytes > (samples.at(-1)?.bytes ?? 0)) moved = now;
      samples.push({ t: now, bytes });
      onValue(recent(samples), elapsed(samples));
      if (bytes > 0 && now - moved > CUT_MS) reject(new StalledError(`no data came for ${CUT_MS / 1000} seconds`));
      else if (enough(o, samples, rtts)) resolve();
      else if (bytes === 0 && performance.now() - begun > STALL_MS) reject(new StalledError("Download stalled"));
    }, SAMPLE_MS);
  });
  try {
    await Promise.race([sampling, ...streams]);
  } finally {
    clearInterval(timer);
    stop.abort();
    await Promise.allSettled(streams);
  }
  return { mbps: throughput(samples, o.warmup * 1000), ping: ping(), fell };
}

/**
 * Measured on the server, because the browser can't tell sent data from data
 * still in its own buffers. Each ping brings back how much has arrived.
 */
export async function measureUpload(o: Session, onValue: OnValue): Promise<Transfer & { crowded: boolean }> {
  const stop = new AbortController();
  let fell = false;
  let crowded = false; // since the test began, so the last answer is the one that counts
  const all = randomBlob(UPLOAD_MOST);
  const pieces = new Map([[UPLOAD_MOST, all]]);
  for (let n = UPLOAD_BYTES; n < UPLOAD_MOST; n *= 2) pieces.set(n, all.slice(0, n));
  let most = UPLOAD_MOST;
  const first = await report(o.test, stop.signal, REPORT_MS);
  const samples: Sample[] = [JSON.parse(first.body)];
  // One ping may be off, so what the pings before the test said counts as well.
  const far = o.distant === true || first.rtt >= DISTANT_MS;
  if (far) o = { ...o, early: false };
  const rtts: number[] = [];
  const start = o.sockets && far ? gather(o.streams, GATHER_MS) : undefined;

  const streams = runStreams(o.streams, stop.signal, () => {
    let size = UPLOAD_BYTES;
    const socket = fallback(o, stop.signal, () => (fell = true));
    // A stream counts once, however often it breaks, or the others would start too soon.
    let came: Promise<void> | undefined;
    const come = start && (() => (came ??= start.come()));
    return async () => {
      if (socket.use) return socket.run(() => socketUpload(o.test, stop.signal, come, o.distant ? OPEN_MS : undefined));
      if (come) await come();
      size = Math.min(size, most);
      const begun = performance.now();
      const r = await fetch(`${o.test}/upload`, { method: "POST", body: pieces.get(size)!, signal: stop.signal }).catch((e) => {
        // Some refuse a big piece by hanging up.
        if (size > UPLOAD_BYTES && !stop.signal.aborted) return null;
        throw e;
      });
      if (r?.ok) {
        if (performance.now() - begun < 10 * first.rtt) size *= 2;
      } else if (size > UPLOAD_BYTES) most = UPLOAD_BYTES;
      else throw new StatusError(`Upload failed: HTTP ${r!.status}`);
    };
  });
  const pulse = new Pulse();
  let timer: ReturnType<typeof setInterval> | undefined;
  const frozen = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      try {
        pulse.beat();
      } catch (e) {
        reject(e);
      }
    }, SAMPLE_MS);
  });
  const sampling = (async () => {
    let moved = performance.now();
    let asked = moved;
    let waited = first.rtt;
    while (!enough(o, samples, rtts)) {
      const warm = elapsed(samples) >= o.warmup * 1000;
      const { rtt, body } = await report(o.test, stop.signal, REPORT_MS);
      pulse.beat(); // the timer may be later than this
      const sample = JSON.parse(body) as Count;
      if (!Number.isFinite(sample.t) || !Number.isFinite(sample.bytes) || sample.bytes < samples.at(-1)!.bytes)
        throw new Error("The server sent a damaged report");
      // Some clocks stop while a computer sleeps, but not the server's. The last answer may have
      // waited behind what was still on its way here, so its own delay is no pause.
      const now = performance.now();
      if (sample.t - samples.at(-1)!.t - (now - asked) > FROZEN_MS + waited) throw new Error(INTERRUPTED);
      asked = now;
      waited = rtt;
      crowded = sample.crowded === true;
      if (warm) rtts.push(rtt);
      if (sample.bytes > samples.at(-1)!.bytes) moved = performance.now();
      else if (performance.now() - moved > STALL_MS) throw new StalledError("Upload stalled");
      samples.push(sample);
      onValue(recent(samples), elapsed(samples));
      await sleep(50);
    }
  })();
  try {
    await Promise.race([sampling, frozen, ...streams]);
  } finally {
    clearInterval(timer);
    stop.abort();
    start?.end();
    await Promise.allSettled([sampling, ...streams]);
  }
  return { mbps: throughput(samples, o.warmup * 1000), ping: rtts.length > 0 ? latency(rtts) : null, crowded, fell };
}

/** Random, so nothing on the path can compress it. */
function randomBlob(size: number): Blob {
  const block = new Uint8Array(1 << 20);
  for (let i = 0; i < block.length; i += 65536) crypto.getRandomValues(block.subarray(i, i + 65536));
  // Repeating a Blob shares its data; repeating the array would copy it.
  const shared = new Blob([block]);
  return new Blob(Array.from({ length: size / block.length }, () => shared));
}
