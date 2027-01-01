import { leaveTest, logTest, RefusedError } from "./session.ts";
import type { Failure, Half, Options, Progress, Result, Single, SingleStep, WorkerMessage } from "./types.ts";

export { RefusedError };
/** The test's own code didn't load, as after an update of the site. */
export class LoadError extends Error {}
/** The test began, but didn't finish. */
export class FailedError extends Error {
  failure: Failure | undefined;
  constructor(message: string, failure?: Failure) {
    super(message);
    this.failure = failure;
  }
}
/** Only the upload failed, and this is what was measured before. */
export class UploadError extends FailedError {
  half: Half;
  constructor(message: string, half: Half, failure?: Failure) {
    super(message, failure);
    this.half = half;
  }
}
export type { Failure, Half, Latency, Options, Phase, Progress, Refusal, Result, Single, SingleStep } from "./types.ts";

/** Idle pings in a test, over about 5 seconds. */
export const PINGS = 50;

export interface RunOptions extends Partial<Options> {
  onProgress?: (p: Progress) => void;
  /** With `log`: the number of the site's record of this test. It comes after the result, or never. */
  onRecord?: (number: string) => void;
  signal?: AbortSignal;
}

/** Runs ping, download and upload in a worker, away from page rendering. */
export function runSpeedTest({ onProgress, onRecord, signal, ...options }: RunOptions = {}): Promise<Result> {
  const config: Options = { server: location.origin, duration: 8, warmup: 2, streams: 5, pings: PINGS, ...options };
  return runWorker(config, signal, (data, done) => {
    if (data.type === "progress") onProgress?.(data.progress);
    else if (data.type === "done") done(data.result);
  }, onRecord);
}

export interface SingleOptions extends Partial<Omit<Options, "single" | "log" | "pings">> {
  onStep?: (s: SingleStep) => void;
  signal?: AbortSignal;
}

/** Compares a download over one connection with one over all of them, in about 20
 * seconds. Null if they all have to share one connection. */
export function runSingle({ onStep, signal, ...options }: SingleOptions = {}): Promise<Single | null> {
  const config: Options = { server: location.origin, duration: 4, warmup: 1.5, streams: 5, pings: 0, ...options, single: true };
  return runWorker(config, signal, (data, done) => {
    if (data.type === "step") onStep?.(data.step);
    else if (data.type === "compared") done(data.found);
  });
}

/** Starts a worker, and ends it with its answer, its failure or `signal`. */
export function runWorker<T>(config: Options, signal: AbortSignal | undefined, hear: (m: WorkerMessage, done: (found: T) => void) => void, onRecord?: (number: string) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let test: string | undefined; // known only with `log`, `leave`, `single` or `long`
    const finish = (settle: () => void) => {
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const leave = (why: "stopped" | "failed") => test && leaveTest(test, why);
    const onAbort = () => finish(() => {
      leave("stopped");
      reject(signal!.reason);
    });
    signal?.addEventListener("abort", onAbort);
    worker.onerror = (e) => finish(() => reject(e.message ? new Error(e.message) : new LoadError("The test worker failed to load")));
    worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      if (data.type === "opened") test = data.test;
      else if (data.type === "error") finish(() => {
        leave("failed");
        reject(data.refusal ? new RefusedError(data.refusal) : data.partial ? new UploadError(data.message, data.partial, data.failure) : new FailedError(data.message, data.failure));
      });
      else {
        hear(data, (found) => finish(() => resolve(found)));
        // Only now, as ending the worker drops what it still had to send.
        if (data.type === "done" && data.curves && test) void logTest(test, data.result, data.curves.down, data.curves.up).then((number) => number && onRecord?.(number));
      }
    };
    worker.postMessage(config);
  });
}
