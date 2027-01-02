// The service worker's promises: what it saves, when a saved copy is used, and what it leaves alone.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const HOME = "https://speed.test";
const FIXED = ["/", "/icon-192.png", "/icon.svg", "/privacy", "/site.webmanifest"];
type Reply = Response | Promise<Response>;
type Site = Record<string, string | number>; // a body, or an error status
type Req = { url: string; method: string; mode: string };

const pathOf = (r: unknown) => (typeof r === "string" ? r : (r as Req).url.replace(HOME, ""));
/** Lets promises settle. Only for paths with no real I/O. */
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const state = async (p: Promise<unknown>) => {
  let s = "waiting";
  p.then(() => (s = "done"), () => (s = "failed"));
  await settle();
  return s;
};
const siteOf = (version: string, more: Site = {}): Site => ({
  "/": `<title>${version}</title><script src="/assets/page-${version}.js"></script><link href="/assets/index-${version}.css">`,
  [`/assets/page-${version}.js`]: `import "./assets/engine-${version}.js"`,
  "/privacy": `privacy ${version}`, "/icon.svg": "svg", "/icon-192.png": "png", "/site.webmanifest": "{}",
  [`/assets/index-${version}.css`]: `css ${version}`, [`/assets/engine-${version}.js`]: `engine ${version}`,
  ...more,
});
let copies = 0;

async function start(t: TestContext, site: Site = siteOf("a")) {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // or the 4 s wait would hold up the end
  const log: string[] = []; // changes to what is saved, in order
  const asked: { what: unknown; path: string; cache?: string }[] = [];
  const saved = new Map<string, Map<string, Response>>();
  const calls: string[] = [];
  const on = new Map<string, (e: unknown) => void>();
  const w = {
    site, log, asked, saved, calls,
    windows: [] as { focus(): Promise<unknown> }[],
    matchedWith: undefined as unknown,
    claim: () => Promise.resolve(),
    opening: () => Promise.resolve() as Promise<unknown>,
    full: "", // a path there is no room to save
    network: (path: string): Reply => {
      const body = w.site[path];
      return typeof body === "string" ? new Response(body) : new Response(`error ${body ?? 404}`, { status: body ?? 404 });
    },
    paths: () => asked.map((a) => a.path),
    /** Sends an event, giving back what the page gets and what the browser waits for. */
    send(type: string, more: object = {}) {
      const waits: Promise<unknown>[] = [];
      let answer: Promise<Response> | undefined;
      on.get(type)!({ waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => (answer = p), ...more });
      return { answer, waits, finished: Promise.all(waits) };
    },
    get(path: string, more: Partial<Req> = {}) {
      const request = { url: HOME + path, method: "GET", mode: "no-cors", ...more };
      return { request, ...w.send("fetch", { request }) };
    },
    install: () => w.send("install").finished,
    /** Every saved file, whichever version it is in. */
    contents: async () => Object.fromEntries(await Promise.all([...saved.values()].flatMap((c) => [...c]).map(async ([p, r]) => [p, await r.clone().text()] as const))),
  };
  const fakes: Record<string, unknown> = {
    self: {
      skipWaiting: async () => void calls.push("skipWaiting"),
      clients: {
        claim: () => (calls.push("claim"), w.claim()),
        matchAll: async (o: unknown) => ((w.matchedWith = o), w.windows),
        openWindow: (url: string) => (calls.push(`open ${url}`), w.opening()),
      },
      addEventListener: (type: string, f: (e: unknown) => void) => on.set(type, f),
    },
    location: new URL(HOME),
    fetch: async (what: unknown, o?: { cache?: string }) => {
      const path = pathOf(what);
      asked.push({ what, path, cache: o?.cache });
      return w.network(path);
    },
    caches: {
      has: async (name: string) => saved.has(name),
      keys: async () => [...saved.keys()],
      delete: async (name: string) => (log.push("drop"), saved.delete(name)),
      match: async (r: unknown, o?: { cacheName?: string }) => {
        for (const [name, c] of saved) if ((o?.cacheName ?? name) === name && c.has(pathOf(r))) return c.get(pathOf(r))!.clone();
        return undefined;
      },
      open: async (name: string) => {
        if (!saved.has(name)) saved.set(name, new Map());
        return {
          put: async (path: string, r: Response) => {
            if (path === w.full) throw new DOMException("no room", "QuotaExceededError");
            const copy = new Response(await r.arrayBuffer(), r); // like a browser, fails if already read
            saved.get(name)!.set(path, copy);
            log.push("save");
          },
        };
      },
    },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name)));
  }
  await import(`../../web/sw.ts?rules=${copies++}`);
  return w;
}
/** A worker with version "a" saved, and nothing asked of the network since. */
async function installed(t: TestContext) {
  const w = await start(t);
  await w.install();
  w.asked.length = w.log.length = w.calls.length = 0;
  return w;
}
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const never = () => new Promise<Response>(() => {});
const textOf = async (p: Promise<Response> | undefined) => (await p!).text();

