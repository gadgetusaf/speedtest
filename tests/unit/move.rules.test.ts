import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, pbkdf2Sync, webcrypto } from "node:crypto";
import { before, test } from "node:test";
import type { TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { MAX_FILE } from "../../web/backup.ts";
import { MoveError, fromLink, newCode, readCode, readTyped, receive, seal, secrets, send, showCode, toLink, unseal } from "../../web/move.ts";

const CODE = "ABCDEFGHJKMNPQRS";
const TEXT = '{"name":"Küche 🏠"}';
type Bytes = Uint8Array<ArrayBuffer>;

// The same scheme, written a second time from the README with another library. If the two
// ever differ, a page from before an update can't talk to one from after it.
const derived = pbkdf2Sync(CODE, "speedtest move 1", 100_000, 48, "sha512");
const ROOM = derived.subarray(0, 16).toString("hex");
const KEY = derived.subarray(16);
function lock(plain: Uint8Array): Bytes {
  const iv = Buffer.alloc(12, 7);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  return new Uint8Array(Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]));
}
function open(sealed: Uint8Array): string {
  const d = createDecipheriv("aes-256-gcm", KEY, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(-16));
  return gunzipSync(Buffer.concat([d.update(sealed.subarray(12, -16)), d.final()])).toString();
}

let key: CryptoKey;
let bits: ArrayBuffer;
before(async () => {
  ({ key } = await secrets(CODE));
  bits = new Uint8Array(derived).buffer;
});

interface Call { what: string; url: string; init: RequestInit; allowed: number; timeOut: () => void }
interface Net { calls: Call[]; pauses: number[]; clock: { now: number }; asked: () => string[] }
type Answer = Response | Error | "hang";

/** A server that answers with `answer`, and a clock that only moves when the page pauses. */
function net(t: TestContext, answer: (call: Call, n: number) => Answer): Net {
  const calls: Call[] = [], pauses: number[] = [], clock = { now: 1_000_000 };
  let last = { ms: 0, stop: new AbortController() };
  t.mock.method(Date, "now", () => clock.now);
  t.mock.method(globalThis, "setTimeout", ((next: () => void, ms: number) => {
    pauses.push(ms);
    clock.now += ms;
    queueMicrotask(next);
  }) as unknown as typeof setTimeout);
  t.mock.method(AbortSignal, "timeout", (ms: number) => (last = { ms, stop: new AbortController() }).stop.signal);
  // Slow on purpose, and checked for real in the tests of secrets().
  t.mock.method(webcrypto.subtle, "deriveBits", async () => bits);
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const { ms, stop } = last;
    const call = { what: url.split("/").at(-1)!, url, init, allowed: ms, timeOut: () => stop.abort(new DOMException("slow", "TimeoutError")) };
    calls.push(call);
    if (calls.length > 1000) throw new Error("asks forever");
    return new Promise<Response>((yes, no) => {
      const signal = init.signal!;
      const cut = () => no(signal.reason);
      signal.addEventListener("abort", cut);
      const a = answer(call, calls.length);
      if (signal.aborted) cut();
      else if (a instanceof Error) no(a);
      else if (a !== "hang") yes(a);
    });
  });
  return { calls, pauses, clock, asked: () => calls.map((c) => c.what) };
}
const status = (n: number, headers: Record<string, string> = {}) => new Response(null, { status: n, headers });
const offline = () => new TypeError("Failed to fetch");
const never = () => assert.fail("said it was on its way");
const calm = () => new AbortController().signal;
const why = (w: string) => (e: unknown) => {
  assert.ok(e instanceof MoveError, `not a MoveError: ${e}`);
  assert.equal(e.why, w);
  return true;
};
const same = (reason: unknown) => (e: unknown) => {
  assert.equal(e, reason);
  return true;
};

// Codes and links

test("a new code uses 5 bits of each of 16 random bytes, and all 32 letters", (t) => {
  let from = 224; // the upper bits must not matter
  t.mock.method(webcrypto, "getRandomValues", (a: Uint8Array) => {
    assert.equal(a.length, 16);
    return a.map(() => from++);
  });
  assert.equal(newCode() + newCode(), "0123456789ABCDEFGHJKMNPQRSTVWXYZ");
});
test("a code is shown in four groups of four", () => assert.equal(showCode("0123456789ABCDEF"), "0123-4567-89AB-CDEF"));
test("every letter a code can have is accepted in lower case", () => {
  assert.equal(readCode("0123456789abcdef"), "0123456789ABCDEF");
  assert.equal(readCode("ghjkmnpqrstvwxyz"), "GHJKMNPQRSTVWXYZ");
});
for (const [name, gap] of [["en dashes", "–"], ["em dashes", "—"]] as const)
  test(`a code pasted with ${name} is read`, () => assert.equal(readCode(CODE.match(/.{4}/g)!.join(gap)), CODE));
