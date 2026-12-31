import type { How } from "./verdict.ts";
import type { Refusal } from "../../engine/index.ts";

// What this page asks the finder. The key in each address shows that it may.

/** The key in the finder's link, or null. */
export const keyFrom = (hash: string): string | null => /^#([A-Z2-7]{26})$/.exec(hash)?.[1] ?? null;

export interface About {
  /** The owner's speed test site, or "" if the finder has none. */
  site: string;
  how: How;
  port: number;
  /** What its computer sends to itself, Mbps; 0 if unknown. */
  pace: number;
  vpn: boolean;
  /** This page is open on the finder's own computer. */
  same: boolean;
  /** Seconds until it closes; 0 if it stays open. */
  left: number;
}
export interface Line {
  download: number;
  upload: number;
  crowded: boolean;
  busy: boolean;
}

/** Its text is for people. */
export class HomeError extends Error {}
export const GONE = "The finder doesn't answer. Is this device in the same Wi-Fi? If its time is over, run “finder home” again and use the new link.";
export const OLD = "This link isn't valid any more. Run “finder home” again and use the new link.";

const amount = (v: unknown) => (typeof v === "number" && v > 0 && v <= 1_000_000 ? v : 0);

/** Only an address of a site, with nothing after it. The browser puts it in its own form, as
 * the finder can't for names with letters outside ASCII. */
export function cleanSite(v: unknown): string {
  try {
    if (typeof v !== "string" || !/^https?:\/\/[^/?#@\\\s]+$/i.test(v)) return "";
    return new URL(v).origin;
  } catch {
    return "";
  }
}

export function cleanAbout(from: unknown): About {
  const a = (typeof from === "object" && from !== null ? from : {}) as Record<string, unknown>;
  return {
    site: cleanSite(a.site),
    how: a.how === "cable" || a.how === "wifi" ? a.how : "unknown",
    port: amount(a.port), pace: amount(a.pace), left: amount(a.left),
    vpn: a.vpn === true, same: a.same === true,
  };
}

/** No answer at all, which may only be the phone changing to another access point. */
class GoneError extends HomeError {}

/** Gives up after `long`, as a request can hang for minutes where the Wi-Fi ends. */
async function ask(url: string, method = "GET", signal?: AbortSignal, long = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
  signal?.throwIfAborted();
  const own = new AbortController(); // AbortSignal.any is newer than some phones
  const stop = () => own.abort(signal?.reason);
  const timer = setTimeout(stop, long);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const res = await fetch(url, { method, cache: "no-store", signal: own.signal });
    if (res.status === 403) throw new HomeError(OLD);
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* not the finder's */ }
    return { status: res.status, body: typeof body === "object" && body !== null ? body as Record<string, unknown> : {} };
  } catch (e) {
    signal?.throwIfAborted();
    throw e instanceof HomeError ? e : new GoneError(GONE);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

export async function about(base: string, signal?: AbortSignal): Promise<About> {
  const { status, body } = await ask(`${base}/api/home`, "GET", signal);
  if (status !== 200) throw new HomeError(GONE);
  return cleanAbout(body);
}

function minutes(seconds: number): string {
  const n = Math.max(1, Math.ceil(seconds / 60));
  return n === 1 ? "a minute" : `${n} minutes`;
}

/** Why the finder doesn't let this phone test to it. */
export function phoneRefusal({ reason, retryAfter }: Refusal): string {
  switch (reason) {
    case "busy": return "Someone else at home is testing. Try again when they're done.";
    case "testing": return "The finder is testing its line by itself just now. Try again in a minute.";
    case "hourly": return `There were many tests in the last hour. The next can start in ${minutes(retryAfter)}.`;
    case "closed": return "The finder's time for this is over. Run “finder home” again and use the new link.";
    default: return `The finder can't test right now. Try again in ${minutes(retryAfter)}.`;
  }
}

/** Why the finder doesn't test its line. */
export function lineRefusal({ reason, retryAfter }: Refusal, text = ""): string {
  switch (reason) {
    case "hourly": return `The finder tested its line several times in the last hour, and each test uses data. The next can start in ${minutes(retryAfter)}.`;
    case "monthly": return `The finder has used up its data for this month${text ? ` (${text})` : ""}. Whoever runs it can change that with -monthly-gb.`;
    case "nosite": return "The finder has no speed test site, so it can't test its line.";
    default: return phoneRefusal({ reason, retryAfter });
  }
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((ok, no) => {
  signal.throwIfAborted();
  const stop = () => { clearTimeout(timer); no(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); ok(); }, ms);
  signal.addEventListener("abort", stop, { once: true });
});

/** Another phone may be testing: how long to wait for it, and between two looks. */
const PATIENCE = 90_000;
const LOOK = 1_000;
/** The finder gives up on a test before this. */
const LONGEST = 150_000;
/** How long the finder may be out of reach while it tests. It goes on without the phone. */
const AWAY = 20_000;

/** Lets the finder test its line, and waits for the result. */
export async function testLine(base: string, signal: AbortSignal, onwait: (waiting: boolean) => void, look = LOOK, patience = PATIENCE, away = AWAY): Promise<Line> {
  const begun = performance.now();
  let id = "";
  for (;;) {
    const { status, body } = await ask(`${base}/api/line`, "POST", signal);
    if (status === 202 && typeof body.id === "string" && /^[A-Z2-7]{1,40}$/.test(body.id)) {
      id = body.id;
      break;
    }
    const why: Refusal = { reason: String(body.reason), retryAfter: amount(body.retryAfter) || 60 };
    if (!["busy", "testing"].includes(why.reason) || performance.now() - begun > patience) throw new HomeError(lineRefusal(why, typeof body.text === "string" ? body.text.slice(0, 60) : ""));
    onwait(true);
    await pause(look * 3, signal);
  }
  onwait(false);
  const mine = `${base}/api/line/${id}`;
  try {
    let lost = 0; // since when it doesn't answer
    for (const from = performance.now(); ; ) {
      await pause(look, signal);
      // A phone that slept through the end still gets this last look.
      const late = performance.now() - from > LONGEST;
      let found;
      try {
        found = await ask(mine, "GET", signal, 5_000);
      } catch (e) {
        lost ||= performance.now();
        if (!(e instanceof GoneError) || performance.now() - lost > away) throw e;
        continue;
      }
      lost = 0;
      const { status, body } = found;
      if (status !== 200) break;
      if (body.state === "failed") throw new HomeError(`The finder couldn't test its line: ${String(body.text ?? "it isn't known why").slice(0, 200)}.`);
      const [download, upload] = [amount(body.down), amount(body.up)];
      if (body.state === "done") {
        if (!download || !upload) break;
        return { download, upload, crowded: body.crowded === true, busy: body.busy === true };
      }
      if (late) break;
    }
  } catch (e) {
    if (signal.aborted) void fetch(mine, { method: "DELETE", keepalive: true }).catch(() => {});
    throw e;
  }
  throw new HomeError("The finder lost its test of the line. Try again.");
}