// Installing

test("installing saves the page and everything it needs, readable and unmixed", async (t) => {
  const w = await start(t);
  await w.install();
  assert.deepEqual(await w.contents(), siteOf("a"));
  assert.equal(w.saved.size, 1);
});

test("installing checks every file with the server instead of trusting the browser's cache", async (t) => {
  const w = await start(t);
  await w.install();
  assert.deepEqual(w.asked.filter((a) => a.cache !== "no-cache"), []);
  assert.deepEqual(w.paths().sort(), Object.keys(siteOf("a")).sort());
});

test("a file named by both the page and its script is downloaded once", async (t) => {
  const w = await start(t, siteOf("a", { "/assets/page-a.js": 'import "./engine-a.js"; new Worker("/assets/engine-a.js"); "assets/index-a.css"' }));
  await w.install();
  assert.deepEqual(w.paths().filter((p) => p.startsWith("/assets/")).sort(), ["/assets/engine-a.js", "/assets/index-a.css", "/assets/page-a.js"]);
});

test("asset names with dots, dashes and underscores are saved whole", async (t) => {
  const name = "/assets/monitor.worker-B_n-U9.js";
  const w = await start(t, siteOf("a", { "/assets/page-a.js": `new URL(\`${name}\`)`, [name]: "worker" }));
  await w.install();
  assert.deepEqual([...w.saved.values()].flatMap((c) => [...c.keys()]).sort(), [...FIXED, "/assets/index-a.css", "/assets/page-a.js", name].sort());
});

for (const [path, status] of [["/", 503], ["/assets/page-a.js", 404], ["/privacy", 500], ["/assets/engine-a.js", 404]] as const) {
  test(`installing fails and saves nothing when ${path} answers ${status}`, async (t) => {
    const w = await start(t, siteOf("a", { [path]: status }));
    await assert.rejects(w.install(), { message: `${path}: ${status}` });
    assert.equal(w.saved.size, 0);
  });
}

test("installing keeps test traffic away from the worker where the browser can", async (t) => {
  const w = await start(t);
  const routes: object[] = [];
  await w.send("install", { addRoutes: async (r: object) => void routes.push(r) }).finished;
  assert.deepEqual(routes, [{ condition: { urlPattern: "/api/*" }, source: "network" }]);
});

test("a browser that refuses the route still installs", async (t) => {
  const w = await start(t);
  await w.send("install", { addRoutes: () => Promise.reject(new TypeError("unsupported")) }).finished;
  assert.deepEqual(await w.contents(), siteOf("a"));
});

test("a new worker takes over at once, without waiting for old tabs to close", async (t) => {
  const w = await start(t);
  await w.install();
  assert.deepEqual(w.calls, ["skipWaiting"]);
});

test("activating takes charge of open pages, and lasts until that is done", async (t) => {
  const w = await start(t);
  let done = () => {};
  w.claim = () => new Promise<void>((r) => (done = r));
  const { finished } = w.send("activate");
  assert.deepEqual(w.calls, ["claim"]);
  assert.equal(await state(finished), "waiting");
  done();
  assert.equal(await state(finished), "done");
});

// Left alone

for (const [what, url, method] of [
  ["a download test", `${HOME}/api/down?bytes=1000`, "GET"],
  ["the health check", `${HOME}/healthz`, "GET"],
  ["an upload to the page's address", `${HOME}/`, "POST"],
  ["a HEAD request", `${HOME}/`, "HEAD"],
  ["another site", "https://other.test/", "GET"],
  ["another port on this host", `${HOME}:8443/`, "GET"],
] as const) {
  test(`leaves ${what} to the browser`, async (t) => {
    const w = await installed(t);
    const { answer, waits } = w.get("/", { url, method, mode: "navigate" });
    assert.deepEqual([answer, waits.length, w.paths()], [undefined, 0, []], `${method} ${url}`);
  });
}

