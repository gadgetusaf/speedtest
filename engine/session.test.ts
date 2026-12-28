import assert from "node:assert/strict";
import { test } from "node:test";
import { openTest, RefusedError } from "./session.ts";

const answer = (r: Response) => (globalThis.fetch = (async () => r) as typeof fetch);

test("opening a test gives its URL", async () => {
  answer(Response.json({ id: "abc" }, { status: 201 }));
  assert.equal(await openTest("http://test"), "http://test/api/test/abc");
});

test("a refusal carries the reason and the wait", async () => {
  answer(Response.json({ reason: "hourly", retryAfter: 120 }, { status: 429 }));
  await assert.rejects(openTest("http://test"), (e) => {
    assert.ok(e instanceof RefusedError);
    assert.deepEqual(e.refusal, { reason: "hourly", retryAfter: 120 });
    return true;
  });
});

test("an error page from a proxy isn't mistaken for a refusal", async () => {
  answer(new Response("<h1>Bad gateway</h1>", { status: 502 }));
  await assert.rejects(openTest("http://test"), /HTTP 502/);
});
