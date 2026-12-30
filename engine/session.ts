import type { Refusal, Result } from "./types.ts";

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
  throw new Error(`The server answered HTTP ${res.status}`);
}

/** Speeds for the site's log: the latest one in every half second. */
export class Curve {
  readonly points: number[] = [];
  add(t: number, mbps: number): void {
    const at = Math.min(Math.floor(t / 500), 99);
    if (!(at >= 0) || !Number.isFinite(mbps)) return;
    // Answers can be more than half a second apart.
    while (this.points.length < at) this.points.push(this.points.at(-1) ?? 0);
    this.points[at] = Math.round(mbps * 10) / 10;
  }
}

/** Gives the site's log what was measured, which also ends the test. */
export async function logTest(test: string, result: Result, download: Curve, upload: Curve): Promise<void> {
  const body = JSON.stringify({ ...result, downloadCurve: download.points, uploadCurve: upload.points });
  const res = await fetch(`${test}/result`, { method: "POST", body, signal: AbortSignal.timeout(2_000) }).catch(() => null);
  if (!res?.ok) await closeTest(test); // the log may have been turned off since
}

/** Tells the site's log why there will be no result, and frees the test's place. */
export function leaveTest(test: string, why: "stopped" | "failed"): void {
  void fetch(`${test}?${why}`, { method: "DELETE", keepalive: true, signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

/** Frees the test's place on the server. It expires by itself if this fails. */
export async function closeTest(test: string): Promise<void> {
  await fetch(test, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(() => {});
}
