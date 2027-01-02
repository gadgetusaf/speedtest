// The offline worker when things happen twice, late, at once, or stop halfway.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test as run } from "node:test";

const ORIGIN = "https://speed.test";
const FIXED = ["/", "/privacy", "/icon.svg", "/icon-192.png", "/site.webmanifest"];

/** Something that never comes must fail its own test, not hang the whole run. */
function test(name: string, fn: () => Promise<void>) {
  void run(name, { timeout: 3000 }, () => fn());
}

type Files = Record<string, string>;
type Reply = () => Response | Promise<Response>;
type Req = { url: string; method: string; mode: string };

/** Everything the server holds for one release of the site. */
function release(v: string): Files {
  return {
    "/": `<link href="/assets/index-${v}.css"><script src="/assets/page-${v}.js"></script>${v}`,
    [`/assets/page-${v}.js`]: `new Worker("/assets/worker-${v}.js")//${v}`,
    "/privacy": `privacy ${v}`,
    "/icon.svg": `svg ${v}`,
    "/icon-192.png": `png ${v}`,
    "/site.webmanifest": `manifest ${v}`,
    [`/assets/index-${v}.css`]: `css ${v}`,
    [`/assets/worker-${v}.js`]: `worker ${v}`,
  };
}

function gate() {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { open, passed };
}

/** A download whose headers arrive, but whose connection dies before the end. */
const cutOff = () =>
  new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("half")); },
    pull(c) { c.error(new TypeError("connection lost")); },
  }));

class FakeCache {
  entries = new Map<string, { status: number; body: string }>();
  owner: FakeCaches;
  constructor(owner: FakeCaches) { this.owner = owner; }
  async put(path: string, r: Response) {
    this.owner.puts.push(path);
    await this.owner.beforePut(path);
    const body = await r.text(); // like the real one, nothing is kept if the body breaks off
    this.entries.set(path, { status: r.status, body });
  }
}

/** Like the browser's: found in order of creation, and a deleted cache still open is lost. */
class FakeCaches {
  all = new Map<string, FakeCache>();
  puts: string[] = [];
  beforePut: (path: string) => unknown = () => {};
  beforeDelete: (name: string) => unknown = () => {};
  broken = false;
  async has(name: string) { return this.all.has(name); }
  async keys() { return [...this.all.keys()]; }
  async open(name: string) {
    if (!this.all.has(name)) this.all.set(name, new FakeCache(this));
    return this.all.get(name)!;
  }
  async delete(name: string) {
    await this.beforeDelete(name);
    return this.all.delete(name);
  }
  async match(path: string, o?: { cacheName?: string }) {
    if (this.broken) throw new Error("storage is broken");
    for (const [name, c] of this.all) {
      if ((o?.cacheName ?? name) !== name) continue;
      const e = c.entries.get(path);
      if (e) return new Response(e.body, { status: e.status });
    }
    return undefined;
  }
  /** What each saved version holds. */
  dump(): Files[] {
    return [...this.all.values()].map((c) => Object.fromEntries([...c.entries].map(([p, e]) => [p, e.body])));
  }
}

let copies = 0;
let store: FakeCaches;
let files: Files;
let special: Map<string, Reply>; // paths that answer differently from `files`
let asked: string[];
let clients: { claim(): Promise<void>; matchAll(o: object): Promise<{ focus(): Promise<unknown> }[]>; openWindow(u: string): Promise<unknown> };
let skipWaiting: () => Promise<void>;
let unhandled: unknown[];
const onUnhandled = (e: unknown) => void unhandled.push(e);
const GLOBALS = ["self", "caches", "fetch", "location"] as const;
let before: (PropertyDescriptor | undefined)[];

