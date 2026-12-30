/** Messages about homes, in the page. The service worker shows them: see homepush.ts. */
import { fromBase64, type Home, HomeError, nameOf, type Secrets, setPush, type View } from "./homes.ts";
import { askPermission } from "./alerts.ts";

/** Where the service worker finds which homes this browser wants messages about. It can't
 * read the page's other storage. homepush.ts has the same names: it is a file of its own, so
 * the two can't share code. */
const DB = "speedtest-homes";
const TABLE = "homes";
/** What the worker needs, and nothing that could open what a home sends. */
export interface Watched { id: string; read: string; name: string; /** The last news shown. */ news: string }

function table<T>(mode: IDBTransactionMode, use: (t: IDBObjectStore) => IDBRequest<T>): Promise<T> {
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

/** The worker makes the same from what the site tells it. */
export const newsKey = (v: Pick<View, "silent" | "heard" | "away">) => (v.silent ? `silent ${v.heard}` : v.away ? `back ${v.away[1]}` : "");

export const canPush = () => typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in globalThis && typeof Notification !== "undefined";
/** iPads say that they are Macs. */
export const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export type Outcome = "ok" | "denied" | "unsupported" | "unknown" | "full" | "failed";
export const OUTCOME: Record<Outcome, string> = {
  ok: "You'll get a message when this home goes silent for 5 minutes, and when it is back.",
  denied: "Your browser doesn't allow messages from this site. You can change that in its settings for this site.",
  unsupported: "This browser can't get messages from websites.",
  unknown: "This site can't send messages to this browser.",
  full: "Too many devices get messages about this home already.",
  failed: "That didn't work. Try again in a while.",
};

const same = (a: ArrayBuffer | null | undefined, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);
async function subscribe(key: string): Promise<string> {
  const worker = await navigator.serviceWorker.getRegistration();
  if (!worker) throw new Error("no service worker");
  const mine = fromBase64(key);
  const old = await worker.pushManager.getSubscription();
  if (old && same(old.options.applicationServerKey, mine)) return old.endpoint;
  await old?.unsubscribe(); // it only takes messages signed with another key
  return (await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: mine })).endpoint;
}

/** Only call this from a click, as it may ask for permission. */
export async function turnOn(home: Home, s: Secrets, v: View): Promise<{ how: Outcome; endpoint?: string }> {
  if (!canPush()) return { how: "unsupported" };
  if ((await askPermission()) !== "granted") return { how: "denied" };
  try {
    const endpoint = await subscribe(v.push);
    const how = await setPush(s, endpoint, true);
    if (how !== "ok") return { how };
    await table("readwrite", (t) => t.put({ id: s.id, read: s.read, name: nameOf(home), news: newsKey(v) } satisfies Watched));
    return { how, endpoint };
  } catch {
    return { how: "failed" };
  }
}

/** `last` says that no other home here has messages. Unless `anyway`, it fails if the site
 * can't be told, as the messages would still come. */
export async function turnOff(home: Home, s: Secrets, last: boolean, anyway: boolean): Promise<void> {
  if (home.push) await setPush(s, home.push, false).catch((e: unknown) => {
    if (!anyway && !(e instanceof HomeError && e.why === "gone")) throw e;
  });
  await table("readwrite", (t) => t.delete(s.id)).catch(() => {});
  if (last) await navigator.serviceWorker?.getRegistration().then((w) => w?.pushManager?.getSubscription()).then((x) => x?.unsubscribe()).catch(() => {});
}

/** Browsers change the address now and then, and a site may have lost its key. Returns the
 * address that works now, or null if messages have ended. */
export async function renew(home: Home, s: Secrets, v: View): Promise<string | null> {
  if (!v.push || !canPush() || Notification.permission !== "granted") return null;
  const endpoint = await subscribe(v.push);
  const how = await setPush(s, endpoint, true); // also if it is the same: the site may have lost it
  if (how === "ok" && endpoint !== home.push) await setPush(s, home.push!, false).catch(() => {});
  return how === "ok" ? endpoint : null;
}
export async function rename(id: string, name: string): Promise<void> {
  const w = (await table("readonly", (t) => t.get(id))) as Watched | undefined;
  if (w) await table("readwrite", (t) => t.put({ ...w, name }));
}
