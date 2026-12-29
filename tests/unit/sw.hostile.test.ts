// The service worker against damaged files, full or blocked storage, odd
// addresses and a server that misbehaves.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, mock, test as plain } from "node:test";

const ORIGIN = "https://speed.test";
const GLOBALS = ["self", "caches", "fetch", "location"] as const;
const BASICS = ["/", "/icon-192.png", "/icon.svg", "/index.js", "/privacy", "/site.webmanifest"];
const PAGE = '<script src="/index.js"></script><link href="/assets/index-A1.css">';

/** An answer that never comes fails its test instead of hanging the run. */
const test = (name: string, run: () => Promise<void>) => plain(name, { timeout: 5000 }, run);

type Body = string | Uint8Array<ArrayBuffer>;
type Reply = Body | (() => Response | Promise<Response>);
type Listener = (e: unknown) => void;
interface Ask { url: string; method: string; mode: string }

const bytes = (b: Body) => (typeof b === "string" ? new TextEncoder().encode(b) : b);
const settle = () => new Promise<void>((done) => setImmediate(done));
const status = (code: number, body = `status ${code}`) => () => new Response(code === 204 || code === 205 || code === 304 ? null : body, { status: code });
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
/** A download that starts well and then loses its connection. */
const cutOff = () =>
  new Response(new ReadableStream({
    start(c) { c.enqueue(bytes("half a fi")); },
    pull(c) { c.error(new TypeError("connection lost")); },
  }));

/** Cache storage as browsers do it: opening creates, and a file is only kept once it was read whole. */
class Storage {
  saved = new Map<string, Map<string, Uint8Array<ArrayBuffer>>>();
  /** Runs before each step, and may throw to make it fail. */
  trouble: (step: string, what: string) => void = () => {};
  async has(name: string) { this.trouble("has", name); return this.saved.has(name); }
  async keys() { this.trouble("keys", ""); return [...this.saved.keys()]; }
  async delete(name: string) { this.trouble("delete", name); return this.saved.delete(name); }
  async open(name: string) {
    this.trouble("open", name);
    const files = this.saved.get(name) ?? new Map<string, Uint8Array<ArrayBuffer>>();
    this.saved.set(name, files);
    return {
      put: async (path: string, r: Response) => {
        if (r.bodyUsed) throw new TypeError("body already used");
        const all = new Uint8Array(await r.arrayBuffer());
        this.trouble("put", path);
        files.set(path, all);
      },
    };
  }
  async match(path: string, o?: { cacheName?: string }) {
    this.trouble("match", path);
    for (const [name, files] of this.saved) if ((o?.cacheName ?? name) === name && files.has(path)) return new Response(files.get(path));
    return undefined;
  }
  /** Puts an earlier version of the page in place. */
  seed(name: string, files: Record<string, Body>) {
    this.saved.set(name, new Map(Object.entries(files).map(([p, b]) => [p, bytes(b)])));
  }
  names() { return [...this.saved.keys()]; }
  only() {
    assert.equal(this.saved.size, 1, `one version saved, not ${JSON.stringify(this.names())}`);
    return [...this.saved.values()][0];
  }
}

let kept: [string, PropertyDescriptor | undefined][] = [];
let copy = 0;
beforeEach(() => {
  kept = GLOBALS.map((g) => [g, Object.getOwnPropertyDescriptor(globalThis, g)]);
  mock.timers.enable({ apis: ["setTimeout"] });
});
afterEach(() => {
  mock.timers.reset();
  for (const [g, was] of kept) {
    if (was) Object.defineProperty(globalThis, g, was);
    else delete (globalThis as Record<string, unknown>)[g];
  }
});

