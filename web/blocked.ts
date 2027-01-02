/** The code that a server closes a WebSocket with once its owner has blocked this network.
 * Something in front of the site, such as a proxy, may use it for rules of its own. */
export const BLOCKED = 1008;
/** The code a server closes with when it stops in an orderly way. Older ones don't. */
export const GOING_AWAY = 1001;
/** Either way it was done on purpose, so it is no dropout, and trying again leads nowhere. */
export const blockedText = "This site, or something in front of it, ended the connection on purpose. Most likely it doesn't accept connections from your network any more. Your own connection didn't drop. The site's privacy policy says whom to ask.";

/** Asking why more often than this would only add to the load. */
export const ASK_AGAIN = 3000;
/** A WebSocket that is refused doesn't say why, as when the block came while this device slept.
 * So this asks in the usual way. "works": the site itself said that this address is for
 * WebSockets; "other": an error, perhaps from a proxy. Null if there was no answer at all. */
export async function askSite(): Promise<"blocked" | "works" | "other" | null> {
  try {
    const r = await fetch("/api/monitor", { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (r.status === 426) return "works";
    if (r.status !== 403) return "other";
    return ((await r.json().catch(() => null)) as { reason?: unknown } | null)?.reason === "blocked" ? "blocked" : "other";
  } catch {
    return null;
  }
}
/** Null if there was no answer at all. */
export async function isBlocked(): Promise<boolean | null> {
  const said = await askSite();
  return said && said === "blocked";
}
