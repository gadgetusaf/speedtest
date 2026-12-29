import type { Refusal } from "./types.ts";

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

/** Frees the test's place on the server. It expires by itself if this fails. */
export async function closeTest(test: string): Promise<void> {
  await fetch(test, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(() => {});
}
