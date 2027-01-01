// The worker where WebSockets break or are held back, and where a device sleeps during the pings.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { INTERRUPTED } from "../../engine/transfer.ts";
import { singleVerdict } from "../../web/single.ts";

interface Site {
  /** What the browser says about the nth request it is asked about. */
  protocol?: (n: number) => string;
  /** What the nth socket of a kind does; the trial isn't counted. Without it, none ever opens. */
  socket?: (kind: "download" | "upload", n: number) => { cutAt?: number; silent?: boolean };
  /** When the nth ping is sent, the device sleeps for this many ms. */
  sleep?: (n: number) => number;
  /** Only the computer's clock goes on during the sleep, not the page's. */
  stops?: boolean;
  /** Answers the nth ping instead of the usual server. */
  ping?: (n: number) => Response | undefined;
  /** Answers each upload, which otherwise takes all that it gets. */
  upload?: () => Response;
}

/** The server forgets a test after this long. */
const TEST_LIFE = 90_000;
const LINE = 200; // Mbps, which everything open shares

/** Runs the real worker on a clock that only moves when everything is waiting. */
async function run(t: TestContext, site: Site, options: object = {}) {
  let now = 0;
  let ahead = 0; // of the page's clock, if that stops during sleep
  let pings = 0;
  let asked = 0;
  let uploading = false;
  const calls: string[] = [];
  const said: any[] = [];
  const made = { download: 0, upload: 0 };
  const open = new Set<object>();
  const share = () => new Uint8Array((LINE * 1e6) / 8 / 20 / open.size);

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => now - ahead);
  t.mock.method(Date, "now", () => 1e12 + now);
  t.mock.method(performance, "getEntriesByName", () => [{ requestStart: 1, responseStart: 11, nextHopProtocol: site.protocol?.(++asked) ?? "h2" }]);
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);

  let trial = true;
  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    onopen?: () => void;
    onclose?: (e: { wasClean: boolean }) => void;
    onmessage?: (e: { data: ArrayBuffer }) => void;
    timer?: ReturnType<typeof setInterval>;
    constructor(url: string) {
      const kind = url.endsWith("/download") ? "download" : "upload";
      const does = trial ? {} : site.socket?.(kind, ++made[kind]) ?? {};
      trial = false;
      setTimeout(() => {
        if (!site.socket) return this.end();
        if (this.readyState) return;
        this.readyState = 1;
        this.onopen?.();
        if (kind === "upload" || does.silent) return;
        open.add(this);
        this.timer = setInterval(() => this.onmessage?.({ data: share().buffer }), 50);
      }, 50);
      if (does.cutAt) setTimeout(() => this.end(), does.cutAt);
    }
    end() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      clearInterval(this.timer);
      open.delete(this);
      this.onclose?.({ wasClean: false });
    }
    send() { this.bufferedAmount += 1 << 20; uploading = true; }
    close() { this.end(); }
  }
  const self = { postMessage: (m: unknown) => said.push(m), onmessage: null as null | ((e: object) => Promise<void>) };
  const fetch = async (url: string, o: RequestInit = {}) => {
    const path = url.replace(/^https?:\/\/x\/api\/test/, "").replace(/\?n=.*/, "");
    calls.push(`${o.method ?? "GET"} ${path}`);
    if (o.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "") return Response.json({ id: "1" }, { status: 201 });
    if (now > TEST_LIFE) return new Response("no such test", { status: 404 });
    if (path.endsWith("/upload")) {
      uploading = true;
      if (site.upload) return site.upload();
      return new Promise((_, no) => o.signal!.addEventListener("abort", () => no(o.signal!.reason)));
    }
    if (path.includes("/download")) {
      const me = {};
      open.add(me);
      return new Response(new ReadableStream({
        start(c) {
          const timer = setInterval(() => c.enqueue(share()), 50);
          o.signal!.addEventListener("abort", () => { clearInterval(timer); open.delete(me); c.error(o.signal!.reason); });
        },
      }));
    }
    pings++;
    const other = site.ping?.(pings);
    const slept = site.sleep?.(pings) ?? 0;
    // Answered only once the device is awake again.
    const answer = other ?? Response.json({ t: now, bytes: uploading ? now * 125 : 0 });
    now += slept;
    if (site.stops) ahead += slept;
    return answer;
  };
  for (const [name, value] of Object.entries({ WebSocket: FakeSocket, self, fetch, location: { href: "http://x/" } })) {
    const was = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => (was ? Object.defineProperty(globalThis, name, was) : delete (globalThis as Record<string, unknown>)[name]));
  }
  await import(`../../engine/worker.ts?solid${Math.random()}`);
  let done = false;
  void self.onmessage!({ data: { server: "http://x", duration: 2, warmup: 0.5, streams: 5, pings: 12, ...options } }).finally(() => (done = true));
  for (; !done; now += 10) {
    assert.ok(now < 3 * TEST_LIFE, "still running");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10);
  }
  const count = (call: RegExp) => calls.filter((c) => call.test(c)).length;
  return { last: said.at(-1), made, downloads: count(/^GET .*\/download/), uploads: count(/^POST .*\/upload/) };
}

