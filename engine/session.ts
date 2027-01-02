import type { Failure, Points, Refusal, Result } from "./types.ts";

/** The server or something in between answered no. Asking again won't help. */
export class StatusError extends Error {}
/** Connected, but data stopped moving. */
export class StalledError extends Error {}

export const failureOf = (e: unknown): Failure | undefined =>
  e instanceof StatusError ? "site"
  : e instanceof StalledError ? "stall"
  // What fetch throws without a connection, and what our time limits do.
  : e instanceof TypeError || (e as Error | undefined)?.name === "TimeoutError" ? "reach"
  : undefined;

export class RefusedError extends Error {
  refusal: Refusal;
  constructor(refusal: Refusal) {
    super(`The server refused the test: ${refusal.reason}`);
    this.refusal = refusal;
  }
}

/** Asks the server for a test and returns its URL. Limits apply only here. */
export async function openTest(server: string): Promise<string> {
  const res = await fetch(`${server}/api/test`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  // A proxy in between may answer with its own error page instead of JSON.
  const body = (await res.json().catch(() => null)) as { id?: unknown; reason?: unknown; retryAfter?: unknown } | null;
  if (res.ok && typeof body?.id === "string") return `${server}/api/test/${body.id}`;
  const wait = Number(body?.retryAfter);
  if (typeof body?.reason === "string") throw new RefusedError({ reason: body.reason, retryAfter: wait > 0 && wait < Infinity ? wait : 60 });
  // With a good status it wasn't this site that answered, but perhaps a Wi-Fi's sign-in page.
  throw new (res.ok ? Error : StatusError)(`The server answered HTTP ${res.status}`);
}

/** Speeds for the site's log: the latest one in every half second. */
export class Curve implements Points {
  readonly points: number[] = [];
  add(t: number, mbps: number): void {
    const at = Math.min(Math.floor(t / 500), 199);
    if (!(at >= 0) || !Number.isFinite(mbps)) return;
    // Answers can be more than half a second apart.
    while (this.points.length < at) this.points.push(this.points.at(-1) ?? 0);
    this.points[at] = Math.round(mbps * 10) / 10;
  }
}

/** Gives the site's log what was measured, which also ends the test. Nobody waits for it,
 * so a slow line gets time, and it goes on if the page is closed. Returns the number of the
 * record, or null if the site didn't say: it may have no log, or an older server. */
export async function logTest(test: string, result: Result, download: Points, upload: Points): Promise<string | null> {
  const body = JSON.stringify({ ...result, downloadCurve: download.points, uploadCurve: upload.points });
  const send = () => fetch(`${test}/result`, { method: "POST", body, keepalive: true, signal: AbortSignal.timeout(15_000) });
  // A connection can break once. If the first one did arrive, the server only says no to the second.
  const res = await send().catch((e) => (e instanceof TypeError ? send() : null)).catch(() => null);
  // The log may have been turned off since. Without an answer the result may still be on its
  // way, and ending the test would log it without one.
  if (res && !res.ok) await closeTest(test);
  if (res?.status !== 200) return null;
  const said = (await res.json().catch(() => null)) as { record?: unknown } | null;
  return typeof said?.record === "string" && /^[A-Z2-7]{26}$/.test(said.record) ? said.record : null;
}

/** Tells the site's log why there will be no result, and frees the test's place. */
export function leaveTest(test: string, why: "stopped" | "failed"): void {
  void fetch(`${test}?${why}`, { method: "DELETE", keepalive: true, signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

/** Frees the test's place on the server. It expires by itself if this fails. */
export async function closeTest(test: string): Promise<void> {
  await fetch(test, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(() => {});
}
