// One big download against many: the words, the runs, and how it opens and ends its test.
import assert from "node:assert/strict";
import { afterEach, describe, test, type TestContext } from "node:test";
import { RefusedError, runSingle } from "../../engine/index.ts";
import type { Single, SingleStep } from "../../engine/types.ts";
import { singleGB, singleVerdict } from "../../web/single.ts";
import { site } from "../../web/site.ts";

const was = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
afterEach(() => {
  Object.assign(globalThis, was);
  site.limits = { download: 0, upload: 0 };
});

describe("the answer", () => {
  const found = (first: number, all: number, again: number, crowded = false): Single => ({ first, all, again, crowded });
  const says = (f: Single | null) => { const v = singleVerdict(f); return [v.headline, ...v.notes].join(" "); };
  test("slower alone: both numbers, and nobody is blamed", () => {
    const v = says(found(200, 900, 220));
    assert.match(v, /^All together 900 Mbps, one download alone 210\./);
    assert.match(v, /Games, consoles/);
    assert.match(v, /count in megabytes\. There, one download alone reads about 26 MB\/s\./);
    assert.doesNotMatch(v, /throttl|provider/i);
  });
  test("a page that was in the background gets no verdict", () => {
    const v = singleVerdict(found(400, 420, 400), true);
    assert.match(v.headline, /in the background, so there's no clear answer yet/);
    assert.match(singleVerdict(found(400, 420, 400)).headline, /about as fast/);
  });
  test("the two single runs may differ by a quarter, and no more", () => {
    assert.match(says(found(75, 300, 100)), /^All together/);
    assert.match(says(found(100, 300, 75)), /^All together/);
    assert.match(says(found(74.9, 300, 100)), /^Your speed varied too much/);
    assert.match(says(found(100, 300, 74.9)), /^Your speed varied too much/);
  });
  test("about as fast from 80% on", () => {
    assert.match(says(found(80, 100, 80)), /about as fast/);
    assert.match(says(found(79, 100, 79)), /^All together/);
    assert.match(says(found(200, 100, 200)), /varied too much/, "one can't really be twice as fast as all");
  });
  test("nothing moving is no answer", () => {
    for (const f of [found(0, 0, 0), found(0, 100, 0), found(50, 0, 50), found(NaN, 1, 1)]) assert.match(says(f), /varied too much/);
  });
  test("it says when it can't tell", () => {
    assert.match(says(null), /can't be compared here.*one connection/);
    assert.match(says(found(200, 900, 210, true)), /server was busy/);
    site.limits = { download: 1000, upload: 0 };
    assert.match(says(found(900, 950, 920)), /this can't tell them apart.*one download alone reads at least 113 MB\/s/);
    assert.match(says(found(200, 950, 210)), /^All together at least 950 Mbps, one download alone 205\..*your line may be faster/);
  });
  test("the data is at most three downloads at the last speed", () => assert.equal(+singleGB(800).toFixed(3), 1.65));
});

describe("starting and ending", () => {
  function start() {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, o: RequestInit = {}) => (calls.push(`${o.method ?? "GET"} ${url}`), new Response(null, { status: 204 }))) as typeof fetch;
    let worker!: { onmessage: (e: object) => void; got: any; ended: boolean };
    globalThis.location = { origin: "http://x" } as Location;
    globalThis.Worker = class { ended = false; got: unknown; onmessage = () => {}; constructor() { worker = this as never; } postMessage(m: unknown) { this.got = m; } terminate() { this.ended = true; } } as unknown as typeof Worker;
    const stop = new AbortController();
    const steps: SingleStep[] = [];
    const done = runSingle({ signal: stop.signal, onStep: (s) => steps.push(s) });
    done.catch(() => {});
    return { calls, stop, steps, done, worker, tell: (data: object) => worker.onmessage({ data }) };
  }
  const opened = { type: "opened", test: "http://x/api/test/1" };

  test("it asks for the short run and passes on what it hears", async () => {
    const r = start();
    assert.deepEqual(r.worker.got, { server: "http://x", duration: 4, warmup: 1.5, streams: 5, pings: 0, single: true });
    r.tell(opened);
    r.tell({ type: "step", step: { step: 2, value: 90, t: 100 } });
    const found = { first: 1, all: 2, again: 1, crowded: false };
    r.tell({ type: "compared", found });
    assert.deepEqual(await r.done, found);
    assert.deepEqual(r.steps, [{ step: 2, value: 90, t: 100 }]);
    r.stop.abort();
    assert.deepEqual([r.calls, r.worker.ended], [[], true]);
  });
  test("a stopped and a failed one free their place at once", async () => {
    let r = start();
    r.tell(opened);
    r.stop.abort();
    await assert.rejects(r.done);
    assert.deepEqual([r.calls, r.worker.ended], [["DELETE http://x/api/test/1?stopped"], true]);
    r = start();
    r.tell(opened);
    r.tell({ type: "error", message: "stalled" });
    await assert.rejects(r.done, /stalled/);
    assert.deepEqual(r.calls, ["DELETE http://x/api/test/1?failed"]);
    r = start();
    r.tell({ type: "error", message: "no", refusal: { reason: "hourly", retryAfter: 60 } });
    await assert.rejects(r.done, RefusedError);
    assert.deepEqual(r.calls, []);
  });
});

/** Runs the real worker on a clock that only moves when everything is waiting,
 * against a server where each connection gets `each` Mbps. */
async function work(t: TestContext, { protocol = "http/1.1", crowded = false, each = 40 } = {}) {
  let now = 0;
  const calls: string[] = [];
  const said: any[] = [];
  const open = new Set<object>();
  const together: number[] = [];
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.mock.method(performance, "now", () => now);
  t.mock.method(performance, "getEntriesByName", () => [{ requestStart: 1, responseStart: 2, nextHopProtocol: protocol }]);
  globalThis.location = { href: "http://x/" } as Location;
  t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const sockets = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: class { onclose?: () => void; constructor() { setTimeout(() => this.onclose?.(), 5); } close() {} } });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", sockets));
  globalThis.fetch = (async (url: string, o: RequestInit = {}) => {
    calls.push(`${o.method ?? "GET"} ${url.replace(/\?n=.*/, "")}`);
    if (o.method === "POST") return Response.json({ id: "1" }, { status: 201 });
    if (o.method === "DELETE") return new Response(null, { status: 204 });
    if (!url.includes("/download")) return Response.json({ t: now, bytes: 0, crowded });
    const me = {};
    open.add(me);
    together.push(open.size);
    const body = new ReadableStream({
      start(c) {
        const timer = setInterval(() => c.enqueue(new Uint8Array((each * 1e6) / 8 / 10)), 100);
        o.signal!.addEventListener("abort", () => { clearInterval(timer); open.delete(me); c.error(o.signal!.reason); });
      },
    });
    return new Response(body);
  }) as typeof fetch;
  const self = { postMessage: (m: unknown) => said.push(m), onmessage: null as null | ((e: object) => Promise<void>) };
  Object.assign(globalThis, { self });
  await import(`../../engine/worker.ts?${Math.random()}`);
  let done = false;
  void self.onmessage!({ data: { server: "http://x", duration: 4, warmup: 1.5, streams: 5, pings: 0, single: true } }).finally(() => (done = true));
  for (; !done; now += 50) {
    assert.ok(now < 60_000, "still running after a minute");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(50);
  }
  return { calls, said, together, seconds: now / 1000, last: said.at(-1) };
}