for (const path of ["/apiary", "/healthz/more", "/docs/api/x"]) {
  test(`${path} only looks like test traffic, so it is answered`, async (t) => {
    const w = await installed(t);
    w.site = { [path]: "a page" };
    const { answer } = w.get(path);
    assert.ok(answer, path);
    assert.equal(await textOf(answer), "a page");
  });
}

// Assets

test("a saved asset is used without asking the server", async (t) => {
  const w = await installed(t);
  assert.equal(await textOf(w.get("/assets/engine-a.js").answer), "engine a");
  assert.deepEqual(w.paths(), []);
});

test("an asset that isn't saved comes from the server, using the page's own request", async (t) => {
  const w = await installed(t);
  w.site = siteOf("b");
  const { answer, request } = w.get("/assets/engine-b.js");
  assert.equal(await textOf(answer), "engine b");
  assert.equal(w.asked.length, 1);
  assert.equal(w.asked[0]!.what, request);
});

// Everything else asks the server first

test("the server's page wins over the saved one", async (t) => {
  const w = await installed(t);
  w.site = siteOf("b");
  const { answer, request } = w.get("/privacy");
  assert.equal(await textOf(answer), "privacy b");
  assert.equal(w.asked[0]!.what, request);
});

test("offline, a page opened before comes from the saved copy", async (t) => {
  const w = await installed(t);
  w.network = offline;
  assert.equal(await textOf(w.get("/privacy").answer), "privacy a");
});

test("offline, a link with something after the ? still opens the saved page", async (t) => {
  const w = await installed(t);
  w.network = offline;
  assert.equal(await textOf(w.get("/?source=app").answer), siteOf("a")["/"]);
});

test("offline, a page that was never saved fails as it would without the worker", async (t) => {
  const w = await installed(t);
  w.network = offline;
  await assert.rejects(w.get("/bench").answer!, { name: "TypeError", message: "Failed to fetch" });
});

for (const [status, shown] of [[404, "server"], [499, "server"], [500, "saved"], [599, "saved"]] as const) {
  test(`status ${status} shows the ${shown} page`, async (t) => {
    const w = await installed(t);
    w.site = { "/privacy": status };
    const r = await w.get("/privacy").answer!;
    assert.deepEqual([r.status, await r.text()], shown === "saved" ? [200, "privacy a"] : [status, `error ${status}`]);
  });
}

test("a server error shows as it is when there is no saved copy", async (t) => {
  const w = await installed(t);
  w.site = { "/bench": 503 };
  assert.equal((await w.get("/bench").answer!).status, 503);
});

test("a silent network counts as offline at 4 seconds, not before", async (t) => {
  const w = await installed(t);
  w.network = never;
  const answer = w.get("/privacy").answer!;
  await settle();
  t.mock.timers.tick(3999);
  assert.equal(await state(answer), "waiting", "at 3999 ms");
  t.mock.timers.tick(1);
  assert.equal(await state(answer), "done", "at 4000 ms");
  assert.equal(await textOf(answer), "privacy a");
});

test("a server that answers after 3999 ms is still believed", async (t) => {
  const w = await installed(t);
  let reply = (_: Response) => {};
  w.network = () => new Promise<Response>((r) => (reply = r));
  const answer = w.get("/privacy").answer!;
  await settle();
  t.mock.timers.tick(3999);
  reply(new Response("slow but new"));
  await settle();
  t.mock.timers.tick(1);
  assert.equal(await textOf(answer), "slow but new");
});

test("with no saved copy to show, a slow server gets as long as it needs", async (t) => {
  const w = await installed(t);
  let reply = (_: Response) => {};
  w.network = () => new Promise<Response>((r) => (reply = r));
  const answer = w.get("/bench").answer!;
  await settle();
  t.mock.timers.tick(60_000);
  assert.equal(await state(answer), "waiting");
  reply(new Response("bench"));
  assert.equal(await textOf(answer), "bench");
});

// Keeping the saved version current