beforeEach(() => {
  before = GLOBALS.map((g) => Object.getOwnPropertyDescriptor(globalThis, g));
  store = new FakeCaches();
  files = release("v1");
  special = new Map();
  asked = [];
  unhandled = [];
  skipWaiting = async () => {};
  clients = { claim: async () => {}, matchAll: async () => [], openWindow: async () => null };
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set("caches", store);
  set("location", new URL(`${ORIGIN}/sw.js`));
  set("fetch", async (what: string | Req) => {
    const path = typeof what === "string" ? what : new URL(what.url).pathname;
    asked.push(path);
    const other = special.get(path);
    if (other) return other();
    return path in files ? new Response(files[path]) : new Response("not found", { status: 404 });
  });
  mock.timers.enable({ apis: ["setTimeout"] });
  process.on("unhandledRejection", onUnhandled);
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  mock.timers.reset();
  mock.restoreAll();
  GLOBALS.forEach((g, i) => {
    if (before[i]) Object.defineProperty(globalThis, g, before[i]);
    else delete (globalThis as Record<string, unknown>)[g];
  });
});

/** Lets everything that isn't waiting for a clock or a gate finish. */
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 5000; i++) {
    if (ok()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`never happened: ${what}`);
}
/** Follows a promise without waiting for it. */
function follow<T>(p: Promise<T>) {
  const f = { state: "waiting" as "waiting" | "done" | "failed", value: undefined as T | undefined };
  p.then((v) => { f.state = "done"; f.value = v; }, () => { f.state = "failed"; });
  return f;
}

/** Starts a fresh worker, as the browser does after stopping an idle one. */
async function start() {
  const on = new Map<string, (e: unknown) => void>();
  Object.defineProperty(globalThis, "self", {
    configurable: true,
    writable: true,
    value: { skipWaiting: () => skipWaiting(), clients, addEventListener: (t: string, f: (e: unknown) => void) => on.set(t, f) },
  });
  await import(`../../web/sw.ts?sequence=${++copies}`);
  // The browser refuses both calls once the event has been handed over.
  const send = (type: string, extra: object = {}) => {
    let live = true;
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    const check = () => { if (!live) throw new Error(`InvalidStateError: ${type} is over`); };
    on.get(type)!({
      ...extra,
      waitUntil(p: Promise<unknown>) { check(); waits.push(p); },
      respondWith(p: Promise<Response>) { check(); answer = Promise.resolve(p); },
    });
    live = false;
    const done = Promise.all(waits);
    done.catch(() => {});
    return { done, answer, waits: waits.length };
  };
  return {
    send,
    install: (extra: object = {}) => send("install", extra).done,
    get: (path: string) => send("fetch", { request: { url: ORIGIN + path, method: "GET", mode: "cors" } }).answer!,
    open: (path = "/") => {
      const e = send("fetch", { request: { url: ORIGIN + path, method: "GET", mode: "navigate" } });
      return { answer: e.answer!, saved: e.done, waits: e.waits };
    },
  };
}

const offline = () => Promise.reject(new TypeError("Failed to fetch"));
function goOffline() {
  for (const p of [...FIXED, ...Object.keys(files)]) special.set(p, offline);
}
async function body(r: Response | Promise<Response>) {
  const f = follow(Promise.resolve(r));
  for (let i = 0; i < 2000 && f.state === "waiting"; i++) await new Promise((ok) => setImmediate(ok));
  if (f.state === "waiting") assert.fail("no answer ever came");
  return (await r).text();
}
async function installed() {
  const w = await start();
  await w.install();
  asked.length = 0;
  store.puts.length = 0;
  return w;
}

// ---- Saving a version ----

