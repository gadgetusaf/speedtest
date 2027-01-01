// One test for each bug that the scan of December 2026 found outside the server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { anySignal, groupBy } from "../../engine/compat.ts";
import { measureDownload, measureUpload } from "../../engine/transfer.ts";
import type { Result, Session } from "../../engine/types.ts";
import { diagnose } from "../../web/diagnose.ts";
import { Gate, send } from "../../web/move.ts";
import { compare, type Entry, tidyName } from "../../web/record.ts";
import { withoutOwn } from "../../web/report.ts";
import { NEW_CHECK, wifiVerdict } from "../../web/wifi.ts";

const ping = (median: number) => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20 });
const result = (download: number, upload: number): Result => ({ ping: ping(10), download, upload, downloadPing: ping(12), uploadPing: ping(12) });
const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

// ---- A device that sleeps during a test

const FROZEN = { message: "it was interrupted, as when a device sleeps" };
const session: Session = { server: "http://test", test: "http://test/api/test/1", duration: 0.6, warmup: 0.2, streams: 2, pings: 1, sockets: false };
/** Data flows by the real clock. The page's stands still or jumps, as asked. */
function link(t: { after(f: () => void): void }) {
  const kept = [globalThis.fetch, performance.now, globalThis.location] as const;
  const real = performance.now.bind(performance);
  const page = { ahead: 0, server: 0, late: 0 };
  performance.now = () => real() + page.ahead;
  globalThis.location = { href: "http://test/" } as Location;
  t.after(() => { [globalThis.fetch, performance.now, globalThis.location] = kept; });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    if (url.includes("/download")) {
      return new Response(new ReadableStream({
        start(c) {
          const timer = setInterval(() => c.enqueue(new Uint8Array(1000)), 5);
          signal.addEventListener("abort", () => (clearInterval(timer), c.error(signal.reason)));
        },
      }));
    }
    if (init.method === "POST") return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
    const at = real() + page.server;
    if (page.late) await new Promise((ok) => setTimeout(ok, page.late));
    return Response.json({ t: at, bytes: Math.round(real() * 100) });
  }) as typeof fetch;
  return page;
}
for (const [what, measure] of [["download", measureDownload], ["upload", measureUpload]] as const) {
  test(`${what}: a pause long enough to matter ends the test instead of lowering the result`, async (t) => {
    const page = link(t);
    setTimeout(() => (page.ahead = page.server = 14_000), 400);
    await assert.rejects(measure(session, () => {}), FROZEN);
  });
  test(`${what}: a short hiccup doesn't end the test`, async (t) => {
    const page = link(t);
    setTimeout(() => (page.ahead = page.server = 300), 400);
    assert.ok((await measure(session, () => {})).mbps > 0);
  });
}
test("upload: sleep is noticed even where the page's own clock stops for it", async (t) => {
  const page = link(t);
  setTimeout(() => (page.server = 14_000), 400);
  await assert.rejects(measureUpload(session, () => {}), FROZEN);
});
test("upload: an answer that waited in a full download queue is no sleep", async (t) => {
  const page = link(t);
  const fetching = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    page.late = init.method === "POST" || ++asked !== 3 ? 0 : 3_000;
    return fetching(url, init);
  }) as typeof fetch;
  assert.ok((await measureUpload({ ...session, duration: 4 }, () => {})).mbps > 0);
});

// ---- Browsers without the newest functions

