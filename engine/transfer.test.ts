import assert from "node:assert/strict";
import { test } from "node:test";
import { measureDownload, measureUpload } from "./transfer.ts";

const options = { server: "http://test", test: "http://test/api/test/1", duration: 0.3, warmup: 0.1, streams: 5, pings: 1 };
globalThis.location ??= { href: "http://test/" } as Location;

/** A server that sends 1 KB every 10 ms, and receives uploads at 1 Mbps. */
function fakeServer() {
  const open = { download: 0, upload: 0 };
  const start = performance.now();
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    if (url.includes("/download")) {
      open.download++;
      return new Response(
        new ReadableStream({
          start(c) {
            const timer = setInterval(() => c.enqueue(new Uint8Array(1000)), 10);
            signal.addEventListener("abort", () => (clearInterval(timer), c.error(signal.reason)));
          },
        }),
      );
    }
    if (init.method === "POST") {
      open.upload++;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    const t = performance.now() - start;
    return Response.json({ t, bytes: open.upload && Math.round(t * 125) });
  }) as typeof fetch;
  return open;
}

test("download uses every stream, leaving one of the browser's 6 for ping", async (t) => {
  // On a clock that only moves when everything is waiting: real timers that come late would lower the speed.
  let now = 0;
  let done = false;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => now);
  const open = fakeServer();
  const end = measureDownload(options, () => {}).finally(() => (done = true));
  end.catch(() => {}); // reported by the await below
  for (; !done; now += 5) {
    assert.ok(now < 60_000, "still running after a minute");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5);
  }
  const { mbps, ping } = await end;
  assert.equal(open.download, 5);
  assert.ok(mbps > 3.5 && mbps < 4.5, `${mbps}`); // 5 streams of 0.8 Mbps
  assert.ok(ping && ping.count > 0);
});

test("upload uses every stream and gets its byte counts from pings", async () => {
  const open = fakeServer();
  const { mbps, ping } = await measureUpload(options, () => {});
  assert.equal(open.upload, 5);
  assert.ok(Math.abs(mbps - 1) < 0.02, `${mbps}`);
  assert.ok(ping && ping.count > 0);
});