async function start(replies: Record<string, Reply> = {}) {
  const storage = new Storage();
  const server: Record<string, Reply> = Object.assign(Object.create(null), {
    "/": PAGE, "/index.js": "app()", "/assets/index-A1.css": "body{}",
    "/privacy": "policy", "/icon.svg": "<svg/>", "/icon-192.png": "png", "/site.webmanifest": "{}", ...replies,
  });
  const fetched: string[] = [];
  const passedOn: unknown[] = [];
  const on = new Map<string, Listener>();
  const clients = {
    windows: [] as { focus(): Promise<unknown> }[],
    opened: [] as string[],
    claim: async () => {},
    matchAll: async () => clients.windows,
    openWindow: async (url: string) => { clients.opened.push(url); },
  };
  const stubs: Record<(typeof GLOBALS)[number], unknown> = {
    self: { clients, skipWaiting: async () => {}, addEventListener: (type: string, f: Listener) => on.set(type, f) },
    caches: storage,
    location: { origin: ORIGIN },
    fetch: async (what: string | Ask) => {
      if (typeof what !== "string") passedOn.push(what);
      const path = typeof what === "string" ? what : new URL(what.url).pathname;
      fetched.push(path);
      const reply = server[path];
      if (reply === undefined) return new Response("not found", { status: 404 });
      return typeof reply === "function" ? reply() : new Response(bytes(reply));
    },
  };
  for (const g of GLOBALS) Object.defineProperty(globalThis, g, { value: stubs[g], configurable: true, writable: true });
  await import(`../../web/sw.ts?hostile=${++copy}`);

  const fire = (type: string, extra: object) => {
    const waits: Promise<unknown>[] = [];
    const listener = on.get(type);
    assert.ok(listener, `listens for ${type}`);
    listener({ waitUntil: (p: Promise<unknown>) => waits.push(p), ...extra });
    return Promise.all(waits);
  };
  /** Asks for an address. The answer is undefined when the worker keeps out of it. */
  const ask = (address: string, { method = "GET", mode = "cors" } = {}) => {
    let answer: Promise<Response> | undefined;
    const request: Ask = { url: new URL(address, ORIGIN).href, method, mode };
    const after = fire("fetch", { request, respondWith: (r: Promise<Response>) => { answer = r; } });
    return { answer, after, request };
  };
  const read = async (address: string, how = {}) => {
    const { answer } = ask(address, how);
    assert.ok(answer, `${address} is answered`);
    return (await answer).text();
  };
  const goOffline = () => { for (const p of Object.keys(server)) server[p] = offline; };
  const install = (extra: object = {}) => fire("install", extra);
  return { storage, server, fetched, passedOn, clients, fire, ask, read, goOffline, install };
}

/** Repeatable random numbers (mulberry32). */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(list: readonly T[]) => list[below(list.length)] };
}
const nameOf = (page: string, script: string) => `page-${createHash("sha256").update(page + script).digest("hex").slice(0, 16)}`;

// Addresses made to look like something else.

for (const [what, address] of [
  ["a site whose name starts with ours", "https://speed.test.evil.example/"],
  ["a site with our name as its user", "https://speed.test@evil.example/"],
  ["our name on another port", "https://speed.test:8443/"],
  ["our name without encryption", "http://speed.test/"],
  ["another site's file named like a saved one", "https://evil.example/assets/index-A1.css"],
  ["test traffic reached through the assets folder", "/assets/../api/down"],
  ["the health check with a query", "/healthz?x=/assets/a.js"],
]) {
  test(`keeps out of ${what}`, async () => {
    const w = await start();
    await w.install();
    w.fetched.length = 0;
    assert.equal(w.ask(address, { mode: "navigate" }).answer, undefined, address);
    await settle();
    assert.deepEqual(w.fetched, [], "and saves nothing because of it");
  });
}

for (const address of ["/?next=/api/down", "/apiary", "/healthz/more"]) {
  test(`still opens ${address} offline or not, though it resembles an address to skip`, async () => {
    const w = await start({ "/apiary": "from server", "/": "from server", "/healthz/more": "from server" });
    const { answer, request } = w.ask(address);
    assert.ok(answer, `${address} is answered`);
    assert.equal(await (await answer).text(), "from server");
    assert.equal(w.passedOn[0], request, "the request goes on unchanged");
  });
}

test("never answers anything but GET from saved files", async () => {
  const w = await start();
  await w.install();
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH", "PROPFIND"]) {
    for (const address of ["/", "/assets/index-A1.css"]) assert.equal(w.ask(address, { method }).answer, undefined, `${method} ${address}`);
  }
});

test("invariant: no spelling of a test traffic address is ever touched", async () => {
  const w = await start();
  const r = seeded(1);
  const parts = ["down", "up", "..x", "%2F", "assets", "é", "\u{1F4A9}", "%00", "a.js", "", "'\"<>"];
  for (let i = 0; i < 500; i++) {
    const before = r.pick(["", "/.", "/assets/..", "/x/y/../..", "/%2E", "/assets/a/%2e%2E/.."]);
    const address = `${ORIGIN}${before}/api/${Array.from({ length: r.below(4) }, () => r.pick(parts)).join("/")}?${r.pick(parts)}#${r.pick(parts)}`;
    assert.equal(w.ask(address, { mode: r.pick(["navigate", "cors", "no-cors"]) }).answer, undefined, `#${i} ${address}`);
  }
});

// Saved files.

