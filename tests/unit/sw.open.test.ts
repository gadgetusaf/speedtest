// A new version of the site while an older page is still open, and what must never be saved.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const HOME = "https://speed.test";
let copies = 0;
const release = (v: string): Record<string, string> => ({
  "/": `<script src="/assets/page-${v}.js"></script><link href="/assets/index-${v}.css">`, [`/assets/page-${v}.js`]: `new Worker("/assets/worker-${v}.js")`,
  "/privacy": v, "/icon.svg": v, "/icon-192.png": v, "/site.webmanifest": v,
  [`/assets/index-${v}.css`]: `css ${v}`, [`/assets/worker-${v}.js`]: `worker ${v}`,
});
const pathOf = (what: string | { url: string }) => new URL(typeof what === "string" ? what : what.url, HOME).pathname;

async function start(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const on = new Map<string, (e: unknown) => void>();
  const saved = new Map<string, Map<string, Response>>();
  const w = {
    saved,
    site: release("one"),
    windows: [] as { id?: string; url?: string; focus?(): Promise<unknown> }[],
    opened: [] as string[],
    /** `_save` if the worker asks for its saved copy, not for a page. */
    answer: (path: string, _save: boolean): Response => new Response(w.site[path] ?? "", { status: path in w.site ? 200 : 404 }),
    async send(type: string, more: object = {}) {
      const waits: Promise<unknown>[] = [];
      let answer: Promise<Response> | undefined;
      on.get(type)!({ ...more, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => { answer = p; } });
      const text = await (await answer)?.text();
      await Promise.all(waits);
      return text;
    },
    get: (path: string, clientId = "") => w.send("fetch", { request: { url: HOME + path, method: "GET", mode: "cors" }, clientId }),
    /** Opens the page in a window with this id. */
    open: (id: string) => {
      w.windows.push({ id });
      return w.send("fetch", { request: { url: `${HOME}/`, method: "GET", mode: "navigate" }, resultingClientId: id });
    },
  };
  const fakes: Record<string, unknown> = {
    self: {
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => w.windows, openWindow: async (url: string) => void w.opened.push(url) },
      addEventListener: (type: string, f: (e: unknown) => void) => on.set(type, f),
    },
    location: new URL(HOME),
    fetch: async (what: string | { url: string }) => w.answer(pathOf(what), typeof what === "string"),
    caches: {
      keys: async () => [...saved.keys()],
      delete: async (name: string) => saved.delete(name),
      match: async (path: string, o?: { cacheName?: string }) => {
        for (const [name, files] of saved) if ((o?.cacheName ?? name) === name && files.has(path)) return files.get(path)!.clone();
        return undefined;
      },
      open: async (name: string) => {
        if (!saved.has(name)) saved.set(name, new Map());
        const files = saved.get(name)!;
        return {
          put: async (path: string, r: Response) => void files.set(path, new Response(await r.text())),
          keys: async () => [...files.keys()].map((path) => ({ url: HOME + path })),
          match: async (r: { url: string }) => files.get(pathOf(r))?.clone(),
        };
      },
    },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name)));
  }
  await import(`../../web/sw.ts?open=${copies++}`);
  await w.send("install");
  return w;
}

test("a page that is still open can start its tests after the site was updated", async (t) => {
  const w = await start(t);
  await w.open("old");
  w.site = release("two"); // the server has only this now
  await w.open("new");
  assert.equal(await w.get("/assets/worker-one.js", "old"), "worker one");
  assert.equal(await w.get("/assets/worker-two.js", "new"), "worker two");
  // Offline, only the new version opens.
  w.answer = () => new Response("", { status: 503 });
  assert.equal(await w.open("offline"), release("two")["/"]);
});

test("a new worker leaves open pages their scripts, too", async (t) => {
  const w = await start(t);
  await w.open("old");
  w.site = release("two");
  await w.send("install");
  assert.equal(await w.get("/assets/worker-one.js", "old"), "worker one");
});

test("a saved page keeps its scripts, though the server came back with newer ones", async (t) => {
  const w = await start(t);
  const working = w.answer;
  w.site = release("two");
  w.answer = (path, save) => (save ? working(path, save) : new Response("", { status: 502 }));
  assert.equal(await w.open("old"), release("one")["/"]);
  w.answer = working;
  assert.equal(await w.get("/assets/worker-one.js", "old"), "worker one");
});

test("earlier files go once no older page is open", async (t) => {
  const w = await start(t);
  await w.open("old");
  w.site = release("two");
  await w.open("new");
  assert.equal(w.saved.size, 2);
  w.windows = [];
  await w.open("later");
  assert.equal(w.saved.size, 1);
  assert.equal([...w.saved.values()][0]!.get("/assets/worker-one.js"), undefined);
});

test("a sign-in page never takes the place of the saved page", async (t) => {
  const w = await start(t);
  const working = w.answer;
  w.answer = (path, save) => (path === "/" ? Object.defineProperty(new Response("Sign in"), "redirected", { value: true }) : working(path, save));
  await w.open("a");
  w.answer = () => new Response("", { status: 503 });
  assert.equal(await w.open("b"), release("one")["/"]);
});

test("clicking a message brings the speed test forward, not the privacy page", async (t) => {
  const w = await start(t);
  const front: string[] = [];
  const page = (path: string) => ({ url: HOME + path, focus: async () => front.push(path) });
  const click = () => w.send("notificationclick", { notification: { close() {} } });
  w.windows = [page("/privacy")];
  await click();
  assert.deepEqual([front, w.opened], [[], ["/"]]);
  w.windows.push(page("/"));
  await click();
  assert.deepEqual([front, w.opened], [["/"], ["/"]]);
});
