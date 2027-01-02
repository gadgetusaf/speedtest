// "Does the speed last?": the data it needs, what it makes of a run, and the run itself.
import assert from "node:assert/strict";
import { afterEach, describe, test, type TestContext } from "node:test";
import type { Point } from "../../web/SpeedChart.svelte";
import { movedGB } from "../../web/data.ts";
import { compareEnds, costText, longGB, longNeed, longVerdict, runLong } from "../../web/lasts.ts";
import { site } from "../../web/site.ts";

const was = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
afterEach(() => {
  Object.assign(globalThis, was);
  site.limits = { download: 0, upload: 0 };
});

/** Ten readings a second, from the speed in each second. */
const run = (speed: (second: number) => number): Point[] => Array.from({ length: 600 }, (_, i) => ({ s: (i + 1) / 10, mbps: speed(Math.floor(i / 10) + 1) }));
const CLEAN = { crowded: false, shared: false, hidden: false };
const says = (points: Point[], more = {}) => { const v = longVerdict("download", points, { ...CLEAN, ...more }); return [v.headline, ...v.notes].join(" "); };
const change = (points: Point[]) => compareEnds(points)?.change;
/** Goes up and down by this share, for four seconds each. */
const wobble = (by: number) => (s: number) => 1 + (Math.floor(s / 4) % 2 ? by : -by);

test("the data is a minute at the last speed, or a plain range", () => {
  assert.equal(longGB(1000), 7.5);
  assert.equal(longNeed(undefined), 7.5, "the data limit takes the most that is named");
  assert.equal(longNeed(100), 0.75);
  assert.match(costText("upload", 100), /last upload speed, it takes about 750 MB/);
  assert.match(costText("download", undefined), /75 MB at 10 Mbps, 750 MB at 100 Mbps and 7\.5 GB at 1,000 Mbps/);
  assert.ok(Math.abs(movedGB(run(() => 1000)) - 7.5) < 1e-6, "and a run at that speed counts as much");
});