test("finds a saved file whatever is put after its name, without asking the server", async () => {
  const w = await start();
  await w.install();
  w.fetched.length = 0;
  for (const tail of ["?v=1", "?" + "x".repeat(100_000), "?<script>", "#../../api/", "?%00"]) {
    assert.equal(await w.read(`/assets/index-A1.css${tail}`), "body{}", tail.slice(0, 20));
  }
  assert.deepEqual(w.fetched, []);
});

test("asks the server for a file that isn't saved, with the visitor's own request", async () => {
  const w = await start({ "/assets/caf%C3%A9.js": "coffee" });
  await w.install();
  const { answer, request } = w.ask("/assets/café.js?a=1");
  assert.equal(await (await answer!).text(), "coffee");
  assert.deepEqual(w.passedOn, [request]);
});

test("a saved page is found offline with a hostile query", async () => {
  const w = await start();
  await w.install();
  w.goOffline();
  assert.equal(await w.read("/?<img src=x onerror=alert(1)>&__proto__=1", { mode: "navigate" }), PAGE);
});

test("a page that was never saved is an error offline, not some other page", async () => {
  const w = await start();
  await w.install();
  w.goOffline();
  w.server["/constructor"] = offline;
  await assert.rejects(w.ask("/constructor", { mode: "navigate" }).answer!, { name: "TypeError", message: "Failed to fetch" });
});

// A server or network that misbehaves.

test("invariant: only the server's own failures (500 and up) bring out the saved page", async () => {
  const w = await start();
  await w.install();
  for (let code = 200; code <= 599; code++) {
    w.server["/privacy"] = status(code, "from server");
    const r = await w.ask("/privacy").answer!;
    if (code >= 500) assert.deepEqual([r.status, await r.text()], [200, "policy"], `status ${code}`);
    else assert.equal(r.status, code, `status ${code}`);
  }
});

test("lets a sign-in redirect through, which has status 0", async () => {
  const redirect = { status: 0, type: "opaqueredirect", ok: false } as Response;
  const w = await start();
  await w.install();
  w.server["/"] = () => redirect;
  assert.equal(await w.ask("/", { mode: "navigate" }).answer, redirect);
});

test("shows the server's error when nothing is saved", async () => {
  const w = await start({ "/": status(502, "bad gateway") });
  const r = await w.ask("/").answer!;
  assert.deepEqual([r.status, await r.text()], [502, "bad gateway"]);
});

test("a network that never answers brings out the saved page at 4 seconds, not before", async () => {
  const w = await start();
  await w.install();
  let fail!: (e: Error) => void;
  w.server["/"] = () => new Promise((_, no) => { fail = no; });
  let shown: Response | undefined;
  void w.ask("/").answer!.then((r) => { shown = r; });
  await settle();
  mock.timers.tick(3999);
  await settle();
  assert.equal(shown, undefined, "still waiting after 3999 ms");
  mock.timers.tick(1);
  await settle();
  assert.equal(await shown?.text(), PAGE);
  fail(new Error("reset at last")); // must not surface as an unhandled error
  await settle();
});

test("without a saved page, a very slow answer is still waited for", async () => {
  let reply!: (r: Response) => void;
  const w = await start({ "/": () => new Promise((yes) => { reply = yes; }) });
  const { answer } = w.ask("/");
  await settle();
  mock.timers.tick(120_000);
  await settle();
  reply(new Response("slow but here"));
  assert.equal(await (await answer!).text(), "slow but here");
});

test("invariant: answers within 4 seconds are used, later ones aren't", async () => {
  const w = await start();
  await w.install();
  const r = seeded(2);
  for (let i = 0; i < 60; i++) {
    const delay = r.pick([0, 1, 3998, 3999, 4001, 4002, 1e6, r.below(4000), 4001 + r.below(9000)]);
    w.server["/privacy"] = () => new Promise((yes) => setTimeout(() => yes(new Response("fresh")), delay));
    let shown = "nothing yet";
    void w.ask("/privacy").answer!.then(async (r) => { shown = await r.text(); });
    await settle();
    mock.timers.tick(Math.min(delay, 4000));
    await settle();
    await settle();
    assert.equal(shown, delay < 4000 ? "fresh" : "policy", `answer after ${delay} ms`);
  }
});

// Damaged or hostile pages while saving.

for (const [path, code] of [["/", 503], ["/index.js", 404], ["/assets/index-A1.css", 403]] as const) {
  test(`a ${code} for ${path} stops the save, says so, and leaves the old version alone`, async () => {
    const w = await start({ [path]: status(code) });
    w.storage.seed("page-old", { "/": "old page" });
    await assert.rejects(w.install(), { message: `${path}: ${code}` });
    assert.deepEqual(w.storage.names(), ["page-old"]);
  });
}

