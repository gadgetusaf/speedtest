// What the engine tells the site's log, and that it tells nothing without one.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runSpeedTest } from "../../engine/index.ts";
import { Curve, logTest } from "../../engine/session.ts";
import type { Result } from "../../engine/types.ts";
import { logNotice } from "../../web/site.ts";

const was = { fetch: globalThis.fetch, Worker: globalThis.Worker, location: globalThis.location };
afterEach(() => void Object.assign(globalThis, was));

const ping = { median: 12, min: 11, max: 20, jitter: 1, spikes: 0, count: 20 };
const result: Result = { ping, download: 94, upload: 18, downloadPing: null, uploadPing: ping, shared: false, crowded: true };

function asked(answer: () => Response | Promise<Response>) {
  const calls: { url: string; method: string; body?: string }[] = [];
  globalThis.fetch = (async (url: string, o: RequestInit = {}) => {
    calls.push({ url, method: o.method ?? "GET", ...(o.body ? { body: o.body as string } : {}) });
    return answer();
  }) as typeof fetch;
  return calls;
}

test("a curve has the latest speed of every half second, without holes", () => {
  const c = new Curve();
  for (const [t, v] of [[0, 1], [400, 2.04], [500, 3], [2100, 7], [NaN, 9], [-5, 9], [2200, Infinity]] as const) c.add(t, v);
  assert.deepEqual(c.points, [2, 3, 3, 3, 7]);
  c.add(1e9, 1);
  assert.equal(c.points.length, 100);
});

test("the result goes to the log, which ends the test", async () => {
  const calls = asked(() => new Response(null, { status: 204 }));
  const down = new Curve();
  down.add(0, 90);
  await logTest("http://x/api/test/1", result, down, new Curve());
  assert.equal(calls.length, 1);
  assert.equal(`${calls[0]!.method} ${calls[0]!.url}`, "POST http://x/api/test/1/result");
  assert.deepEqual(JSON.parse(calls[0]!.body!), { ...result, downloadCurve: [90], uploadCurve: [] });
});

for (const [name, answer] of [["was turned off", () => new Response("", { status: 404 })], ["can't be reached", () => Promise.reject(new TypeError("no"))]] as const)
  test(`the test still ends if the log ${name}`, async () => {
    const calls = asked(answer);
    await logTest("http://x/api/test/1", result, new Curve(), new Curve());
    assert.deepEqual(calls.map((c) => c.method), ["POST", "DELETE"]);
  });

/** Runs a test with a worker that says what it is told to. */
function run(log: boolean) {
  let worker!: { onmessage: (e: object) => void; ended: boolean };
  globalThis.location = { origin: "http://x" } as Location;
  globalThis.Worker = class { ended = false; onmessage = () => {}; constructor() { worker = this; } postMessage() {} terminate() { this.ended = true; } } as unknown as typeof Worker;
  const stop = new AbortController();
  const done = runSpeedTest({ log, signal: stop.signal }).then(() => "done", () => "failed");
  return { stop, done, tell: (data: object) => worker.onmessage({ data }) };
}

test("the log hears of a stopped and a failed test, and of no other", async () => {
  const calls = asked(() => new Response(null, { status: 204 }));
  const said = () => calls.splice(0).map((c) => `${c.method} ${c.url}`);
  const opened = { type: "opened", test: "http://x/api/test/1" };

  let r = run(true);
  r.tell(opened);
  r.stop.abort();
  assert.equal(await r.done, "failed");
  assert.deepEqual(said(), ["DELETE http://x/api/test/1?stopped"]);

  r = run(true);
  r.tell(opened);
  r.tell({ type: "error", message: "stalled" });
  await r.done;
  assert.deepEqual(said(), ["DELETE http://x/api/test/1?failed"]);

  r = run(true);
  r.tell(opened);
  r.tell({ type: "done", result });
  assert.equal(await r.done, "done");
  r.stop.abort();
  assert.deepEqual(said(), []);

  r = run(true); // stopped before the server answered
  r.stop.abort();
  await r.done;
  r = run(false);
  r.tell({ type: "error", message: "stalled" });
  await r.done;
  assert.deepEqual(said(), []);
});

test("the notice follows what is kept", () => {
  assert.equal(logNotice(""), "");
  assert.match(logNotice("full"), /results, your browser and your IP address\.$/);
  assert.match(logNotice("short"), /part of your IP address\.$/);
  assert.match(logNotice("none"), /the results and your browser\.$/);
});