describe("the judging", () => {
  test("a clear fall is said with both speeds, and blames nobody", () => {
    const v = says(run((s) => (s <= 25 ? 940 : 610)));
    assert.match(v, /^Your download fell from 940 to 610 Mbps\./);
    assert.match(v, /can't tell why/);
    assert.doesNotMatch(v, /throttl|provider|slows|blame/i);
    assert.match(longVerdict("upload", run((s) => (s <= 25 ? 40 : 20)), CLEAN).headline, /^Your upload fell from 40\.0 to 20\.0/);
  });
  test("it compares the 10 seconds after the warm-up with the last 20", () => {
    const f = compareEnds(run((s) => (s <= 2 ? 5 : s <= 12 ? 100 : s <= 40 ? 77 : 50)))!;
    assert.deepEqual([f.first, f.last, f.change], [100, 50, "fell"]);
  });
  test("a fast start of a few seconds counts too", () => assert.equal(change(run((s) => (s <= 8 ? 200 : 100))), "fell"));
  test("a slow slide is a fall", () => assert.equal(change(run((s) => 100 - s)), "fell"));
  test("under 15% it is about the same", () => {
    assert.match(says(run((s) => (s <= 30 ? 100 : 86))), /^Your download was about the same at the end as at the start: 100 Mbps, then 86\.0\./);
    assert.equal(change(run((s) => (s <= 30 ? 100 : 84))), "fell");
  });
  test("the usual wobble is no fall", () => {
    const w = wobble(0.15);
    assert.equal(change(run((s) => 100 * w(s))), "same");
  });
  test("a fall that isn't clearly more than the wobble can't be told", () => {
    const w = wobble(0.3);
    assert.equal(change(run((s) => (s <= 30 ? 100 : 80) * w(s))), "uneven");
    assert.match(says(run((s) => (s <= 30 ? 100 : 80) * w(s))), /^It can't be told.*up and down too much/);
  });
  test("a dip in the middle, or a fall near the end, isn't called the same", () => {
    assert.equal(change(run((s) => (s > 20 && s <= 30 ? 40 : 100))), "uneven");
    assert.equal(change(run((s) => (s > 52 ? 30 : 100))), "uneven");
  });
  test("a clear rise is no fall, and not the same", () => assert.match(says(run((s) => (s <= 25 ? 100 : 200))), /^Your download didn't fall\. It rose from 100 to 200 Mbps/));
  test("others testing, or a page in the background, leave no answer", () => {
    const fell = run((s) => (s <= 25 ? 900 : 300));
    assert.match(says(fell, { crowded: true }), /^It can't be told.*Other people were testing/);
    assert.match(says(fell, { hidden: true }), /^It can't be told.*in the background/);
  });
  test("nothing, too little or a run cut short leaves none either", () => {
    for (const points of [[], run(() => 0), run(() => 100).slice(0, 500), run(() => 100).filter((p) => p.s % 5 === 0)]) assert.match(says(points), /^It can't be told/);
  });
  test("a few readings in a second are enough, as in uploads", () => assert.equal(change(run((s) => (s <= 25 ? 100 : 50)).filter((_, i) => i % 9 === 8)), "fell"));
  test("at the server's own limit a drop may be hidden", () => {
    site.limits = { download: 1000, upload: 0 };
    assert.match(says(run(() => 950)), /at least 950 Mbps, then at least 950\..*may hide a drop/);
    assert.match(says(run((s) => (s <= 25 ? 950 : 500))), /^Your download fell from at least 950 to 500 Mbps/);
    assert.doesNotMatch(says(run(() => 500)), /may hide/);
  });
  test("one shared connection is said", () => assert.match(says(run(() => 500), { shared: true }), /one connection/));
});

test("it asks for one direction for a minute, and frees its place when stopped", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, o: RequestInit = {}) => (calls.push(`${o.method} ${url}`), new Response(null, { status: 204 }))) as typeof fetch;
  let worker!: { onmessage: (e: object) => void; got: any; ended: boolean };
  globalThis.location = { origin: "http://x" } as Location;
  globalThis.Worker = class { ended = false; got: unknown; onmessage = () => {}; constructor() { worker = this as never; } postMessage(m: unknown) { this.got = m; } terminate() { this.ended = true; } } as unknown as typeof Worker;
  const stop = new AbortController();
  const values: Point[] = [];
  const done = runLong("upload", { signal: stop.signal, onValue: (p) => values.push(p) });
  done.catch(() => {});
  assert.deepEqual(worker.got, { server: "http://x", duration: 58, warmup: 2, streams: 5, pings: 10, early: false, long: "upload" });
  worker.onmessage({ data: { type: "opened", test: "http://x/api/test/1" } });
  worker.onmessage({ data: { type: "progress", progress: { phase: "ping", value: 9, t: 0 } } });
  worker.onmessage({ data: { type: "progress", progress: { phase: "upload", value: 50, t: 1500 } } });
  assert.deepEqual(values, [{ s: 1.5, mbps: 50 }]);
  stop.abort();
  await assert.rejects(done);
  assert.deepEqual([calls, worker.ended], [["DELETE http://x/api/test/1?stopped"], true]);
});

/** Runs the real worker on a clock that only moves when everything is waiting. */
async function work(t: TestContext, long: "download" | "upload", said: object = {}, pingMs = 0) {
  let now = 0;
  let received = 0;
  const calls: string[] = [];
  const heard: any[] = [];
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "getEntriesByName", () => [{ requestStart: 1, responseStart: 2, nextHopProtocol: "http/1.1" }]);
  globalThis.location = { href: "http://x/" } as Location;
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const sockets = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: class { onclose?: () => void; constructor() { setTimeout(() => this.onclose?.(), 5); } close() {} } });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", sockets));
  globalThis.fetch = (async (url: string, o: RequestInit = {}) => {
    calls.push(`${o.method ?? "GET"} ${url.replace(/\?n=.*/, "")}`);
    if (url.endsWith("/api/test")) return Response.json({ id: "1" }, { status: 201 });
    if (o.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/upload")) {
      await new Promise((r) => setTimeout(r, 200));
      o.signal!.throwIfAborted();
      received += (o.body as Blob).size;
      return new Response(null, { status: 204 });
    }
    if (!url.includes("/download")) {
      if (pingMs) await new Promise((r) => setTimeout(r, pingMs));
      return Response.json({ t: now, bytes: received, ...said });
    }
    return new Response(new ReadableStream({
      start(c) {
        const timer = setInterval(() => c.enqueue(new Uint8Array(50_000)), 100);
        o.signal!.addEventListener("abort", () => { clearInterval(timer); c.error(o.signal!.reason); });
      },
    }));
  }) as typeof fetch;
  const self = { postMessage: (m: unknown) => heard.push(m), onmessage: null as null | ((e: object) => Promise<void>) };
  Object.assign(globalThis, { self });
  await import(`../../engine/worker.ts?${Math.random()}`);
  let done = false;
  void self.onmessage!({ data: { server: "http://x", duration: 58, warmup: 2, streams: 5, pings: 10, early: false, long } }).finally(() => (done = true));
  for (; !done; now += 50) {
    assert.ok(now < 90_000, "the server ends a test after 90 seconds");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(50);
  }
  return { calls, last: heard.at(-1), readings: heard.filter((m) => m.type === "progress" && m.progress.phase !== "ping").map((m) => m.progress), seconds: now / 1000 };
}

describe("the run itself", () => {
  for (const way of ["download", "upload"] as const) {
    test(`a steady ${way} goes on for all of the minute, and nothing runs the other way`, async (t) => {
      const r = await work(t, way);
      assert.deepEqual(r.last, { type: "lasted", found: { crowded: false, shared: false } });
      assert.deepEqual([...new Set(r.readings.map((p) => p.phase))], [way]);
      assert.ok(r.readings.at(-1).t >= 60_000 && r.readings.at(-1).t < 62_000, `${r.readings.at(-1).t}`);
      assert.ok(r.seconds < 70, `${r.seconds} s`);
      assert.equal(r.calls.filter((c) => c.endsWith(way === "download" ? "/upload" : "/download")).length, 0);
      assert.equal(r.calls.at(-1), "DELETE http://x/api/test/1?long");
      assert.equal(compareEnds(r.readings.map((p) => ({ s: p.t / 1000, mbps: p.value })))?.change, "same");
    });
  }
  test("others' tests are noticed, also in only a part of it", async (t) => assert.equal((await work(t, "download", { others: true })).last.found.crowded, true));
  test("slow pings still finish before the server's 90 seconds", async (t) => {
    const r = await work(t, "download", {}, 3000);
    assert.deepEqual(r.last, { type: "lasted", found: { crowded: false, shared: false } });
    assert.ok(r.seconds < 90, `${r.seconds} s`);
  });
});