test("a page cut off halfway is not saved", async () => {
  const w = await start({ "/index.js": cutOff });
  w.storage.seed("page-old", { "/": "old page" });
  await assert.rejects(w.install(), { message: "connection lost" });
  assert.deepEqual(w.storage.names(), ["page-old"]);
});

test("only takes plain script and style names from the page, always from this site", async () => {
  const w = await start({
    "/": [
      "https://evil.example/assets/ours-1.js", "//evil.example/assets/ours-2.css", "assets/../api/move/x.js", "assets/%2e%2e/api/a.js",
      "myassets/no.js", "assets/deep/er.js", "assets/.js/", "assets/photo.png", "ASSETS/loud.js", "assets/\u202Egnp.js", "assets/ sp.js",
    ].join("\n"),
    "/index.js": "", "/assets/ours-1.js": "1", "/assets/ours-2.css": "2",
  });
  await w.install();
  assert.deepEqual([...w.storage.only().keys()].sort(), ["/assets/ours-1.js", "/assets/ours-2.css", ...BASICS].sort());
  assert.deepEqual(w.fetched.filter((p) => !/^\/(?!\/)/.test(p)), [], "nothing from elsewhere");
});

test("keeps the whole name of files with dots, dashes and underscores", async () => {
  const names = ["/assets/index-D_x-9.min.css", "/assets/_-.worker.js", "/assets/a.css.js"];
  const w = await start({ "/": "", "/index.js": names.map((n) => `"${n}"`).join(), ...Object.fromEntries(names.map((n) => [n, `is ${n}`])) });
  await w.install();
  w.goOffline();
  for (const n of names) assert.equal(await w.read(n), `is ${n}`, n);
});

test("a file named ten thousand times is fetched once", async () => {
  const w = await start({ "/": '"assets/a.js"'.repeat(10_000), "/assets/a.js": "a" });
  await w.install();
  assert.deepEqual(w.fetched.toSorted(), ["/assets/a.js", ...BASICS].sort());
});

test("finds a file named at the very end of a 4 MB page", async () => {
  const w = await start({ "/index.js": `${"assets/".repeat(600_000)}"assets/last.js"`, "/assets/last.js": "last" });
  await w.install();
  w.goOffline();
  assert.equal(await w.read("/assets/last.js"), "last");
});

test("saves bytes that aren't valid text exactly as they came", async () => {
  const odd = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff, 0xfe, 0xc3, 0x28, 0xed, 0xa0, 0x80]);
  const w = await start({ "/": odd, "/index.js": odd, "/icon-192.png": odd });
  await w.install();
  for (const p of ["/", "/index.js", "/icon-192.png"]) assert.deepEqual(w.storage.only().get(p), odd, p);
});

test("invariant: a version is named by its content, 16 hex digits, and holds exactly what was served", async () => {
  const r = seeded(3);
  const bits = ["é", "\u{1F680}", "\0", "\u2028", "<b>", "0", "\r\n", "assets/", ".js", "ß", "\uFFFD", "$&"];
  const w = await start();
  for (let i = 0; i < 200; i++) {
    const make = () => Array.from({ length: r.below(12) }, () => r.pick(bits)).join("") + " ";
    const [page, script] = [make() + i, make()];
    // Names the random text happens to form are served too.
    for (const [name] of (page + script).matchAll(/assets\/[.\w]+/g)) w.server[`/${name}`] = "chance";
    w.server["/"] = page;
    w.server["/index.js"] = script;
    await w.install();
    const input = `#${i} ${JSON.stringify([page, script])}`;
    assert.deepEqual(w.storage.names(), [nameOf(page, script)], input);
    assert.deepEqual([...w.storage.only()].filter(([p]) => p === "/" || p === "/index.js").sort(), [["/", bytes(page)], ["/index.js", bytes(script)]], input);
  }
});

test("invariant: whichever files fail, the version already saved stays as it was", async () => {
  const r = seeded(4);
  const paths = [...BASICS, "/assets/index-A1.css"];
  for (let i = 0; i < 40; i++) {
    const broken = [r.pick(paths), r.pick(paths)];
    const w = await start();
    for (const p of broken) w.server[p] = r.pick([offline, status(404), status(500), status(429)]);
    w.storage.seed("page-old", { "/": "old page", "/assets/old.js": "old script" });
    await assert.rejects(w.install(), `#${i} ${broken}`);
    assert.deepEqual(w.storage.names(), ["page-old"], `#${i} ${broken}`);
    assert.equal(w.storage.only().size, 2, `#${i} ${broken}`);
  }
});