// ---- A socket that breaks once

const once = (kind: string) => (k: string, n: number) => (k === kind && n === 2 ? { cutAt: 800 } : {});

test("a download socket that broke once and recovered doesn't put the upload on one connection", async (t) => {
  const r = await run(t, { socket: once("download") });
  assert.equal(r.last.type, "done", r.last.message);
  assert.equal(r.made.download, 6, "it is opened again");
  assert.deepEqual([r.downloads, r.uploads, r.made.upload], [0, 0, 5]);
  assert.equal(r.last.result.shared, false);
});

test("nor does an upload socket that broke once mark the result", async (t) => {
  const r = await run(t, { socket: once("upload") });
  assert.equal(r.last.type, "done", r.last.message);
  assert.deepEqual([r.made.upload, r.uploads], [6, 0]);
  assert.equal(r.last.result.shared, false);
});

for (const long of ["download", "upload"] as const) test(`nor the ${long} of a long test`, async (t) => {
  const r = await run(t, { socket: once(long) }, { long });
  assert.deepEqual(r.last, { type: "lasted", found: { crowded: false, shared: false } });
  assert.equal(r.made[long], 6);
});

test("a socket that breaks twice still counts as failed", async (t) => {
  const r = await run(t, { socket: (kind) => (kind === "download" ? { cutAt: 300 } : {}) });
  assert.equal(r.last.type, "done", r.last.message);
  assert.deepEqual([r.downloads, r.uploads], [5, 5]);
  assert.equal(r.last.result.shared, true);
});

// ---- One download against several

const single = { single: true, pings: 0 };

test("sockets that open but bring nothing: several downloads on one connection aren't compared", async (t) => {
  const r = await run(t, { socket: () => ({ silent: true }) }, single);
  assert.equal(r.downloads, 7);
  assert.deepEqual(r.last, { type: "compared", found: null });
  assert.match(singleVerdict(r.last.found).headline, /can't be compared here/);
});

test("nor are they if the browser names the shared connection late", async (t) => {
  const r = await run(t, { protocol: (n) => (n === 1 ? "" : "h2") }, { ...single, server: "https://x" });
  assert.deepEqual(r.last, { type: "compared", found: null });
});

test("a browser that never says, and one on HTTP/1.1, still get their comparison", async (t) => {
  for (const protocol of ["", "http/1.1"]) await t.test(protocol || "never", async (t) => {
    const r = await run(t, { protocol: () => protocol }, single);
    assert.ok(r.last.found?.all > 0, JSON.stringify(r.last));
  });
});

test("one broken socket, or one download alone that falls back, doesn't spoil a comparison", async (t) => {
  await t.test("broke once while all ran", async (t) => {
    const r = await run(t, { socket: (_, n) => (n === 3 ? { cutAt: 800 } : {}) }, single);
    assert.equal(r.made.download, 8);
    assert.ok(r.last.found?.all > 0, JSON.stringify(r.last));
  });
  await t.test("the first alone fell back", async (t) => {
    const r = await run(t, { socket: (_, n) => ({ silent: n === 1 }) }, single);
    assert.equal(r.downloads, 1);
    assert.ok(r.last.found?.all > 0, JSON.stringify(r.last));
  });
});

// ---- A device that sleeps during the pings

const gone = (r: { last: any }) => [r.last.type, r.last.message, r.last.failure];

for (const stops of [false, true]) test(`a test that ended while the device slept isn't blamed on the site${stops ? ", even if the page's clock stood still" : ""}`, async (t) => {
  const r = await run(t, { protocol: () => "http/1.1", sleep: (n) => (n === 5 ? 95_000 : 0), stops });
  assert.deepEqual(gone(r), ["error", INTERRUPTED, undefined]);
});

test("a short pause during the pings doesn't end the test", async (t) => {
  const r = await run(t, { protocol: () => "http/1.1", sleep: (n) => (n === 5 ? 5_000 : 0) });
  assert.equal(r.last.type, "done", r.last.message);
});

test("the site is still named if it says no without a pause, or for another reason", async (t) => {
  await t.test("no pause", async (t) => {
    const r = await run(t, { protocol: () => "http/1.1", ping: (n) => (n === 6 ? new Response("gone", { status: 404 }) : undefined) });
    assert.deepEqual(gone(r), ["error", "Ping failed: HTTP 404", "site"]);
  });
  await t.test("a proxy that refuses uploads", async (t) => {
    const r = await run(t, { protocol: () => "http/1.1", sleep: (n) => (n === 5 ? 5_000 : 0), upload: () => new Response("too large", { status: 413 }) });
    assert.deepEqual(gone(r), ["error", "Upload failed: HTTP 413", "site"]);
  });
});