test("grouping works as Map.groupBy does", () => {
  const xs = ["one", "two", "three", "four", "six"];
  assert.deepEqual([...groupBy(xs, (x) => x.length)], [...Map.groupBy(xs, (x) => x.length)]);
  assert.equal(groupBy([], String).size, 0);
});
test("joined signals stop with the first of them, with or without AbortSignal.any", (t) => {
  const any = AbortSignal.any;
  t.after(() => { AbortSignal.any = any; });
  for (const have of [true, false]) {
    if (!have) (AbortSignal as { any?: unknown }).any = undefined;
    const [a, b] = [new AbortController(), new AbortController()];
    const both = anySignal(a.signal, b.signal);
    assert.equal(both.aborted, false);
    b.abort("b");
    a.abort("a");
    assert.deepEqual([both.aborted, both.reason], [true, "b"], `${have}`);
    assert.equal(anySignal(new AbortController().signal, a.signal).reason, "a", `${have}: one that was over already`);
  }
});
test("names are tidied the same without toWellFormed and Segmenter", (t) => {
  const names = ["Kitchen", "a\ud83d", "\ude00b", "😀 ok", "x".repeat(40), "é".repeat(31)];
  const want = names.map(tidyName);
  assert.deepEqual(want.slice(1, 4), ["a\ufffd", "\ufffdb", "😀 ok"]);
  const kept = Intl.Segmenter;
  t.after(() => { (Intl as { Segmenter: unknown }).Segmenter = kept; });
  (Intl as { Segmenter?: unknown }).Segmenter = undefined;
  assert.deepEqual(names.map(tidyName), want);
});
test("nothing in the page needs a function that Safari 16 lacks", () => {
  for (const f of ["web/record.ts", "web/hours.ts", "web/trends.ts", "web/finder.ts", "web/move.ts", "engine/ping.ts"])
    assert.doesNotMatch(file(f), /Map\.groupBy|Object\.groupBy|AbortSignal\.any\(|toWellFormed|withResolvers/, f);
});

// ---- Moving tests while a speed test runs

test("waiting to send stops while a speed test runs, then goes on with the same code", async (t) => {
  const kept = globalThis.fetch;
  t.after(() => { globalThis.fetch = kept; });
  const calls: { what: string; signal: AbortSignal; answer: (status: number) => void }[] = [];
  globalThis.fetch = ((url: string, { signal }: { signal: AbortSignal }) => new Promise((ok, no) => {
    signal.addEventListener("abort", () => no(signal.reason));
    calls.push({ what: url.slice(url.lastIndexOf("/") + 1), signal, answer: (status) => ok(new Response(null, { status })) });
  })) as unknown as typeof fetch;
  const until = async (n: number) => { while (calls.length < n) await new Promise((r) => setTimeout(r, 5)); };
  const quiet = () => new Promise((r) => setTimeout(r, 50));
  const gate = new Gate();
  gate.set(true);
  const sent = send("ABCDEFGHJKMNPQRS", "{}", new AbortController().signal, () => {}, gate);
  await new Promise((r) => setTimeout(r, 300)); // making the key takes a moment
  assert.equal(calls.length, 0, "it began during a test");
  gate.set(false);
  await until(1);
  gate.set(true);
  await quiet();
  assert.deepEqual([calls.length, calls[0]!.signal.aborted], [1, true], "it kept a connection during a test");
  gate.set(false);
  await until(2);
  calls[1]!.answer(200);
  await until(3);
  calls[2]!.answer(204);
  await sent;
  assert.deepEqual(calls.map((c) => c.what), ["wait", "wait", "send"]);

  gate.set(true);
  const stop = new AbortController();
  const given = send("ABCDEFGHJKMNPQRS", "{}", stop.signal, () => {}, gate);
  setTimeout(() => stop.abort(new Error("cancelled")), 300);
  await assert.rejects(given, { message: "cancelled" });
});

// ---- What the page says

test("a plan that isn't reached isn't called delivered", () => {
  const said = (got: number) => diagnose(result(got, 20), { download: 10, upload: 20 }).advice.map((a) => `${a.title}. ${a.detail}`).join();
  assert.match(said(7.2), /You got 72% of the download you pay for\. .*cable/);
  assert.doesNotMatch(said(7.2), /Only a faster plan/);
  assert.doesNotMatch(said(8.9), /Only a faster plan/);
  assert.match(said(9), /Only a faster plan will raise your download/);
});
test("the headline doesn't call a connection fine that can't upload", () => {
  const { headline, ratings } = diagnose(result(200, 0.3));
  assert.equal(ratings[1]!.level, "Poor");
  assert.equal(headline, "Fast enough for several 4K streams at once. Upload is too slow for video calls.");
  assert.match(diagnose(result(200, 1.5)).headline, /stays responsive when busy/);
});

test("what is usual leaves out tests that others slowed", () => {
  const entry = (at: number, mbps: number): Entry => ({ at, result: result(mbps, mbps) });
  const history = [entry(6, 100), entry(5, 20), entry(4, 20), entry(3, 20), entry(2, 100), entry(1, 100)];
  assert.match(compare(history[0]!, history, new Set([3, 4, 5]))!, /^Download is about the same as your usual 100 Mbps/);
  assert.equal(compare(history[0]!, history, new Set([1, 3, 4, 5])), null, "one is too few to tell");
});
test("a Wi-Fi check gives no verdict from tests that others slowed", () => {
  const [near, far] = [[result(100, 100), result(100, 100)], [result(30, 30), result(30, 30)]];
  assert.match(wifiVerdict(near, far, NEW_CHECK, { download: 0, upload: 0 }, false)!.headline, /loses speed/);
  assert.match(wifiVerdict(near, far, NEW_CHECK, { download: 0, upload: 0 }, true)!.headline, /server was busy/);
});
test("dropouts of the device's own network are kept apart", () => {
  const drop = (start: number, offline = false) => ({ kind: "dropout" as const, start, end: start + 1000, ...(offline && { offline }) });
  const watch = { start: 0, end: 1e6, pings: 9, usual: 10, paused: 0, drops: [drop(1000), drop(5000, true)] };
  const { watches, own } = withoutOwn([watch]);
  assert.deepEqual([watches[0]!.drops, own], [[drop(1000)], [drop(5000, true)]]);
  assert.equal(watch.drops.length, 2, "the saved session stays as it was");
});

// ---- Building

test("builds always use the newest Go of the series, or a security fix would block itself", () => {
  const steps = file(".github/workflows/check.yml").split("\n").filter((l) => /^\s+with:.*go-version/.test(l));
  assert.equal(steps.length, 6);
  const series = /^FROM .*golang:(\d+\.\d+) /m;
  const want = file("Dockerfile").match(series)![1];
  assert.equal(file("server/cmd/finder/Dockerfile").match(series)![1], want);
  for (const s of steps) assert.match(s, new RegExp(`go-version: ${want}\\.x, check-latest: true`));
});
