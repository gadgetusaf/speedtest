// The improvements that followed the scan of December 2026.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { measureDownload, measureUpload } from "../../engine/transfer.ts";
import type { Session } from "../../engine/types.ts";

const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const session = (o: Partial<Session> = {}): Session => ({ server: "http://test", test: "http://test/api/test/1", duration: 0.8, warmup: 0.2, streams: 1, pings: 1, sockets: false, ...o });
const wait = (ms: number, signal?: AbortSignal | null) => new Promise<void>((ok, no) => {
  const timer = setTimeout(ok, ms);
  signal?.addEventListener("abort", () => (clearTimeout(timer), no(signal.reason)), { once: true });
});

interface Site { ping?: (n: number) => Promise<void> | void; upload?: (size: number, n: number) => Promise<number | void>; download?: (n: number) => number }
/** A server on the real clock. `download` says how many pieces a stream gets before it breaks. */
function site(t: { after(f: () => void): void }, s: Site) {
  const kept = [globalThis.fetch, globalThis.location] as const;
  t.after(() => { [globalThis.fetch, globalThis.location] = kept; });
  globalThis.location = { href: "http://test/" } as Location;
  const seen = { pings: 0, uploads: [] as number[], downloads: 0 };
  let bytes = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    if (url.includes("/download")) {
      let left = s.download?.(seen.downloads++) ?? Infinity;
      return new Response(new ReadableStream({
        start(c) {
          const timer = setInterval(() => (left-- > 0 ? c.enqueue(new Uint8Array(1000)) : (clearInterval(timer), c.error(new TypeError("network error")))), 5);
          signal.addEventListener("abort", () => { clearInterval(timer); try { c.error(signal.reason); } catch {} });
        },
      }));
    }
    if (init.method === "POST") {
      const { size } = init.body as Blob;
      seen.uploads.push(size);
      const status = (await Promise.race([s.upload?.(size, seen.uploads.length) ?? wait(20), wait(1e6, signal)])) || 204;
      return new Response(status === 204 ? null : "", { status });
    }
    await s.ping?.(seen.pings++);
    return Response.json({ t: performance.now(), bytes: (bytes += 1000) });
  }) as typeof fetch;
  return seen;
}

test("download: a connection that breaks is opened again, and the test goes on", async (t) => {
  const seen = site(t, { download: (n) => (n === 0 ? 30 : Infinity) });
  assert.ok((await measureDownload(session(), () => {})).mbps > 0.3);
  assert.equal(seen.downloads, 2);
});
test("download: one that breaks every time ends the test, soon", async (t) => {
  const seen = site(t, { download: () => 3 });
  const begun = performance.now();
  await assert.rejects(measureDownload(session({ duration: 8 }), () => {}), { message: "network error" });
  assert.equal(seen.downloads, 4);
  assert.ok(performance.now() - begun < 3_000);
});
test("upload: a count that got lost is asked for again", async (t) => {
  site(t, { ping: (n) => { if (n === 3) throw new TypeError("Failed to fetch"); } });
  assert.ok((await measureUpload(session(), () => {})).mbps > 0);
});

test("upload: so is the very first one", async (t) => {
  site(t, { ping: (n) => { if (n === 0) throw new TypeError("Failed to fetch"); } });
  assert.ok((await measureUpload(session(), () => {})).mbps > 0);
});

const MB = 1 << 20;
test("upload: pieces grow where answers take long, up to 16 MB, and only there", async (t) => {
  const far = site(t, { ping: () => wait(60), upload: () => wait(30) });
  await measureUpload(session(), () => {});
  assert.deepEqual([...new Set(far.uploads)], [4 * MB, 8 * MB, 16 * MB]);
  const near = site(t, { upload: () => wait(350) });
  await measureUpload(session(), () => {});
  assert.deepEqual([...new Set(near.uploads)], [4 * MB]);
});
for (const [how, no] of [["says no", () => 413], ["hangs up", () => { throw new TypeError("Failed to fetch"); }]] as const) {
  test(`upload: something that ${how} to a bigger piece gets small ones again`, async (t) => {
    const seen = site(t, { ping: () => wait(60), upload: async (size) => { await wait(30); if (size > 4 * MB) return no(); } });
    assert.ok((await measureUpload(session(), () => {})).mbps > 0);
    assert.equal(seen.uploads.filter((n) => n > 4 * MB).length, 1, "it was asked once");
    assert.ok(seen.uploads.length > 5);
  });
}

test("every limit can be set in .env, and is the server's own if it isn't", () => {
  const [compose, main, readme] = [file("compose.yaml"), file("server/main.go"), file("README.md")];
  for (const [option, name, kind] of [["max-tests", "MAX_TESTS", "IntVar"], ["tests-per-hour", "TESTS_PER_HOUR", "IntVar"], ["trust-proxy", "TRUST_PROXY", "BoolVar"], ["daily-gb", "DAILY_GB", "Float64"]] as const) {
    const [, or] = compose.match(new RegExp(`"-${option}=\\$\\{${name}:-(\\w+)\\}"`))!;
    const [, own] = main.match(new RegExp(`${kind}\\([^"\n]*"${option}", (\\w+),`))!;
    // Compose is the documented internet path, so it starts without trusting a proxy.
    assert.equal(or, option === "trust-proxy" ? "false" : own, option);
    if (option === "trust-proxy") assert.equal(own, "true", option);
    assert.match(readme, new RegExp(`^    ${name}=`, "m"));
  }
});

test("Compose uses the host network, so a first start needs no proxy network", () => {
  const [compose, readme, workflow] = [file("compose.yaml"), file("README.md"), file(".github/workflows/check.yml")];
  assert.match(compose, /network_mode: host/);
  assert.match(compose, /-addr=\$\{BIND_IP:-127\.0\.0\.1\}:\$\{PORT:-8080\}/);
  assert.match(compose, /-metrics-addr=\$\{STATUS_ADDR:-\}/);
  assert.doesNotMatch(compose, /PROXY_NETWORK/);
  assert.doesNotMatch(compose, /^\s+ports:/m);
  assert.match(readme, /TRUST_PROXY=true/);
  assert.match(readme, /STATUS_ADDR=127\.0\.0\.1:9090/);
  assert.match(readme, /TRUSTED_PROXIES=127\.0\.0\.1/);
  assert.doesNotMatch(readme, /PROXY_NETWORK/);
  assert.match(workflow, /NetworkMode/);
});
