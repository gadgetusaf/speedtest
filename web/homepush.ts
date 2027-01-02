/** What the service worker does when a message about homes arrives. The message is empty, so
 * this asks the site how each home is. Only sw.ts may import this: code shared with the page
 * would become a file of its own, which a service worker can't load. */

const DB = "speedtest-homes"; // as in homenews.ts
const TABLE = "homes";
const PATIENCE = 8000; // browsers give a message little time
interface Watched { id: string; read: string; name: string; news: string }
interface Alive { heard?: unknown; silent?: unknown; away?: unknown }

function run<T>(mode: IDBTransactionMode, use: (t: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((ok, no) => {
    const opening = indexedDB.open(DB, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(TABLE, { keyPath: "id" });
    opening.onerror = () => no(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const change = db.transaction(TABLE, mode);
      const asked = use(change.objectStore(TABLE));
      change.oncomplete = () => { db.close(); ok(asked.result); };
      change.onerror = change.onabort = () => { db.close(); no(change.error); };
    };
  });
}
export const kept = {
  all: () => run<Watched[]>("readonly", (t) => t.getAll()),
  /** Only if the page didn't remove it meanwhile. */
  async put(w: Watched) {
    if (await run("readonly", (t) => t.getKey(w.id))) await run("readwrite", (t) => t.put(w));
  },
};

const time = (v: unknown): v is number => typeof v === "number" && v > 0 && v <= 8.64e15;
/** With the day, as a phone may have been off for long. */
const clock = (at: number) => new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

/** Null if this home isn't what the message was about. */
export function newsOf(w: Watched, a: Alive | null): { news: string; body: string } | null {
  if (!a || !time(a.heard) || (a.silent !== true && a.silent !== false)) return null;
  const away = Array.isArray(a.away) && a.away.length === 2 && a.away.every(time) ? (a.away as [number, number]) : null;
  const [news, body] = a.silent
    ? [`silent ${a.heard}`, `Not heard from since ${clock(a.heard)}.`]
    : away ? [`back ${away[1]}`, `Back in touch. It was silent from ${clock(away[0])} to ${clock(away[1])}.`] : ["", ""];
  return news && news !== w.news ? { news, body } : null;
}

/** News takes the place of older news, which browsers do in silence unless told to `renotify`.
 * TypeScript doesn't know that one. */
type Show = (title: string, options: NotificationOptions & { renotify: boolean }) => Promise<void>;
/** Always shows something, or browsers take the permission away. */
export async function onPush(show: Show, store: Pick<typeof kept, "all" | "put"> = kept): Promise<void> {
  const homes = await store.all().catch(() => []);
  const found = await Promise.all(homes.map(async (w) => {
    const a = await fetch("/api/home/alive", { headers: { "X-Home": w.id, "X-Home-Read": w.read }, cache: "no-store", signal: AbortSignal.timeout(PATIENCE) })
      .then((r) => (r.ok ? (r.json() as Promise<Alive>) : null)).catch(() => null);
    return { w, news: newsOf(w, a) };
  }));
  const fresh = found.flatMap(({ w, news }) => (news ? [{ w, ...news }] : []));
  if (!fresh.length) return show("News from one of your homes", { body: "Open the page to see how they are.", tag: "homes", renotify: true, icon: "/icon-192.png" });
  for (const { w, news, body } of fresh) {
    await show(w.name, { body, tag: `home-${w.id}`, renotify: true, icon: "/icon-192.png" });
    await store.put({ ...w, news }).catch(() => {});
  }
}

/** Browsers replace the address for messages now and then. The page notices that too, but
 * nobody may open it before the next silence. */
export async function onNewAddress(subscribe: () => Promise<{ endpoint: string } | null>, store: Pick<typeof kept, "all"> = kept): Promise<void> {
  const homes = await store.all().catch(() => []);
  const now = homes.length ? await subscribe().catch(() => null) : null;
  if (!now) return;
  await Promise.all(homes.map((w) => fetch("/api/home/push", {
    method: "POST", headers: { "X-Home": w.id, "X-Home-Read": w.read }, body: JSON.stringify({ endpoint: now.endpoint, on: true }), signal: AbortSignal.timeout(PATIENCE),
  }).catch(() => null)));
}
