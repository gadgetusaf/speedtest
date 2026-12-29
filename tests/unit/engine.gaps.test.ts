import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { probe } from "../../engine/ping.ts";
import { measureUpload } from "../../engine/transfer.ts";

// Faults in the engine that the other tests let through.

/** Runs `work` on a clock that only moves when everything is waiting. */
async function onFakeClock<T>(t: TestContext, work: () => Promise<T>): Promise<T> {
  let now = 0, done = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const before = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: "http://test/" }, configurable: true });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "location", before);
    else delete (globalThis as { location?: unknown }).location;
  });
  const end = work().finally(() => (done = true));
  end.catch(() => {}); // reported by the return below
  for (; !done; now += 5) {
    assert.ok(now < 60_000, "still running after a minute");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5);
  }
  return end;
}

test("a ping under a millisecond is the network's time, not the script's", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    await new Promise((r) => setTimeout(r, 20));
    return new Response("{}");
  });
  t.mock.method(performance, "getEntriesByName", () => [{ requestStart: 100, responseStart: 100.5, nextHopProtocol: "http/1.1" }]);
  assert.equal((await onFakeClock(t, () => probe("http://test/1"))).rtt, 0.5);
});

test("a single ping under load is still reported", async (t) => {
  let pings = 0;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    if (url.endsWith("/upload")) return new Promise((_, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)));
    const n = pings++;
    // Quick until the warm-up is over, then one that lasts for the rest of the test.
    await new Promise((r) => setTimeout(r, n > 6 ? 1000 : 20));
    const at = n > 6 ? 1700 : n * 100;
    return new Response(JSON.stringify({ t: at, bytes: at * 125 }));
  }) as typeof fetch);
  const session = { server: "http://test", test: "http://test/1", duration: 1, warmup: 0.6, streams: 1, pings: 1, sockets: false };
  const { mbps, ping } = await onFakeClock(t, () => measureUpload(session, () => {}));
  assert.equal(mbps, 1);
  assert.equal(ping?.count, 1);
  assert.equal(ping.median, 1000);
});

test("reports with an endless time end the upload instead of never finishing", async (t) => {
  let pings = 0;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    if (url.endsWith("/upload")) return new Promise((_, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)));
    const n = pings++;
    return new Response(`{"t":${n > 3 ? "1e999" : n * 100},"bytes":${n * 12_500}}`);
  }) as typeof fetch);
  const session = { server: "http://test", test: "http://test/1", duration: 1, warmup: 0.5, streams: 1, pings: 1, sockets: false };
  await assert.rejects(onFakeClock(t, () => measureUpload(session, () => {})), { message: "The server sent a damaged report" });
});
