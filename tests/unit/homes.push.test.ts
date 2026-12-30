// What the service worker shows when an empty message about homes arrives.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { newsOf, onNewAddress, onPush } from "../../web/homepush.ts";
import { newsKey } from "../../web/homenews.ts";

const T = Date.UTC(2026, 11, 30, 19, 2);
const cabin = { id: "a".repeat(32), read: "b".repeat(64), name: "Cabin", news: "" };
const mum = { id: "c".repeat(32), read: "d".repeat(64), name: "Mum", news: "" };

function setup(t: TestContext, homes: (typeof cabin)[], answers: Record<string, unknown>) {
  const kept = new Map(homes.map((h) => [h.id, h]));
  const shown: { title: string; body: string; tag: string }[] = [];
  const asked: [string, RequestInit][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    asked.push([url, init]);
    const a = answers[new Headers(init.headers).get("X-Home")!];
    if (a === undefined) throw new TypeError("offline");
    return typeof a === "number" ? new Response("", { status: a }) : Response.json(a);
  });
  const store = { all: async () => [...kept.values()], put: async (w: typeof cabin) => void kept.set(w.id, w) };
  return { kept, shown, asked, store, push: () => onPush(async (title, o) => void shown.push({ title, body: o.body!, tag: o.tag! }), store) };
}

test("names the home that the news is about, once", async (t) => {
  const answers: Record<string, unknown> = { [cabin.id]: { heard: T, silent: true, away: null }, [mum.id]: { heard: T, silent: false, away: null } };
  const s = setup(t, [cabin, mum], answers);
  await s.push();
  assert.equal(s.shown.length, 1);
  assert.equal(s.shown[0]!.title, "Cabin");
  assert.match(s.shown[0]!.body, /^Not heard from since /);
  assert.equal(s.asked[0]![0], "/api/home/alive"); // no number, no secret
  answers[cabin.id] = { heard: T + 9e6, silent: false, away: [T, T + 9e6] };
  await s.push();
  assert.match(s.shown[1]!.body, /^Back in touch/);
  assert.equal(s.shown[1]!.tag, s.shown[0]!.tag); // takes the old one's place
  await s.push(); // nothing new, but browsers insist on something
  assert.equal(s.shown[2]!.title, "News from one of your homes");
  for (const x of s.shown) assert.doesNotMatch(x.body, /outage|power cut/i);
});

test("shows something neutral if it can't know", async (t) => {
  for (const a of [undefined, 404, 503, null, {}, { heard: T, silent: null }, { heard: "x", silent: true }, { heard: T, silent: "yes" }, { heard: T, silent: false, away: ["<b>", 5] }]) {
    const s = setup(t, [cabin], { [cabin.id]: a });
    await s.push();
    assert.deepEqual(s.shown.map((x) => x.title), ["News from one of your homes"], JSON.stringify(a));
    t.mock.restoreAll();
  }
  const s = setup(t, [], {});
  await onPush(async (title) => void s.shown.push({ title, body: "", tag: "" }), { all: async () => { throw new Error("no storage"); }, put: async () => {} });
  assert.equal(s.shown.length, 1);
});

test("the page and the worker agree on what is news", () => {
  for (const v of [{ silent: true, heard: T, away: null }, { silent: false, heard: T, away: [T - 9, T] as [number, number] }]) {
    assert.equal(newsOf(cabin, v)!.news, newsKey(v));
    assert.equal(newsOf({ ...cabin, news: newsKey(v) }, v), null);
  }
});

test("a new address is told to the site for each home", async (t) => {
  const s = setup(t, [cabin, mum], { [cabin.id]: {}, [mum.id]: {} });
  await onNewAddress(async () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/new" }), s.store);
  assert.deepEqual(s.asked.map(([url, i]) => [url, i.body]), Array(2).fill(["/api/home/push", '{"endpoint":"https://fcm.googleapis.com/fcm/send/new","on":true}']));
  await onNewAddress(async () => { throw new Error("no"); }, s.store);
  assert.equal(s.asked.length, 2);
});
