export interface Options {
  /** Origin of the test server. Defaults to the page's own origin. */
  server: string;
  /** Measured seconds per direction, after warm-up. */
  duration: number;
  /** Seconds discarded at the start while TCP ramps up. */
  warmup: number;
  /** Parallel connections. Browsers allow 6 per host and one is kept for ping. */
  streams: number;
  /** The most latency probes while idle, ten a second. */
  pings: number;
  /** The site keeps a log of tests, so tell it what was measured. */
  log?: boolean;
  /** Without a log too, tell the server at once if the test is stopped or fails. */
  leave?: boolean;
  /** End each direction as soon as its speed and ping have settled. `duration` is then the longest. */
  early?: boolean;
  /** Compare one connection with all of them, instead of the usual test. */
  single?: boolean;
  /** Test only this direction, for all of `duration`, instead of the usual test. */
  long?: "download" | "upload";
}

/** `Options`, plus the URL of the test the server has agreed to. */
export type Session = Options & {
  test: string;
  /** Send data over WebSockets instead of plain requests. */
  sockets: boolean;
  /** Far away, and plain requests work too: they take over if a socket fails. */
  distant?: boolean;
};

export type Phase = "ping" | "download" | "upload";

export interface Latency {
  /** Median round trip, ms. */
  median: number;
  min: number;
  max: number;
  /** Typical distance from the median, ms. A few spikes don't move it. */
  jitter: number;
  /** Probes far above the median, out of `count`. */
  spikes: number;
  count: number;
  /** What it usually lies between, ms: a tenth was lower and a tenth higher. Only
   * for the idle ping, and missing in tests from before it was measured. */
  low?: number;
  high?: number;
}

export interface Result {
  ping: Latency;
  /** Mbps (1 Mbps = 1,000,000 bits per second). */
  download: number;
  upload: number;
  /** Ping while the connection is busy; null if no probe got through. */
  downloadPing: Latency | null;
  uploadPing: Latency | null;
  /** All transfers had to share one connection, so fast links read low. */
  shared?: boolean;
  /** Other people's tests may have slowed this one. */
  crowded?: boolean;
}

/** What was measured before the upload failed. */
export type Half = Omit<Result, "upload" | "uploadPing" | "crowded">;

/** Live update: ms for the ping phase, Mbps for the others. */
export interface Progress {
  phase: Phase;
  value: number;
  /** Ms since data started flowing (0 for ping). */
  t: number;
}

/** Download speeds over one connection, all of them, and one again, in Mbps. */
export interface Single {
  first: number;
  all: number;
  again: number;
  /** Other people's tests may have slowed some of them. */
  crowded: boolean;
}
export interface SingleStep {
  step: 1 | 2 | 3;
  /** Mbps now. */
  value: number;
  /** Ms since this step's data started flowing. */
  t: number;
}

/** What is known about a long test besides its speeds, which come as progress. */
export interface Lasted {
  /** Other people's tests may have slowed a part of it. */
  crowded: boolean;
  /** All transfers had to share one connection. */
  shared: boolean;
}

/** Cumulative bytes received at a point in time (ms). */
export interface Sample {
  t: number;
  bytes: number;
}

/** Why a test didn't finish, where that is known: the site answered with an error,
 * it couldn't be reached, or data stopped moving. */
export type Failure = "site" | "reach" | "stall";

/** Speeds for the site's log, one for every half second. */
export interface Points {
  readonly points: number[];
}

export type WorkerMessage =
  | { type: "progress"; progress: Progress }
  /** Sent only with `log`, `leave`, `single` or `long`. */
  | { type: "opened"; test: string }
  | { type: "done"; result: Result; /** Set if the site keeps a log. */ curves?: { down: Points; up: Points } }
  | { type: "step"; step: SingleStep }
  /** Null if all transfers have to share one connection. */
  | { type: "compared"; found: Single | null }
  | { type: "lasted"; found: Lasted }
  | { type: "error"; message: string; refusal?: Refusal; failure?: Failure; /** Set if only the upload failed. */ partial?: Half };

/** Why the server wouldn't start a test, and when it might. */
export interface Refusal {
  reason: string;
  /** Seconds. */
  retryAfter: number;
}
