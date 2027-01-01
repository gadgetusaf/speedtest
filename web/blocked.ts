/** The code that a server closes a WebSocket with once its owner has blocked this network.
 * Something in front of the site, such as a proxy, may use it for rules of its own. */
export const BLOCKED = 1008;
/** Either way it was done on purpose, so it is no dropout, and trying again leads nowhere. */
export const blockedText = "This site, or something in front of it, ended the connection on purpose. Most likely it doesn't accept connections from your network any more. Your own connection didn't drop. The site's privacy policy says whom to ask.";

/** Asking why more often than this would only add to the load. */
export const ASK_AGAIN = 3000;
/** A WebSocket that is refused doesn't say why, as when the block came while this device slept.
 * So this asks in the usual way. Null if there was no answer at all. */
export async function isBlocked(): Promise<boolean | null> {
  try {
    const r = await fetch("/api/monitor", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (r.status !== 403) return false;
    return ((await r.json().catch(() => null)) as { reason?: unknown } | null)?.reason === "blocked";
  } catch {
    return null;
  }
}