const breaks: [string, string, Reply][] = [
  ["/", "answers 503", () => new Response("", { status: 503 })],
  ["/assets/page-v2.js", "breaks off halfway", cutOff],
  ["/privacy", "answers 404", () => new Response("", { status: 404 })],
  ["/icon.svg", "loses the network", offline],
  ["/icon-192.png", "answers 500", () => new Response("", { status: 500 })],
  ["/site.webmanifest", "loses the network", offline],
  ["/assets/index-v2.css", "isn't there yet", () => new Response("", { status: 404 })],
  ["/assets/worker-v2.js", "answers 502", () => new Response("", { status: 502 })],
];
for (const [path, how, reply] of breaks) {
  test(`an update where ${path} ${how} keeps the old version whole, and the next visit saves the new one`, async () => {
    const w = await installed();
    files = release("v2");
    special.set(path, reply);
    await w.open().saved;
    assert.deepEqual(store.dump(), [release("v1")], `after ${path} failed`);
    special.clear();
    await w.open().saved;
    assert.deepEqual(store.dump(), [release("v2")], `after ${path} recovered`);
  });
}

test("a first install that fails reports it, saves nothing, and works when tried again", async () => {
  special.set("/icon.svg", () => new Response("", { status: 503 }));
  await assert.rejects((await start()).install(), { message: "/icon.svg: 503" });
  assert.deepEqual(store.dump(), []);
  special.clear();
  await (await start()).install();
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("nothing is saved while one file is still on its way", async () => {
  const g = gate();
  special.set("/icon-192.png", async () => { await g.passed; return new Response("png v1"); });
  const w = await start();
  const install = w.install();
  await until("the slow icon is asked for", () => asked.includes("/icon-192.png"));
  await settle();
  assert.deepEqual([...store.all.keys()], []);
  g.open();
  await install;
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("install isn't over until the last file is written", async () => {
  const g = gate();
  store.beforePut = (p) => (p === "/privacy" ? g.passed : undefined);
  const w = await start();
  const install = w.install();
  const f = follow(install);
  await until("the last file is being written", () => store.puts.length === 8);
  await settle();
  assert.equal(f.state, "waiting");
  g.open();
  await install;
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("while an update is being written, going offline still opens the whole old version", async () => {
  const w = await installed();
  files = release("v2");
  const g = gate();
  store.beforePut = (p) => (p === "/assets/page-v2.js" ? g.passed : undefined);
  const { saved } = w.open();
  await until("the update is being written", () => store.puts.length === 8);
  await settle();
  goOffline();
  assert.equal(await body(w.get("/")), release("v1")["/"]);
  assert.equal(await body(w.get("/assets/page-v1.js")), release("v1")["/assets/page-v1.js"]);
  assert.equal(await body(w.get("/assets/index-v1.css")), "css v1");
  g.open();
  await saved;
  assert.equal(await body(w.get("/")), release("v2")["/"]);
  assert.equal(await body(w.get("/assets/page-v2.js")), release("v2")["/assets/page-v2.js"]);
});

test("a download that breaks off during the first install is repaired by the next try", async () => {
  special.set("/assets/index-v1.css", cutOff);
  await assert.rejects((await start()).install(), { message: "connection lost" });
  await settle();
  special.clear();
  await (await start()).install();
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("a full disk halfway through an update is made good on the next visit", async () => {
  const w = await installed();
  files = release("v2");
  store.beforePut = (p) => { if (p === "/assets/page-v2.js") throw new Error("QuotaExceededError"); };
  await w.open().saved;
  await settle();
  store.beforePut = () => {};
  await w.open().saved;
  assert.deepEqual(store.dump(), [release("v2")]);
});

test("a full disk halfway through an update leaves the old version to open offline", async () => {
  const w = await installed();
  files = release("v2");
  store.beforePut = (p) => { if (p === "/assets/page-v2.js") throw new Error("QuotaExceededError"); };
  const { answer, saved } = w.open();
  assert.equal(await body(answer), release("v2")["/"]);
  await saved;
  await settle();
  goOffline();
  assert.equal(await body(w.open().answer), release("v1")["/"]);
  assert.equal(await body(w.get("/assets/page-v1.js")), release("v1")["/assets/page-v1.js"]);
  assert.deepEqual(unhandled, []);
});

test("an old version that couldn't be dropped is dropped on the next visit", async () => {
  const w = await installed();
  files = release("v2");
  store.beforeDelete = () => { throw new Error("interrupted"); };
  await w.open().saved;
  store.beforeDelete = () => {};
  await w.open().saved;
  goOffline();
  assert.equal(await body(w.open().answer), release("v2")["/"]);
  assert.deepEqual(store.dump(), [release("v2")]);
});

test("several leftover versions are all dropped by one update", async () => {
  for (const name of ["page-aaaa", "page-bbbb", "page-cccc"]) await store.open(name);
  await (await start()).install();
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("two tabs opened at once after a release save it once, whole", async () => {
  const w = await installed();
  files = release("v2");
  const g = gate();
  special.set("/icon.svg", async () => { await g.passed; return new Response("svg v2"); });
  const a = w.open(), b = w.open();
  await until("a save is under way", () => asked.includes("/icon.svg"));
  await settle();
  g.open();
  await Promise.all([a.saved, b.saved]);
  assert.deepEqual(store.dump(), [release("v2")]);
});

test("a slow save of an old release doesn't replace a newer one saved meanwhile", async () => {
  const w = await start();
  const g = gate();
  special.set("/icon.svg", async () => { await g.passed; return new Response("svg v1"); });
  const old = w.open().saved;
  await until("the old release waits for its icon", () => asked.includes("/icon.svg"));
  special.clear();
  files = { ...release("v1"), ...release("v2") }; // old names still served
  const newer = w.open().saved;
  await settle();
  g.open();
  await Promise.all([old, newer]);
  goOffline();
  assert.equal(await body(w.open().answer), release("v2")["/"]);
});

test("two releases written at the same moment leave one whole version, not none", async () => {
  const w = await start();
  const g = gate();
  let icons = 0;
  // Only the first release's icon is held, so the second one finishes in between.
  store.beforePut = (p) => (p === "/icon.svg" && ++icons === 1 ? g.passed : undefined);
  const first = w.open().saved;
  await until("the first release is being written", () => store.puts.length === 8);
  files = release("v2");
  const second = w.open().saved;
  await settle();
  g.open();
  await Promise.all([first, second]);
  assert.deepEqual(store.dump(), [release("v2")]);
});

test("opening an unchanged site three times checks only the page and the policy each time and writes nothing", async () => {
  const w = await installed();
  for (let i = 1; i <= 3; i++) {
    asked.length = 0;
    const { answer, saved } = w.open();
    await answer;
    await saved;
    assert.deepEqual(asked.toSorted(), ["/", "/", "/privacy"], `visit ${i}`);
  }
  assert.deepEqual(store.puts, []);
});

test("a release that is taken back is taken back offline too", async () => {
  const w = await installed();
  for (const v of ["v2", "v1"]) {
    files = release(v);
    await w.open().saved;
    assert.deepEqual(store.dump(), [release(v)], v);
  }
});

test("a release that only changes the script, and so its name, is saved", async () => {
  const w = await installed();
  const { "/assets/page-v1.js": script, ...rest } = files;
  files = { ...rest, "/": files["/"]!.replace("page-v1", "page-v1b"), "/assets/page-v1b.js": `${script} fixed` };
  await w.open().saved;
  assert.deepEqual(store.dump(), [files]);
});

// ---- Installing and taking over ----

test("a browser that refuses the route rule still installs", async () => {
  await (await start()).install({ addRoutes: () => Promise.reject(new TypeError("not supported")) });
  assert.deepEqual(store.dump(), [release("v1")]);
});

test("install waits for the route rule, so no test traffic slips through first", async () => {
  const g = gate();
  const install = (await start()).install({ addRoutes: () => g.passed });
  const f = follow(install);
  await until("the files are saved", () => store.dump()[0]?.["/privacy"] === "privacy v1");
  await settle();
  assert.equal(f.state, "waiting");
  g.open();
  await install;
});

test("a new worker asks to take over once per install, without waiting for a slow download", async () => {
  let asks = 0;
  skipWaiting = async () => void asks++;
  const g = gate();
  special.set("/", async () => { await g.passed; return new Response(files["/"]); });
  const install = (await start()).install();
  await settle();
  assert.equal(asks, 1);
  g.open();
  await install;
  assert.equal(asks, 1);
});

test("activation lasts until open pages are taken over", async () => {
  const g = gate();
  clients.claim = () => g.passed;
  const { done } = (await start()).send("activate");
  const f = follow(done);
  await settle();
  assert.equal(f.state, "waiting");
  g.open();
  await done;
});

test("a worker the browser stopped and restarted still opens the saved page offline", async () => {
  await installed();
  goOffline();
  const w = await start();
  assert.equal(await body(w.open().answer), release("v1")["/"]);
  assert.equal(await body(w.get("/assets/worker-v1.js")), "worker v1");
});

// ---- Waiting for the server ----

test("a server that answers after 3.999 s is still the one shown", async () => {
  const w = await installed();
  special.set("/privacy", () => new Promise((r) => setTimeout(() => r(new Response("fresh")), 3999)));
  const answer = w.get("/privacy");
  await settle();
  mock.timers.tick(3999);
  assert.equal(await body(answer), "fresh");
});

test("a silent server is given exactly 4 s, then the saved page opens", async () => {
  const w = await installed();
  special.set("/privacy", () => new Promise(() => {}));
  const answer = w.get("/privacy");
  const f = follow(answer);
  await settle();
  mock.timers.tick(3999);
  await settle();
  assert.equal(f.state, "waiting", "at 3999 ms");
  mock.timers.tick(1);
  await settle();
  assert.equal(f.state, "done", "at 4000 ms");
  assert.equal(await body(answer), "privacy v1");
});

test("a connection that fails after the saved page was shown causes no stray error", async () => {
  const w = await installed();
  special.set("/privacy", () => new Promise((_, no) => setTimeout(() => no(new TypeError("Failed to fetch")), 9000)));
  const answer = w.get("/privacy");
  await settle();
  mock.timers.tick(4000);
  assert.equal(await body(answer), "privacy v1");
  mock.timers.tick(5000);
  await settle();
  assert.deepEqual(unhandled, []);
});

test("the 4 s running out after a quick answer causes no stray error", async () => {
  const w = await installed();
  assert.equal(await body(w.get("/privacy")), "privacy v1");
  mock.timers.tick(4000);
  await settle();
  assert.deepEqual(unhandled, []);
});

test("each request gets its own 4 s", async () => {
  const w = await installed();
  special.set("/privacy", () => new Promise(() => {}));
  special.set("/icon.svg", () => new Promise(() => {}));
  const first = follow(w.get("/privacy"));
  await settle();
  mock.timers.tick(3000);
  const second = follow(w.get("/icon.svg"));
  await settle();
  mock.timers.tick(1000);
  await settle();
  assert.deepEqual([first.state, second.state], ["done", "waiting"], "at 4 s");
  mock.timers.tick(2999);
  await settle();
  assert.equal(second.state, "waiting", "at 6.999 s");
  mock.timers.tick(1);
  await settle();
  assert.equal(second.state, "done", "at 7 s");
});

test("the computer's clock jumping a day ahead doesn't cut the wait short", async () => {
  const w = await installed();
  special.set("/privacy", () => new Promise((r) => setTimeout(() => r(new Response("fresh")), 2000)));
  const answer = w.get("/privacy");
  await settle();
  const now = Date.now();
  mock.method(Date, "now", () => now + 86_400_000);
  mock.timers.tick(2000);
  assert.equal(await body(answer), "fresh");
});

test("without a saved copy a slow server is waited for, however long", async () => {
  const w = await start();
  special.set("/privacy", () => new Promise((r) => setTimeout(() => r(new Response("at last")), 60_000)));
  const answer = w.get("/privacy");
  await settle();
  mock.timers.tick(60_000);
  assert.equal(await body(answer), "at last");
});

test("without a saved copy a dead network fails at once with the network's own error", async () => {
  const w = await start();
  goOffline();
  await assert.rejects(w.get("/privacy"), { name: "TypeError", message: "Failed to fetch" });
});

test("a server that goes down and comes back is followed at every step", async () => {
  const w = await installed();
  const steps: [string, Reply, string][] = [
    ["500", () => new Response("broken", { status: 500 }), "privacy v1"],
    ["back", () => new Response("fresh 1"), "fresh 1"],
    ["offline", offline, "privacy v1"],
    ["404", () => new Response("gone", { status: 404 }), "gone"],
    ["504", () => new Response("proxy", { status: 504 }), "privacy v1"],
    ["back again", () => new Response("fresh 2"), "fresh 2"],
  ];
  for (const [name, reply, want] of steps) {
    special.set("/privacy", reply);
    assert.equal(await body(w.get("/privacy")), want, name);
  }
});

test("opening offline again and again works, harms nothing and raises no error", async () => {
  const w = await installed();
  goOffline();
  for (let i = 1; i <= 3; i++) {
    const { answer, saved } = w.open();
    assert.equal(await body(answer), release("v1")["/"], `open ${i}`);
    await saved;
  }
  assert.deepEqual(store.dump(), [release("v1")]);
  assert.deepEqual(unhandled, []);
});

test("the page is shown before saving it is done, and the worker is kept alive for that", async () => {
  const w = await installed();
  files = release("v2");
  const g = gate();
  special.set("/assets/page-v2.js", async () => { await g.passed; return new Response(files["/assets/page-v2.js"]); });
  const { answer, saved, waits } = w.open();
  assert.equal(waits, 1);
  assert.equal(await body(answer), release("v2")["/"]);
  const f = follow(saved);
  await settle();
  assert.equal(f.state, "waiting");
  g.open();
  await saved;
  assert.deepEqual(store.dump(), [release("v2")]);
});

test("a saved asset is given at once, without asking a server that hangs", async () => {
  const w = await installed();
  special.set("/assets/worker-v1.js", () => new Promise(() => {}));
  const f = follow(w.get("/assets/worker-v1.js"));
  await settle();
  assert.equal(f.state, "done");
  assert.equal(await body(f.value!), "worker v1");
  assert.deepEqual(asked, []);
});

test("an asset that failed to load is asked for again, not remembered as failed", async () => {
  const w = await start();
  const path = "/assets/worker-v1.js";
  special.set(path, offline);
  await assert.rejects(w.get(path), { message: "Failed to fetch" });
  special.clear();
  assert.equal(await body(w.get(path)), "worker v1");
});

for (const path of ["/", "/assets/worker-v1.js"]) {
  test(`when the browser's storage breaks, ${path} still comes from the working server`, async () => {
    const w = await installed();
    store.broken = true;
    assert.equal(await body(w.get(path)), release("v1")[path]);
  });
}

// ---- Clicking a warning ----

test("a second click goes to the window the first one opened", async () => {
  const did: string[] = [];
  const windows: { focus(): Promise<unknown> }[] = [];
  clients.matchAll = async () => [...windows];
  clients.openWindow = async (url) => {
    did.push(`open ${url}`);
    windows.push({ focus: async () => did.push("focus") });
  };
  const w = await start();
  for (let i = 0; i < 2; i++) await w.send("notificationclick", { notification: { close: () => did.push("close") } }).done;
  assert.deepEqual(did, ["close", "open /", "close", "focus"]);
});

test("a clicked warning goes away at once, and the worker stays until the window is in front", async () => {
  const g = gate();
  let closed = 0;
  clients.matchAll = async () => [{ focus: () => g.passed }];
  const { done } = (await start()).send("notificationclick", { notification: { close: () => closed++ } });
  assert.equal(closed, 1);
  const f = follow(done);
  await settle();
  assert.equal(f.state, "waiting");
  g.open();
  await done;
});
