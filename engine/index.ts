import { leaveTest, RefusedError } from "./session.ts";
import type { Options, Progress, Result, WorkerMessage } from "./types.ts";

export { RefusedError };
/** The test's own code didn't load, as after an update of the site. */
export class LoadError extends Error {}
export type { Latency, Options, Phase, Progress, Refusal, Result } from "./types.ts";

export interface RunOptions extends Partial<Options> {
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
}

/** Runs ping, download and upload in a worker, away from page rendering. */
export function runSpeedTest({ onProgress, signal, ...options }: RunOptions = {}): Promise<Result> {
  const config: Options = { server: location.origin, duration: 8, warmup: 2, streams: 5, pings: 20, ...options };
  return new Promise<Result>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let test: string | undefined; // known only if the site keeps a log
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
      if (data.type === "progress") onProgress?.(data.progress);
      else if (data.type === "opened") test = data.test;
      else if (data.type === "done") finish(() => resolve(data.result));
      else finish(() => {
        leave("failed");
        reject(data.refusal ? new RefusedError(data.refusal) : new Error(data.message));
      });
    };
    worker.postMessage(config);
  });
}