describe("the run itself", () => {
  test("one, all and one again, in one test that is closed as compared", async (t) => {
    const r = await work(t);
    assert.equal(r.last.type, "compared");
    for (const [key, want] of [["first", 40], ["all", 200], ["again", 40]] as const) assert.ok(Math.abs(r.last.found[key] - want) < want * 0.05, `${key}: ${r.last.found[key]}`);
    assert.equal(r.last.found.crowded, false);
    assert.deepEqual(r.together, [1, 1, 2, 3, 4, 5, 1]);
    assert.equal(r.calls.filter((c) => c.startsWith("POST")).length, 1);
    assert.equal(r.calls.at(-1), "DELETE http://x/api/test/1?compared");
    assert.deepEqual(r.said[0], { type: "opened", test: "http://x/api/test/1" });
    assert.deepEqual([...new Set(r.said.filter((m) => m.type === "step").map((m) => m.step.step))], [1, 2, 3]);
    assert.ok(r.seconds > 16 && r.seconds < 21, `${r.seconds} s`);
  });
  test("others' tests are noticed", async (t) => assert.equal((await work(t, { crowded: true })).last.found.crowded, true));
  test("on one shared connection it downloads nothing", async (t) => {
    const r = await work(t, { protocol: "h2" });
    assert.deepEqual(r.last, { type: "compared", found: null });
    assert.deepEqual(r.together, []);
    assert.match(r.calls.at(-1)!, /^DELETE/);
  });
});
