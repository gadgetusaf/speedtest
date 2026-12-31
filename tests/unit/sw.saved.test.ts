// A page opened from the saved copy gets the rest of its files from there too.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const HOME = "https://speed.test";
let copies = 0;

async function start(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const asked: string[] = [];
  const on = new Map<string, (e: unknown) => void>();
  const w = {
    asked,
    network: (path: string): Promise<Response> => Promise.resolve(new Response(`new ${path}`)),
    get(path: string, more: { mode?: string; clientId?: string; resultingClientId?: string } = {}): Promise<Response> {
      const { mode = "no-cors", ...ids } = more;
      let answer: Promise<Response> | undefined;
      on.get("fetch")!({
        request: { url: HOME + path, method: "GET", mode }, ...ids,
        waitUntil: () => {}, respondWith: (p: Promise<Response>) => { answer = p; },
      });
      return answer!;
    },
  };
  const fakes: Record<string, unknown> = {
    self: { addEventListener: (type: string, f: (e: unknown) => void) => on.set(type, f) },
    location: new URL(HOME),
    // The save that follows a visit fails, and so leaves the saved copy alone.
    fetch: (what: unknown) => {
      if (typeof what === "string") return Promise.reject(new TypeError("not now"));
      const path = new URL((what as { url: string }).url).pathname;
      asked.push(path);
      return w.network(path);
    },
    caches: { match: async (path: string) => (["/", "/index.js", "/privacy"].includes(path) ? new Response(`saved ${path}`) : undefined) },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name)));
  }
  await import(`../../web/sw.ts?saved=${copies++}`);
  return w;
}
const never = () => new Promise<Response>(() => {});
const settle = () => new Promise<void>((r) => setImmediate(r));
const text = async (p: Promise<Response>) => (await p).text();

test("on a dead network, only the page itself is waited for", async (t) => {
  const w = await start(t);
  w.network = never;
  const page = w.get("/", { mode: "navigate", resultingClientId: "one" });
  await settle();
  t.mock.timers.tick(4000);
  assert.equal(await text(page), "saved /");
  assert.equal(await text(w.get("/index.js", { clientId: "one" })), "saved /index.js", "without another wait");
  assert.deepEqual(w.asked, ["/"]);
});

test("a saved page never gets a newer script, though the server is back", async (t) => {
  const w = await start(t);
  const back = w.network;
  w.network = () => Promise.resolve(new Response("", { status: 502 }));
  assert.equal(await text(w.get("/", { mode: "navigate", resultingClientId: "one" })), "saved /");
  w.network = back;
  assert.equal(await text(w.get("/index.js", { clientId: "one" })), "saved /index.js");
  // Everyone else asks the server first, and so does this page's next visit.
  assert.equal(await text(w.get("/index.js", { clientId: "two" })), "new /index.js");
  assert.equal(await text(w.get("/", { mode: "navigate", clientId: "one", resultingClientId: "three" })), "new /");
  assert.equal(await text(w.get("/index.js", { clientId: "three" })), "new /index.js");
});
