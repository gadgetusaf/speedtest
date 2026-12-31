// What "When it's slow" and its report add in words: how far you've got, and what the tests say about the plan.
import assert from "node:assert/strict";
import { test } from "node:test";
import { soFar } from "../../web/hours.ts";
import { diagnose } from "../../web/diagnose.ts";
import { byName, type Entry } from "../../web/record.ts";
import { planSummary, summarize, telling } from "../../web/report.ts";
import { site } from "../../web/site.ts";

const ping = { median: 20, min: 20, max: 20, jitter: 1, spikes: 0, count: 20 };
const at = (day: number, hour: number, download = 100, upload = 10): Entry =>
  ({ at: new Date(2026, 5, day, hour).getTime(), result: { ping, download, upload, downloadPing: null, uploadPing: null } });
const say = (es: Entry[], download: number, upload = 0) => planSummary(summarize(es, { download, upload }), es.length);

test("progress lists the parts of the day in order, without tests that others slowed", () => {
  const es = [at(3, 20), at(2, 9), at(1, 21), at(1, 20)];
  assert.equal(soFar(es, new Set()), "So far: mornings 1 test on 1 day, evenings 3 tests on 2 days.");
  assert.equal(soFar(es, new Set([es[1]!.at])), "So far: evenings 3 tests on 2 days.");
  assert.equal(soFar([], new Set()), "");
});

test("the plan's sentence counts slow tests, and is empty without a plan", () => {
  const es = [at(1, 9, 100), at(2, 9, 300), at(3, 9, 320), at(4, 9, 400)];
  assert.equal(say(es, 0), "");
  assert.equal(say(es, 500), "Download was usually 310 Mbps, 62% of the 500 Mbps in the plan. 3 of 4 tests were under 70% of it.");
  assert.equal(say(es, 400), "Download was usually 310 Mbps, 78% of the 400 Mbps in the plan. 1 of 4 tests was under 70% of it.");
  assert.equal(say(es, 0, 10), "Upload was usually 10.0 Mbps, 100% of the 10.0 Mbps in the plan. No test was under 70% of it.");
  assert.equal(say(es.slice(0, 1), 500), "Download was 100 Mbps, 20% of the 500 Mbps in the plan.");
});

test("a result at the server's own limit isn't held against the plan", () => {
  const old = site.limits.download;
  site.limits.download = 100;
  try {
    assert.equal(say([at(1, 9), at(2, 9)], 500), "Download was usually at least 100 Mbps, about the most this server can deliver.");
  } finally {
    site.limits.download = old;
  }
});

test("the line is judged without tests that others slowed, unless there are no others", () => {
  const es = [at(3, 9, 50), at(2, 9, 480), at(1, 9, 490)];
  assert.deepEqual(telling(es, new Set([es[0]!.at])), es.slice(1));
  assert.deepEqual(telling(es, new Set()), es);
  assert.deepEqual(telling(es, new Set(es.map((e) => e.at))), es);
  assert.deepEqual(telling([], new Set()), []);
});

test("busy ping by name is the one each test is graded by", () => {
  const p = (median: number) => ({ ...ping, median, min: median, max: median });
  for (const [down, up] of [[p(30), p(90)], [p(90), p(30)], [p(40), null], [null, p(40)], [p(0), p(0)], [null, null]] as const) {
    const es = ["Attic", "Desk"].map((name, i): Entry => ({ at: i, name, result: { ping, download: 100, upload: 10, downloadPing: down, uploadPing: up } }));
    const want = diagnose(es[0]!.result).busy?.ping ?? null;
    assert.deepEqual(byName(es).map((g) => g.busy), [want, want]);
  }
});