// Full, blocked or odd storage.

const full = () => { throw new DOMException("no room", "QuotaExceededError"); };

test("when storage fills up, the old version still opens offline with its own files", async () => {
  const w = await start();
  w.storage.seed("page-old", { "/": "old page", "/assets/old.js": "old script" });
  w.storage.trouble = (step, what) => { if (step === "put" && what === "/index.js") full(); };
  await assert.rejects(w.install(), { name: "QuotaExceededError" });
  w.goOffline();
  assert.deepEqual([await w.read("/"), await w.read("/assets/old.js")], ["old page", "old script"]);
});

for (const [what, breakIt, mend] of [
  ["storage was full", (w) => { w.storage.trouble = (step, p) => { if (step === "put" && p.startsWith("/assets/")) full(); }; }, (w) => { w.storage.trouble = () => {}; }],
  ["a file was cut off", (w) => { w.server["/assets/index-A1.css"] = cutOff; }, (w) => { w.server["/assets/index-A1.css"] = "body{}"; }],
] as [string, (w: Awaited<ReturnType<typeof start>>) => void, (w: Awaited<ReturnType<typeof start>>) => void][]) {
  test(`a save that failed because ${what} is completed by the next one`, async () => {
    const w = await start();
    breakIt(w);
    await assert.rejects(w.install());
    mend(w);
    await w.install();
    w.goOffline();
    assert.equal(await w.read("/assets/index-A1.css"), "body{}");
  });
}

test("a visit with storage closed to writing still shows the page, and the failed save stays quiet", async () => {
  const w = await start();
  w.storage.trouble = (step) => { if (step === "open") throw new DOMException("denied", "SecurityError"); };
  const { answer, after } = w.ask("/", { mode: "navigate" });
  assert.equal(await (await answer!).text(), PAGE);
  assert.deepEqual(await after, [undefined]);
});

for (const [address, body] of [["/", PAGE], ["/assets/index-A1.css", "body{}"]]) {
  test(`${address} still comes from the server when storage can't be read`, async () => {
    const w = await start();
    w.storage.trouble = () => { throw new DOMException("denied", "SecurityError"); };
    assert.equal(await w.read(address), body);
  });
}

test("clears out every other version, however oddly it is named", async () => {
  const w = await start();
  const name = nameOf(PAGE, "app()");
  for (const old of ["", "__proto__", "page-", name.slice(0, -1), `${name}0`, name.toUpperCase(), ` ${name}`, "v1", "\u{1F4A9}"]) w.storage.seed(old, { "/": "old" });
  await w.install();
  assert.deepEqual(w.storage.names(), [name]);
});

test("a failing server during a visit costs neither the saved page nor an error", async () => {
  const w = await start();
  await w.install();
  const before = w.storage.names();
  w.server["/"] = status(503);
  const { answer, after } = w.ask("/", { mode: "navigate" });
  assert.equal(await (await answer!).text(), PAGE);
  assert.deepEqual(await after, [undefined]);
  assert.deepEqual(w.storage.names(), before);
});

test("installs where the browser refuses the shortcut for test traffic", async () => {
  const w = await start();
  await w.install({ addRoutes: () => Promise.reject(new TypeError("unknown source")) });
  assert.equal(w.storage.only().size, 7);
});

// Notifications.

test("a click opens this site, whatever address the notification carries", async () => {
  const w = await start();
  let closed = 0;
  const evil = "https://evil.example/";
  await w.fire("notificationclick", { action: evil, notification: { close: () => closed++, data: { url: evil }, tag: evil, body: evil } });
  assert.deepEqual([closed, w.clients.opened], [1, ["/"]]);
});

test("a click with many windows open brings only the first forward", async () => {
  const w = await start();
  const focused: number[] = [];
  w.clients.windows = Array.from({ length: 50 }, (_, i) => ({ focus: async () => focused.push(i) }));
  await w.fire("notificationclick", { notification: { close() {} } });
  assert.deepEqual([focused, w.clients.opened], [[0], []]);
});

test("a click closes the notification even if windows can't be listed", async () => {
  const w = await start();
  let closed = 0;
  w.clients.matchAll = () => Promise.reject(new Error("no list"));
  await assert.rejects(w.fire("notificationclick", { notification: { close: () => closed++ } }), { message: "no list" });
  assert.equal(closed, 1);
});
