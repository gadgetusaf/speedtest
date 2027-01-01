// How the offline worker finds every file of a page, and how visitors move to it from the one
// before, which took the page's script for /index.js.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const HOME = "https://speed.test";
type Files = Record<string, string>;
const SAME = { "/icon.svg": "svg", "/icon-192.png": "png", "/site.webmanifest": "{}" };
/** As the site was built when the script had a fixed name. */
const before: Files = {
  ...SAME, "/": '<script type="module" src="/index.js"></script><link rel="stylesheet" href="/assets/index-old.css">', "/privacy": "old",
  "/index.js": 'import "./assets/engine-old.js"', "/assets/index-old.css": "old css",
  "/assets/engine-old.js": "new Worker(new URL(`/assets/worker-old.js`,import.meta.url))", "/assets/worker-old.js": "old test",
};
/** As it is built now: the tools are in files that only other scripts name, in each way the bundler does. */
const now: Files = {
  ...SAME, "/": '<script type="module" src="/assets/index-new.js"></script><link rel="stylesheet" href="/assets/index-new.css">', "/privacy": "new",
  "/assets/index-new.js": 'const d=["assets/later-new.css"];import{a}from"./engine-new.js";go(()=>import(`./later-new.js`),d)', "/assets/index-new.css": "new css",
  "/assets/engine-new.js": "new Worker(new URL(`/assets/worker-new.js`,import.meta.url))", "/assets/worker-new.js": "new test",
  "/assets/later-new.js": "import {b} from './shared-new.js'; import './index-new.js'", "/assets/later-new.css": "tools css", "/assets/shared-new.js": "shared",
};
const NEW = "../../web/sw.ts";
const OLD = "./fixtures/old-sw.js";
let copies = 0;

async function browser(t: TestContext, site: Files) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = new Map<string, Map<string, string>>();
  const pathOf = (what: string | { url: string }) => new URL(typeof what === "string" ? what : what.url, HOME).pathname;
  let on = new Map<string, (e: unknown) => void>();
  const b = {
    site, online: true, windows: [] as { id: string }[],
    /** The path of each saved file. */
    files: () => [...saved.values()].flatMap((f) => [...f.keys()]).sort(),
    /** Starts a worker in place of the one there is, as the browser does once it is installed. */
    async use(file: string) {
      const was = on;
      on = new Map();
      await import(`${file}?names=${copies++}`);
      try {
        await b.send("install");
      } catch (e) {
        on = was;
        throw e;
      }
    },
    async send(type: string, more: object = {}) {
      const waits: Promise<unknown>[] = [];
      let answer: Promise<Response> | undefined;
      on.get(type)!({ ...more, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => { answer = p; } });
      const r = await answer;
      const body = r && (r.ok ? await r.text() : r.status);
      await Promise.all(waits);
      return body;
    },
    get: (path: string, clientId = "") => b.send("fetch", { request: { url: HOME + path, method: "GET", mode: "cors" }, clientId }),
    open(id: string) {
      b.windows.push({ id });
      return b.send("fetch", { request: { url: `${HOME}/`, method: "GET", mode: "navigate" }, resultingClientId: id });
    },
  };
  const fakes: Record<string, unknown> = {
    self: { skipWaiting: async () => {}, clients: { claim: async () => {}, matchAll: async () => b.windows }, addEventListener: (type: string, f: (e: unknown) => void) => on.set(type, f) },
    location: new URL(HOME),
    fetch: async (what: string | { url: string }) => {
      if (!b.online) throw new TypeError("Failed to fetch");
      const path = pathOf(what);
      return new Response(b.site[path] ?? "", { status: path in b.site ? 200 : 404 });
    },
    caches: {
      keys: async () => [...saved.keys()],
      delete: async (name: string) => saved.delete(name),
      match: async (path: string, o?: { cacheName?: string }) => {
        for (const [name, files] of saved) if ((o?.cacheName ?? name) === name && files.has(path)) return new Response(files.get(path));
        return undefined;
      },
      open: async (name: string) => {
        if (!saved.has(name)) saved.set(name, new Map());
        const files = saved.get(name)!;
        return {
          put: async (path: string, r: Response) => void files.set(path, await r.text()),
          keys: async () => [...files.keys()].map((path) => ({ url: HOME + path })),
          match: async (r: { url: string }) => (files.has(pathOf(r)) ? new Response(files.get(pathOf(r))) : undefined),
        };
      },
    },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const was = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (was ? Object.defineProperty(globalThis, name, was) : Reflect.deleteProperty(globalThis, name)));
  }
  return b;
}
/** A visitor from before the change, with the old worker and its saved page. */
async function visitor(t: TestContext) {
  const b = await browser(t, before);
  await b.use(OLD);
  assert.deepEqual(b.files(), Object.keys(before).sort());
  b.site = now;
  return b;
}

test("saves every file, also those that only another script names", async (t) => {
  const b = await browser(t, now);
  await b.use(NEW);
  assert.deepEqual(b.files(), Object.keys(now).sort());
  b.online = false;
  for (const [path, body] of Object.entries(now)) assert.equal(await b.get(path), body, path);
});

test("old worker, new site: the new page opens, and offline the old one still does, whole", async (t) => {
  const b = await visitor(t);
  assert.equal(await b.open("a"), now["/"]);
  for (const path of ["/assets/index-new.js", "/assets/later-new.js", "/assets/worker-new.js"]) assert.equal(await b.get(path, "a"), now[path]);
  b.online = false;
  assert.equal(await b.open("b"), before["/"]);
  for (const path of ["/index.js", "/assets/index-old.css", "/assets/worker-old.js"]) assert.equal(await b.get(path, "b"), before[path]);
});

test("new worker, old saved page: the new page takes its place, and a page still open keeps its files", async (t) => {
  const b = await visitor(t);
  b.windows.push({ id: "old" });
  await b.use(NEW);
  assert.equal(await b.get("/assets/worker-old.js", "old"), "old test");
  b.online = false;
  assert.equal(await b.open("new"), now["/"]);
  assert.equal(await b.get("/assets/index-new.js", "new"), now["/assets/index-new.js"]);
  assert.ok(!b.files().includes("/index.js"));
  // Once the old page is closed, only the new one is left.
  b.online = true;
  b.windows = [];
  await b.open("later");
  assert.deepEqual(b.files(), Object.keys(now).sort());
});

test("new worker that can't be installed: the old one goes on with its own page", async (t) => {
  const b = await visitor(t);
  b.site = { ...now };
  delete b.site["/assets/later-new.js"]; // half published
  await assert.rejects(b.use(NEW), { message: "/assets/later-new.js: 404" });
  b.online = false;
  assert.equal(await b.open("a"), before["/"]);
  assert.equal(await b.get("/index.js", "a"), before["/index.js"]);
});

test("a site that goes back to the version before is saved by the worker of that version", async (t) => {
  const b = await browser(t, now);
  await b.use(NEW);
  b.site = before;
  assert.equal(await b.open("a"), before["/"]);
  await b.use(OLD);
  b.windows = [];
  await b.open("b");
  b.online = false;
  assert.equal(await b.open("c"), before["/"]);
  assert.equal(await b.get("/index.js", "c"), before["/index.js"]);
});
