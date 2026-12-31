// Homes on a page that stays open: sleep, full storage, slow lines and messages that change address.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { renew, turnOff, turnOn } from "../../web/homenews.ts";
import { changeHomes, getResults, type Home, type HomeError, HOMES_KEY, loadHomes, moodNow, secrets, updateHome, type View } from "../../web/homes.ts";

const KEY = "00041061050R3GG28A1C60T3GF";
const OTHER = "00000000000000000000000001";
const T = Date.UTC(2026, 11, 30, 19, 2);
const MIN = 60_000;
const view: View = { heard: T, silent: false, state: { at: T, open: [], results: 0, made: T }, name: "", results: null, away: null, push: "BAAA", older: [], damaged: [], seen: {} };

test("good news from before a long sleep isn't shown as today's", () => {
  assert.equal(moodNow({ view, asked: T }, T + MIN)?.tone, "fine");
  assert.equal(moodNow({ view, asked: T }, T + 8 * 60 * MIN), null);
  // A view that just came is judged by its own time, though the page's clock is still behind.
  assert.equal(moodNow({ view, asked: T }, T - 8 * 60 * MIN)?.tone, "fine");
  assert.equal(moodNow({ view, asked: T, trouble: "unreachable" }, T)?.tone, "unknown");
  assert.equal(moodNow(undefined, T), null);
});

test("a home that couldn't be saved stays on the page, and is saved once there is room", () => {
  const m = new Map([[HOMES_KEY, JSON.stringify([{ key: KEY, seen: {} }])]]);
  let full = true;
  const store = {
    getItem: (k: string) => m.get(k) ?? null, removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => { if (full && v.length > m.get(k)!.length) throw new Error("QuotaExceededError"); m.set(k, v); },
  };
  const add = (all: Home[]): Home[] => [...all, { key: OTHER, seen: {} }];
  assert.throws(() => changeHomes(store, add));
  const page = add(loadHomes(store));
  full = false;
  const next = changeHomes(store, (all) => updateHome(all, KEY, { seen: { state: 2 } }), page);
  assert.deepEqual(next.map((h) => h.key), [KEY, OTHER]);
  assert.deepEqual(loadHomes(store), next);
});

test("results that break off halfway aren't called unreadable", async (t) => {
  const s = await secrets(KEY);
  const broken = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(20)); }, pull(c) { c.error(new TypeError("connection lost")); } });
  t.mock.method(globalThis, "fetch", async () => new Response(broken, { headers: { "X-Home-Version": "5" } }));
  await assert.rejects(getResults(s, 5), (e: HomeError) => e.why === "unreachable");
});

/** A browser with messages. Node has no indexedDB, which is like one that refuses storage. */
function browser(t: TestContext, endpoint: string, permission = "granted") {
  const sub = { endpoint, options: { applicationServerKey: new Uint8Array([4, 0, 0]).buffer }, unsubscribe: async () => true };
  const worker = { pushManager: { getSubscription: async () => sub, subscribe: async () => sub } };
  const fakes: Record<string, unknown> = {
    navigator: { serviceWorker: { getRegistration: async () => worker } },
    PushManager: class {}, Notification: { permission },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name)));
  }
  const told: { endpoint: string; on: boolean }[] = [];
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    told.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  });
  return told;
}

test("messages stop at the newer address, too", async (t) => {
  const told = browser(t, "https://push.example/new");
  const s = await secrets(KEY);
  await turnOff({ key: KEY, seen: {}, push: "https://push.example/old" }, s, false, false);
  assert.deepEqual(told, [{ endpoint: "https://push.example/old", on: false }, { endpoint: "https://push.example/new", on: false }]);
  told.length = 0;
  await turnOff({ key: KEY, seen: {}, push: "https://push.example/new" }, s, false, false);
  assert.equal(told.length, 1);
});

test("the site isn't told to send messages that this browser can't keep track of", async (t) => {
  const told = browser(t, "https://push.example/new");
  assert.deepEqual(await turnOn({ key: KEY, seen: {} }, await secrets(KEY), view), { how: "failed" });
  assert.deepEqual(told, []);
});

test("without permission, messages have ended", async (t) => {
  const told = browser(t, "https://push.example/new", "denied");
  assert.equal(await renew({ key: KEY, seen: {}, push: "https://push.example/new" }, await secrets(KEY), view), null);
  assert.deepEqual(told, []);
});