for (const [what, change] of [
  ["only the page changes, such as its name", { "/": '<title>New name</title><script src="/assets/page-a.js"></script><link href="/assets/index-a.css">' }],
  // As its name changes too. The file under the old name is left out below.
  ["only the script changes", { "/": '<script src="/assets/page-a2.js"></script><link href="/assets/index-a.css">', "/assets/page-a2.js": 'import "./assets/engine-a.js"; 2' }],
] as const) {
  test(`opening the page saves the new version when ${what}`, async (t) => {
    const w = await installed(t);
    w.site = siteOf("a", change);
    if ("/assets/page-a2.js" in change) delete w.site["/assets/page-a.js"];
    const now = { ...w.site };
    await w.get("/", { mode: "navigate" }).finished;
    assert.deepEqual(await w.contents(), now);
  });
}

test("the old version is dropped only once all of the new one is saved", async (t) => {
  const w = await installed(t);
  w.site = siteOf("b");
  await w.get("/?source=app", { mode: "navigate" }).finished;
  assert.deepEqual(w.log, [...Object.keys(siteOf("b")).map(() => "save"), "drop"]);
  assert.deepEqual(await w.contents(), siteOf("b"));
});

test("opening an unchanged page downloads and saves nothing more", async (t) => {
  const w = await installed(t);
  await w.get("/", { mode: "navigate" }).finished;
  assert.deepEqual(w.paths().sort(), ["/", "/", "/privacy"]); // the visit, then the checks
  assert.deepEqual(w.log, []);
});

test("a half-published update leaves the old version whole, and is no error", async (t) => {
  const w = await installed(t);
  w.site = siteOf("b", { "/assets/engine-b.js": 404 });
  await w.get("/", { mode: "navigate" }).finished;
  assert.deepEqual(await w.contents(), siteOf("a"));
});

for (const [what, path, mode] of [["reading the page from a script", "/", "cors"], ["opening the privacy page", "/privacy", "navigate"]] as const) {
  test(`${what} doesn't start a save`, async (t) => {
    const w = await installed(t);
    const { answer, waits } = w.get(path, { mode });
    await answer;
    assert.equal(waits.length, 0);
    assert.deepEqual(w.paths(), [path]);
  });
}

// Notifications

test("clicking an alert closes it and brings the first open page forward", async (t) => {
  const w = await start(t);
  w.windows = ["first", "second"].map((n) => ({ focus: async () => w.calls.push(`focus ${n}`) }));
  await w.send("notificationclick", { notification: { close: () => w.calls.push("close") } }).finished;
  assert.deepEqual(w.calls, ["close", "focus first"]);
  assert.deepEqual(w.matchedWith, { type: "window" });
});

test("clicking an alert with no page open opens one, and waits for it", async (t) => {
  const w = await start(t);
  let done = (_: unknown) => {};
  w.opening = () => new Promise((r) => (done = r));
  const { finished } = w.send("notificationclick", { notification: { close: () => w.calls.push("close") } });
  assert.equal(await state(finished), "waiting");
  assert.deepEqual(w.calls, ["close", "open /"]);
  done(null);
  assert.equal(await state(finished), "done");
});

// Saves cut short

test("a save cut short by a full disk is finished on the next try", async (t) => {
  const w = await start(t);
  w.full = "/";
  await assert.rejects(w.install(), { name: "QuotaExceededError" });
  w.full = "";
  await w.install();
  assert.deepEqual(await w.contents(), siteOf("a"));
});

test("files that only another script names are saved too, such as the test's own worker", async (t) => {
  const w = await start(t, siteOf("a", { "/assets/engine-a.js": "new Worker(new URL(`/assets/worker-a.js`))", "/assets/worker-a.js": 'import "./assets/deep-a.js"', "/assets/deep-a.js": 'import "./assets/engine-a.js"' }));
  await w.install();
  const all = [...w.saved.values()].flatMap((c) => [...c.keys()]);
  assert.deepEqual(all.sort(), [...FIXED, "/assets/deep-a.js", "/assets/engine-a.js", "/assets/index-a.css", "/assets/page-a.js", "/assets/worker-a.js"].sort());
  w.network = () => Promise.reject(new TypeError("offline"));
  assert.equal(await (await w.get("/assets/worker-a.js").answer!).text(), 'import "./assets/deep-a.js"');
});
