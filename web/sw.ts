// Lets the page open without internet, showing saved tests. The server is always
// asked first, so updates and settings are never held back by a saved copy.
// Built to /sw.js. Test traffic must not pass through here: it would add delay.
import { onNewAddress, onPush } from "./homepush.ts"; // the only import there may be; it says why

interface Extendable extends Event { waitUntil(p: Promise<unknown>): void }
interface InstallEvent extends Extendable { addRoutes?(r: object): Promise<void> }
interface FetchEvent extends Extendable { request: Request; respondWith(r: Promise<Response>): void }
interface NotificationClick extends Extendable { notification: Notification }
interface Client { focus(): Promise<unknown> }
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
const store = () => (saving = saving.catch(() => {}).then(save));

/** Saves one complete version of the page, then drops the others. */
async function save(): Promise<void> {
  const get = async (path: string) => {
    const r = await fetch(path, { cache: "no-cache" });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r;
  };
  const files = new Map<string, Response>();
  const text = async (path: string) => {
    const r = await get(path);
    files.set(path, r.clone());
    return r.text();
  };
  const named = (code: string) => [...code.matchAll(/\bassets\/[\w.-]+\.(?:js|css)/g)].map((m) => `/${m[0]}`);
  const page = (await text("/")) + (await text("/index.js"));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(page));
  const name = `page-${[...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const missing: string[] = [];
  const seen = new Set<string>();
  // Scripts name more files: the test itself runs in one that only another names.
  for (let wanted = ["/", "/index.js", "/privacy", "/icon.svg", "/icon-192.png", "/site.webmanifest", ...named(page)]; wanted.length; ) {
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
  for (const old of await caches.keys()) if (old !== name) await caches.delete(old);
}

/** Storage that can't be read counts as empty. */
const find = (path: string) => caches.match(path).catch(() => undefined);

async function serverFirst(request: Request, path: string): Promise<Response> {
  const saved = await find(path);
  if (!saved) return fetch(request);
  try {
    const r = await Promise.race([fetch(request), new Promise<never>((_, no) => setTimeout(() => no(new Error("too slow")), PATIENCE))]);
    return r.status >= 500 ? saved : r; // the proxy is up but the server isn't
  } catch {
    return saved;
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
  e.respondWith(serverFirst(e.request, url.pathname));
  if (e.request.mode === "navigate" && url.pathname === "/") e.waitUntil(store().catch(() => {}));
});

worker.addEventListener<Extendable>("push", (e) => e.waitUntil(onPush((title, options) => worker.registration.showNotification(title, options))));

worker.addEventListener<AddressChange>("pushsubscriptionchange", (e) => e.waitUntil(onNewAddress(async () => {
  const key = e.oldSubscription?.options.applicationServerKey;
  return e.newSubscription ?? (key ? worker.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null);
})));

worker.addEventListener<NotificationClick>("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(worker.clients.matchAll({ type: "window" }).then((c) => (c[0] ? c[0].focus() : worker.clients.openWindow("/"))));
});