test("the whole link pasted in place of the code is read, and a broken one isn't", () => {
  assert.equal(readTyped(toLink("https://speed.example.com/", CODE)), CODE);
  assert.equal(readTyped(` ${showCode(CODE).toLowerCase()} `), CODE);
  assert.equal(readTyped(toLink("https://speed.example.com/", CODE.slice(1))), null);
  assert.equal(readTyped("https://speed.example.com/"), null);
});
test("dashes don't count towards the 16 letters", () => assert.equal(readCode("ABCD-EFGHJKMNPQR"), null));
test("a link keeps the page's path and puts the code only after the #", () => {
  const link = toLink("https://speed.example/test/", CODE);
  assert.equal(link, `https://speed.example/test/#move=${CODE}`);
});
test("a link's code may be retyped with dashes, small letters and lookalikes", () => assert.equal(fromLink("#move=abcd-efgh-jkmn-pqol"), "ABCDEFGHJKMNPQ01"));
test("a link cut off right after the = is broken, not absent", () => assert.equal(fromLink("#move="), null));
test("a code further along another kind of link is not a move", () => assert.equal(fromLink(`#r=1#move=${CODE}`), undefined));

// Encryption

test("the room is the first 16 bytes of PBKDF2 with SHA-512, in hex", async () => assert.equal((await secrets(CODE)).room, ROOM));
test("this opens what another program sealed with the code", async () => assert.equal(await unseal(lock(gzipSync(TEXT)), key), TEXT));
test("letters split between two unpacked pieces arrive whole", async () => {
  const text = "a" + "€".repeat(100_000);
  assert.ok((await unseal(await seal(text, key), key)) === text, "the text changed");
});
test("a backup of exactly the largest size opens", async () => {
  const text = "0".repeat(MAX_FILE);
  assert.ok((await unseal(lock(gzipSync(text)), key)) === text, "the text changed");
});
test("the largest size is counted in bytes, not letters", async () => {
  await assert.rejects(unseal(lock(gzipSync("é".repeat(MAX_FILE / 2 + 1))), key), why("unreadable"));
});
test("rightly sealed data that isn't packed is unreadable", async () => {
  await assert.rejects(unseal(lock(Buffer.from(TEXT)), key), why("unreadable"));
});
test("packed data cut off before it was sealed is unreadable", async () => {
  await assert.rejects(unseal(lock(gzipSync(TEXT).subarray(0, -6)), key), why("unreadable"));
});

// Sending

test("sending waits in the room, says so, then sends, once each", async (t) => {
  const order: string[] = [];
  net(t, (c) => (order.push(c.what), status(c.what === "wait" ? 200 : 204)));
  await send(CODE, TEXT, calm(), () => void order.push("on its way"));
  assert.deepEqual(order, ["wait", "on its way", "send"]);
});
test("the server gets the room's name and sealed data, never the code", async (t) => {
  const n = net(t, (c) => status(c.what === "wait" ? 200 : 204));
  await send(CODE, TEXT, calm(), () => {});
  assert.deepEqual(n.calls.map((c) => [c.url, c.init.method, c.init.cache]), [
    [`/api/move/${ROOM}/wait`, "POST", "no-store"],
    [`/api/move/${ROOM}/send`, "POST", "no-store"],
  ]);
  assert.equal(n.calls[0]!.init.body, null);
  const body = n.calls[1]!.init.body as Bytes;
  assert.ok(!Buffer.from(body).includes(CODE), "the code was sent");
  assert.equal(open(body), TEXT);
});
test("when nobody came yet, it asks again at once", async (t) => {
  const n = net(t, (c, i) => status(c.what === "wait" && i === 3 ? 200 : 204));
  await send(CODE, TEXT, calm(), () => {});
  assert.deepEqual([n.asked(), n.pauses], [["wait", "wait", "wait", "send"], []]);
});
for (const [name, trouble] of [["a dropped connection", offline], ["a 503 that doesn't say when to retry", () => status(503)]] as const)
  test(`${name} while waiting is tried again after 1.5 seconds`, async (t) => {
    const n = net(t, (c, i) => (i === 1 ? trouble() : status(c.what === "wait" ? 200 : 204)));
    await send(CODE, TEXT, calm(), () => {});
    assert.deepEqual([n.asked(), n.pauses], [["wait", "wait", "send"], [1500]]);
  });
test("a request to wait that hangs is given up after 30 seconds and tried again", async (t) => {
  const n = net(t, (c, i) => {
    if (i > 1) return status(c.what === "wait" ? 200 : 204);
    queueMicrotask(c.timeOut);
    return "hang";
  });
  await send(CODE, TEXT, calm(), () => {});
  assert.equal(n.calls[0]!.allowed, 30_000); // the server holds it for 20
  assert.deepEqual(n.asked(), ["wait", "wait", "send"]);
});
for (const [name, answer, w] of [
  ["410", () => status(410), "expired"],
  ["429, even without a time to retry", () => status(429), "busy"],
  ["503 with a time to retry", () => status(503, { "Retry-After": "60" }), "busy"],
  ["403, as for a blocked network,", () => status(403), "blocked"],
] as const)
  test(`${name} while waiting ends it as ${w}`, async (t) => {
    const n = net(t, answer);
    await assert.rejects(send(CODE, TEXT, calm(), never), why(w));
    assert.deepEqual(n.asked(), ["wait"]);
  });
