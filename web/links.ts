/**
 * Short links to results, on sites that keep them. The server stores the packed
 * result; this browser keeps the key that can delete it again.
 */
import { type Entry, encode } from "./record.ts";

export interface ShortLink {
  /** The packed result, as in the long link. */
  data: string;
  code: string;
  key: string;
  /** Ms since 1970. */
  until: number;
}
type Store = Pick<Storage, "getItem" | "setItem">;
export const LINKS_KEY = "speedtest.links";
const MOST = 500;

export function loadLinks(store: Store, now = Date.now()): ShortLink[] {
  try {
    const all: unknown = JSON.parse(store.getItem(LINKS_KEY) ?? "[]");
    if (!Array.isArray(all)) return [];
    return all.filter((l): l is ShortLink =>
      typeof l?.data === "string" && /^[a-z2-7]{8}$/.test(l.code) && typeof l.key === "string" && typeof l.until === "number" && l.until > now);
  } catch {
    return [];
  }
}
function keep(store: Store, links: ShortLink[]): void {
  try {
    store.setItem(LINKS_KEY, JSON.stringify(links.slice(0, MOST)));
  } catch {
    // The link still works, but only its time ends it.
  }
}
export const linkFor = (store: Store, entry: Entry) => loadLinks(store).find((l) => l.data === encode(entry));

const timeout = () => AbortSignal.timeout(10_000);

/** Asks the server for a short link. Throws what to tell the person. */
export async function makeLink(store: Store, entry: Entry): Promise<ShortLink> {
  const data = encode(entry);
  const res = await fetch("/api/links", { method: "POST", body: data, signal: timeout() }).catch(() => null);
  if (res?.status === 429) throw new Error("You've made a lot of short links. Delete some or try again later, or copy the long link.");
  if (res?.status === 403) throw new Error("This site doesn't accept short links from your network. The long link works.");
  const made = (await res?.json().catch(() => null)) as Partial<ShortLink> | null;
  if (!res?.ok || !made || !/^[a-z2-7]{8}$/.test(made.code ?? "") || !made.key || !made.until) throw new Error("The short link couldn't be made. The long link works.");
  const link = { data, code: made.code!, key: made.key, until: made.until };
  keep(store, [link, ...loadLinks(store)]);
  return link;
}

/** Forgets a link here that the server doesn't have any more, as its owner may have deleted it.
 * True if so. Asking to delete it without its key does nothing to a link that is still there,
 * and is the only way to ask: where /r/ leads to, a page can't see. */
export async function dropGone(store: Store, link: ShortLink): Promise<boolean> {
  const res = await fetch(`/api/links/${link.code}`, { method: "DELETE", signal: timeout() }).catch(() => null);
  if (res?.status !== 204) return false; // also if nobody could be asked
  keep(store, loadLinks(store).filter((l) => l.code !== link.code));
  return true;
}

export async function deleteLink(store: Store, link: ShortLink): Promise<void> {
  const res = await fetch(`/api/links/${link.code}`, { method: "DELETE", headers: { "X-Link-Key": link.key }, signal: timeout() }).catch(() => null);
  if (!res?.ok) throw new Error("The short link couldn't be deleted. Try again later.");
  keep(store, loadLinks(store).filter((l) => l.code !== link.code));
}
