// Lets the page open without internet, showing saved tests. The server is always
// asked first, so updates and settings are never held back by a saved copy.
// Built to /sw.js. Test traffic must not pass through here: it would add delay.
import { onNewAddress, onPush } from "./homepush.ts"; // the only import there may be; it says why

interface Extendable extends Event { waitUntil(p: Promise<unknown>): void }
interface InstallEvent extends Extendable { addRoutes?(r: object): Promise<void> }
interface FetchEvent extends Extendable { request: Request; clientId?: string; resultingClientId?: string; respondWith(r: Promise<Response>): void }
interface NotificationClick extends Extendable { notification: Notification }
interface Client { id?: string; url?: string; focus(): Promise<unknown> }
interface AddressChange extends Extendable {
  oldSubscription?: PushSubscription | null;
  newSubscription?: PushSubscription | null;
}
const worker = self as unknown as {
  registration: ServiceWorkerRegistration;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void>; matchAll(o: object): Promise<Client[]>; openWindow(url: string): Promise<unknown> };
  addEventListener<E>(type: string, on: (e: E) => void): void;
};

const PATIENCE = 4000; // ms, before a dead but connected network counts as offline

let saving = Promise.resolve();
/** One save at a time, or two releases could drop each other. */
const store = (opens = "") => (saving = saving.catch(() => {}).then(() => save(opens)));

/** Files of earlier versions that open pages may still ask for. Only /assets/, so that no old
 * page or script is ever found here. */
const EARLIER = "earlier";

/** If a page is open that may be of an earlier version. `opens` is one that comes fresh from the server. */
async function othersOpen(opens: string): Promise<boolean> {
  if (fromSaved.has(opens)) return true;
  const pages = await worker.clients.matchAll({ type: "window", includeUncontrolled: true }).catch(() => []);
  return pages.some((p) => p.id !== opens);
}

async function keepAssets(version: string): Promise<void> {
  const from = await caches.open(version);
  const to = await caches.open(EARLIER);
  for (const asset of await from.keys()) {
    const { pathname } = new URL(asset.url);
    const file = pathname.startsWith("/assets/") ? await from.match(asset) : undefined;
    if (file) await to.put(pathname, file);
  }
}

/** Saves one complete version of the page, then drops the others. A page that is still open
 * keeps its scripts: it starts one for each test, and the server may only have newer ones. */
async function save(opens: string): Promise<void> {
  const get = async (path: string) => {
    const r = await fetch(path, { cache: "no-cache" });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    if (r.redirected) throw new Error(`${path}: sent elsewhere`); // to a sign-in page, say
    return r;
  };
  const files = new Map<string, Response>();
  // Files name others as /assets/x.js or assets/x.js, and a script its neighbors as ./x.js.
  const named = (code: string) => [...code.matchAll(/(?:\bassets\/|["'`]\.\/)([\w.-]+\.(?:js|css))/g)].map((m) => `/assets/${m[1]}`);
  // The names of scripts and styles change with their content, so the page alone tells a version.
  // The privacy policy can change by itself; see below.
  const home = await get("/");
  files.set("/", home.clone());
  const page = await home.text();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(page));
  const name = `page-${[...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const missing: string[] = [];
  const seen = new Set<string>();
  // Scripts name more files: the tools, and the test itself, which runs in one that only another names.
  for (let wanted = ["/", "/privacy", "/icon.svg", "/icon-192.png", "/site.webmanifest", ...named(page)]; wanted.length; ) {
    const fresh = [...new Set(wanted)].filter((p) => !seen.has(p));
    for (const p of fresh) seen.add(p);
    wanted = (await Promise.all(fresh.map(async (p) => {
      // An earlier save may have been cut short, so look at each file.
      const saved = await caches.match(p, { cacheName: name });
      if (!saved) {
        missing.push(p);
        if (!files.has(p)) files.set(p, await get(p));
      }
      return p.startsWith("/assets/") && p.endsWith(".js") ? named(await (saved ?? files.get(p)!.clone()).text()) : [];
    }))).flat();
  }
  const cache = await caches.open(name);
  await Promise.all(missing.map((p) => cache.put(p, files.get(p)!)));
  const others = (await caches.keys()).filter((n) => n !== name);
  const inUse = others.length > 0 && (await othersOpen(opens));
  for (const old of others) {
    if (inUse && old === EARLIER) continue;
    if (inUse) await keepAssets(old).catch(() => {}); // without room, the new version matters more
    await caches.delete(old);
  }
  // The policy names the owner's settings, which can change while the page stays the same.
  if (!missing.includes("/privacy")) await get("/privacy").then(async (now) => {
    const had = await caches.match("/privacy", { cacheName: name });
    if ((await now.clone().text()) !== (await had?.text())) await cache.put("/privacy", now);
  }).catch(() => {});
}

/** Storage that can't be read counts as empty. */
const find = (path: string) => caches.match(path).catch(() => undefined);

/** Open pages that came from a saved copy, by the browser's id for them. */
const fromSaved = new Set<string>();

/** `opens` is the id of the page this request opens, `from` of the one that asks. */
async function serverFirst(request: Request, path: string, opens = "", from = ""): Promise<Response> {
  const saved = await find(path);
  if (!saved) return fetch(request);
  // The rest of a saved page comes from the same copy: its parts then fit each other,
  // and a dead network isn't waited for again with every file.
  if (!opens && fromSaved.has(from)) return saved;
  const useSaved = () => {
    if (opens) fromSaved.add(opens);
    return saved;
  };
  try {
    const r = await Promise.race([fetch(request), new Promise<never>((_, no) => setTimeout(() => no(new Error("too slow")), PATIENCE))]);
    return r.status >= 500 ? useSaved() : r; // the proxy is up but the server isn't
  } catch {
    return useSaved();
  }
}

worker.addEventListener<InstallEvent>("install", (e) => {
  // Where the browser can, keep test traffic away from here altogether.
  e.waitUntil(Promise.all([e.addRoutes?.({ condition: { urlPattern: "/api/*" }, source: "network" }).catch(() => {}), store(), worker.skipWaiting()]));
});
worker.addEventListener<Extendable>("activate", (e) => e.waitUntil(worker.clients.claim()));

worker.addEventListener<FetchEvent>("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname === "/healthz") return;
  if (url.pathname.startsWith("/assets/")) {
    // Their names change with their content, so a saved one is always right.
    e.respondWith(find(url.pathname).then((r) => r ?? fetch(e.request)));
    return;
  }
  e.respondWith(serverFirst(e.request, url.pathname, e.request.mode === "navigate" ? e.resultingClientId : "", e.clientId));
  if (e.request.mode === "navigate" && url.pathname === "/") e.waitUntil(store(e.resultingClientId).catch(() => {}));
});

worker.addEventListener<Extendable>("push", (e) => e.waitUntil(onPush((title, options) => worker.registration.showNotification(title, options))));

worker.addEventListener<AddressChange>("pushsubscriptionchange", (e) => e.waitUntil(onNewAddress(async () => {
  const key = e.oldSubscription?.options.applicationServerKey;
  return e.newSubscription ?? (key ? worker.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null);
})));

worker.addEventListener<NotificationClick>("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(worker.clients.matchAll({ type: "window" }).then((all) => {
    const page = all.find((c) => !c.url || new URL(c.url).pathname === "/"); // not the privacy page
    return page ? page.focus() : worker.clients.openWindow("/");
  }));
});
