import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { deleteLink, dropGone, linkFor, loadLinks, makeLink } from "../../web/links.ts";
import { type Entry, encode } from "../../web/record.ts";
import { refusalText } from "../../web/format.ts";

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));
const ping = { median: 12, min: 11, max: 20, jitter: 1, spikes: 0, count: 20 };
const entry: Entry = { at: 1.7e12, name: "Kitchen", result: { ping, download: 94, upload: 18, downloadPing: null, uploadPing: ping } };
function box(text?: string) {
  let v = text ?? null;
  return { getItem: () => v, setItem: (_: string, t: string) => void (v = t) };
}
function server(status: number, body?: unknown) {
  const calls: { url: string; o: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, o: RequestInit) => (calls.push({ url, o }), new Response(body === undefined ? null : JSON.stringify(body), { status }))) as typeof fetch;
  return calls;
}
const until = Date.now() + 1e9;

test("a short link is made without the name, remembered and deleted with its key", async () => {
  const store = box();
  let calls = server(201, { code: "k7f3qw2m", key: "secret", until });
  const made = await makeLink(store, entry);
  assert.equal(calls[0]!.o.body, encode(entry));
  assert.doesNotMatch(String(calls[0]!.o.body), /Kitchen/);
  assert.deepEqual(linkFor(store, entry), made);
  assert.equal(linkFor(store, { ...entry, at: 1 }), undefined);
  server(503);
  await assert.rejects(deleteLink(store, made), /couldn't be deleted/);
  assert.ok(linkFor(store, entry));
  calls = server(204);
  await deleteLink(store, made);
  assert.deepEqual([calls[0]!.url, (calls[0]!.o.headers as Record<string, string>)["X-Link-Key"]], ["/api/links/k7f3qw2m", "secret"]);
  assert.equal(linkFor(store, entry), undefined);
});

test("what goes wrong is said in words, and nothing is remembered", async () => {
  for (const [status, body, says] of [[429, {}, /a lot of short links/], [403, {}, /from your network/], [503, {}, /couldn't be made/], [201, { code: "../evil", key: "x", until }, /couldn't be made/], [201, null, /couldn't be made/]] as const) {
    const store = box();
    server(status, body);
    await assert.rejects(makeLink(store, entry), says);
    assert.deepEqual(loadLinks(store), []);
  }
  globalThis.fetch = (() => Promise.reject(new TypeError("offline"))) as typeof fetch;
  await assert.rejects(makeLink(box(), entry), /couldn't be made/);
});

test("damaged and expired links are left out", () => {
  const good = { data: "x", code: "k7f3qw2m", key: "k", until };
  for (const bad of ["{", "5", "null", "{}"]) assert.deepEqual(loadLinks(box(bad)), []);
  assert.deepEqual(loadLinks(box(JSON.stringify([null, 5, { ...good, code: "a/b" }, { ...good, until: 1 }, { ...good, key: 4 }, good]))), [good]);
});

test("a blocked visitor is told so, without a waiting time", () => {
  assert.equal(refusalText({ reason: "blocked", retryAfter: 9e6 }), "This site doesn't accept tests from your network. Its privacy policy says whom to ask.");
});

test("a link that the site no longer has is forgotten, and only then", async () => {
  const store = box();
  server(201, { code: "k7f3qw2m", key: "secret", until });
  const made = await makeLink(store, entry);
  for (const status of [403, 404, 500, 503]) {
    const calls = server(status);
    assert.equal(await dropGone(store, made), false, `${status}`);
    assert.equal(calls[0]!.o.headers, undefined, "the key would delete it");
  }
  globalThis.fetch = (() => Promise.reject(new TypeError("offline"))) as typeof fetch;
  assert.equal(await dropGone(store, made), false);
  assert.deepEqual(linkFor(store, entry), made);
  server(204);
  assert.equal(await dropGone(store, made), true);
  assert.equal(linkFor(store, entry), undefined);
});