for (const [name, late, asks] of [["one millisecond before 10 minutes it still asks", 599_999, 2], ["at 10 minutes the code has expired", 600_000, 1]] as const)
  test(name, async (t) => {
    const n = net(t, (_, i) => {
      n.clock.now = 1_000_000 + (i === 1 ? late : 600_000);
      return status(204);
    });
    await assert.rejects(send(CODE, TEXT, calm(), never), why("expired"));
    assert.equal(n.calls.length, asks);
  });
test("without a connection it keeps trying for the whole 10 minutes, then says expired", async (t) => {
  const n = net(t, offline);
  await assert.rejects(send(CODE, TEXT, calm(), never), why("expired"));
  assert.equal(n.calls.length, 400); // 600 s / 1.5 s
});
test("a device that comes in the last moment still gets the data", async (t) => {
  const n = net(t, (c) => {
    n.clock.now += 600_001;
    return status(c.what === "wait" ? 200 : 204);
  });
  await send(CODE, TEXT, calm(), () => {});
  assert.deepEqual(n.asked(), ["wait", "send"]);
});
for (const [name, answer] of [["the other device left (409)", () => status(409)], ["the connection drops", offline], ["something else answers 200", () => status(200)]] as const)
  test(`if ${name} during sending, it is lost and not sent twice`, async (t) => {
    const n = net(t, (c) => (c.what === "wait" ? status(200) : answer()));
    await assert.rejects(send(CODE, TEXT, calm(), () => {}), why("lost"));
    assert.deepEqual(n.asked(), ["wait", "send"]);
  });
test("sending has the server's 2 minutes, then is lost", async (t) => {
  const n = net(t, (c) => {
    if (c.what === "wait") return status(200);
    queueMicrotask(c.timeOut);
    return "hang";
  });
  await assert.rejects(send(CODE, TEXT, calm(), () => {}), why("lost"));
  assert.equal(n.calls[1]!.allowed, 120_000);
});

// Cancelling must look like cancelling, not like trouble

test("sending cancelled beforehand asks the server nothing", async (t) => {
  const n = net(t, () => status(200));
  const reason = new Error("cancelled");
  await assert.rejects(send(CODE, TEXT, AbortSignal.abort(reason), never), same(reason));
  assert.equal(n.calls.length, 0);
});
test("cancelling while waiting stops there, without a pause or another try", async (t) => {
  const stop = new AbortController(), reason = new Error("cancelled");
  const n = net(t, () => (queueMicrotask(() => stop.abort(reason)), "hang"));
  await assert.rejects(send(CODE, TEXT, stop.signal, never), same(reason));
  assert.deepEqual([n.asked(), n.pauses], [["wait"], []]);
});
test("cancelling during sending isn't reported as a lost connection", async (t) => {
  const stop = new AbortController(), reason = new Error("cancelled");
  net(t, (c) => (c.what === "wait" ? status(200) : (queueMicrotask(() => stop.abort(reason)), "hang")));
  await assert.rejects(send(CODE, TEXT, stop.signal, () => {}), same(reason));
});

// Receiving

test("receiving asks the room once and returns the text", async (t) => {
  const n = net(t, () => new Response(lock(gzipSync(TEXT))));
  assert.equal(await receive(CODE, calm()), TEXT);
  assert.deepEqual(n.calls.map((c) => [c.url, c.init.method, c.init.cache, c.init.body]), [[`/api/move/${ROOM}/receive`, "POST", "no-store", null]]);
});
for (const [name, answer, w] of [
  ["404", () => status(404), "nothing"],
  ["503 with a time to retry", () => status(503, { "Retry-After": "60" }), "busy"],
  ["503 without one", () => status(503), "lost"],
  ["403", () => status(403), "blocked"],
  ["no connection", offline, "lost"],
] as const)
  test(`${name} while receiving means ${w}, and isn't tried again`, async (t) => {
    const n = net(t, answer);
    await assert.rejects(receive(CODE, calm()), why(w));
    assert.equal(n.calls.length, 1);
  });
/** Sends a few bytes, then breaks. */
const broken = (e: () => unknown) =>
  new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(20)), pull: (c) => c.error(e()) }, { highWaterMark: 0 }));
test("a connection that breaks halfway through the data is lost, not unreadable", async (t) => {
  net(t, () => broken(offline));
  await assert.rejects(receive(CODE, calm()), why("lost"));
});
test("receiving outlasts the server's 20 seconds and 2 minutes, then is lost", async (t) => {
  const n = net(t, (c) => (queueMicrotask(c.timeOut), "hang"));
  await assert.rejects(receive(CODE, calm()), why("lost"));
  assert.ok(n.calls[0]!.allowed > 140_000, `only ${n.calls[0]!.allowed} ms`);
});
test("cancelling halfway through the data isn't reported as trouble", async (t) => {
  const stop = new AbortController(), reason = new Error("cancelled");
  net(t, () => broken(() => (stop.abort(reason), offline())));
  await assert.rejects(receive(CODE, stop.signal), same(reason));
});
