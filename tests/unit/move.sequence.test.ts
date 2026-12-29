import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { LIFE, MoveError, receive, seal, secrets, send, unseal } from "../../web/move.ts";

/* Order, time and failure when moving data between devices. Time is a fake clock
 * and the server is a stub that, like a real one, notices when a request is dropped. */

const CODE = "ABCDEFGHJKMNPQRS";
const OTHER = "0123456789ABCDEF";
const TEXT = '{"app":"speedtest","name":"Küche"}';
const STOPPED = new Error("the visitor pressed Cancel");

const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, timeout: AbortSignal.timeout };
const subtle = crypto.subtle;
const slow = { importKey: subtle.importKey.bind(subtle), deriveBits: subtle.deriveBits.bind(subtle), encrypt: subtle.encrypt.bind(subtle), decrypt: subtle.decrypt.bind(subtle) };
const stubSubtle = (name: keyof typeof slow, f: unknown) => Object.defineProperty(subtle, name, { value: f, configurable: true, writable: true });

/* The clock. */
let now = 0;
let timers: { id: number; at: number; run: () => void }[] = [];
let ids = 0;
const later = (run: () => void, ms = 0) => (timers.push({ id: ++ids, at: now + ms, run }), ids);
const turn = () => new Promise<void>((next) => setImmediate(next));
const drain = async () => { for (let i = 0; i < 4; i++) await turn(); };
/** Lets time pass, running what falls due on the way. */
async function pass(ms: number) {
  const end = now + ms;
  await drain();
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) break;
    timers = timers.filter((t) => t !== due);
    now = Math.max(now, due.at);
    due.run();
    await drain();
  }
  now = end;
}
/** Encryption runs on other threads, so wait for what it leads to rather than for a time. */
async function until(what: string, ok: () => boolean) {
  for (const start = performance.now(); !ok(); await turn()) if (performance.now() - start > 5000) assert.fail(`never happened: ${what}`);
}

/* The server. */
interface Req { room: string; what: string; at: number; body: Uint8Array<ArrayBuffer> | null; signal: AbortSignal; reply: (status: number, body?: BodyInit | null, headers?: HeadersInit) => void; fail: () => void }
let reqs: Req[] = [];
let answer: ((q: Req) => void) | null = null;
const asked = () => reqs.map((q) => q.what).join(" ");
async function request(n: number): Promise<Req> {
  await until(`request ${n} (so far: ${asked() || "none"})`, () => reqs.length >= n);
  return reqs[n - 1]!;
}

/* What became of a call. */
interface Outcome<T> { state: "running" | "done" | "failed"; value?: T; error?: unknown }
function watch<T>(p: Promise<T>): Outcome<T> {
  const o: Outcome<T> = { state: "running" };
  p.then((value) => Object.assign(o, { state: "done", value }), (error: unknown) => Object.assign(o, { state: "failed", error }));
  return o;
}
async function failure(o: Outcome<unknown>) {
  await until("the call ends", () => o.state !== "running");
  assert.equal(o.state, "failed", "the call should have failed");
  return o.error;
}
async function failsWith(o: Outcome<unknown>, why: MoveError["why"]) {
  const e = await failure(o);
  assert.ok(e instanceof MoveError, `should be a MoveError, was ${String(e)}`);
  assert.equal(e.why, why);
}
async function finishes<T>(o: Outcome<T>): Promise<T> {
  await until("the call ends", () => o.state !== "running");
  assert.equal(o.state, "done", `should have worked, but: ${String(o.error)}`);
  return o.value as T;
}

function sending(code = CODE, text = TEXT, during?: () => void) {
  const stop = new AbortController();
  /** What had been asked for each time `onway` was called. */
  const onway: string[] = [];
  const o = watch(send(code, text, stop.signal, () => { onway.push(asked()); during?.(); }));
  return { stop, onway, o };
}
function receiving(code = CODE) {
  const stop = new AbortController();
  return { stop, o: watch(receive(code, stop.signal)) };
}

const derived = new Map<string, Promise<ArrayBuffer>>();
beforeEach(() => {
  now = Date.UTC(2026, 0, 15, 12);
  timers = [];
  reqs = [];
  answer = null;
  Date.now = () => now;
  globalThis.setTimeout = later as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers = timers.filter((t) => t.id !== id); }) as unknown as typeof clearTimeout;
  AbortSignal.timeout = (ms) => {
    const c = new AbortController();
    later(() => c.abort(new DOMException("timed out", "TimeoutError")), ms);
    return c.signal;
  };
  globalThis.fetch = ((url: string, { body = null, signal }: { body?: Uint8Array<ArrayBuffer> | null; signal: AbortSignal }) =>
    new Promise<Response>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
      const [, room, what] = /^\/api\/move\/([0-9a-f]{32})\/(\w+)$/.exec(url) ?? assert.fail(`strange address: ${url}`);
      const q: Req = {
        room: room!, what: what!, at: now, body, signal,
        reply: (status, content = null, headers = {}) => resolve(new Response(content, { status, headers })),
        fail: () => reject(new TypeError("Failed to fetch")),
      };
      reqs.push(q);
      answer?.(q);
    })) as unknown as typeof fetch;
  // The real, slow derivation, but only once per code.
  const codes = new WeakMap<CryptoKey, string>();
  stubSubtle("importKey", async (...a: Parameters<typeof slow.importKey>) => {
    const key = await (slow.importKey as (...b: unknown[]) => Promise<CryptoKey>)(...a);
    if ((a[2] as unknown) === "PBKDF2") codes.set(key, new TextDecoder().decode(a[1] as unknown as Uint8Array));
    return key;
  });
  stubSubtle("deriveBits", (how: Pbkdf2Params, key: CryptoKey, bits: number) => {
    const id = `${codes.get(key)} ${how.hash} ${how.iterations} ${bits}`;
    if (!derived.has(id)) derived.set(id, slow.deriveBits(how, key, bits));
    return derived.get(id)!;
  });
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  globalThis.setTimeout = real.setTimeout;
  globalThis.clearTimeout = real.clearTimeout;
  Date.now = real.now;
  AbortSignal.timeout = real.timeout;
  for (const name of Object.keys(slow)) Reflect.deleteProperty(subtle, name);
});

const RETRY = { "Retry-After": "60" };
/** A body that arrives in part, and then only what the test decides. */
function partial(q: Req, first: Uint8Array) {
  let end!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { end = c; c.enqueue(first); } });
  q.signal.addEventListener("abort", () => end.error(q.signal.reason));
  q.reply(200, body);
  return end;
}

/* Sending: the order of things. */

test("send: the data is encrypted before the code can be used, as the other device waits only 20 seconds", async () => {
  const log: string[] = [];
  stubSubtle("encrypt", async (...a: Parameters<typeof slow.encrypt>) => {
    const out = await slow.encrypt(...a);
    log.push(`encrypted, after ${reqs.length} requests`);
    return out;
  });
  sending();
  await request(1);
  assert.deepEqual(log, ["encrypted, after 0 requests"]);
});

test("send: 204 means ask again at once, since a gap could lose the room", async () => {
  const { onway, o } = sending();
  for (let n = 1; n <= 4; n++) (await request(n)).reply(204);
  const start = now;
  (await request(5)).reply(200);
  (await request(6)).reply(204);
  await finishes(o);
  assert.equal(asked(), "wait wait wait wait wait send");
  assert.equal(now, start, "no time may pass");
  assert.equal(onway.length, 1);
});

test("send: onway is called once, after the other device came and before the upload", async () => {
  const { onway, o } = sending();
  (await request(1)).reply(204);
  (await request(2)).reply(200);
  const up = await request(3);
  assert.deepEqual(onway, ["wait wait"]);
  assert.equal(o.state, "running", "not sent until the server says so");
  up.reply(204);
  await finishes(o);
  assert.deepEqual(onway, ["wait wait"]);
});

/* Sending: trouble while waiting. */

test("send: a dropped connection is tried again after 1.5 seconds, not sooner", async () => {
  const { o } = sending();
  (await request(1)).fail();
  await pass(1499);
  assert.equal(reqs.length, 1, "too soon");
  await pass(1);
  assert.equal(reqs.length, 2);
  assert.equal(o.state, "running");
});

for (const [status, name] of [[502, "a proxy without its server"], [503, "a restart, with no Retry-After"]] as const)
  test(`send: ${status} (${name}) is waited out, and the move still works`, async () => {
    const { o, onway } = sending();
    (await request(1)).reply(status);
    await pass(1499);
    assert.equal(reqs.length, 1, "must not hammer the server");
    await pass(1);
    (await request(2)).reply(200);
    (await request(3)).reply(204);
    await finishes(o);
    assert.equal(asked(), "wait wait send");
    assert.equal(onway.length, 1);
  });

for (const [status, headers] of [[429, {}], [503, RETRY]] as const)
  test(`send: ${status} in the middle of waiting ends it as busy, without another try`, async () => {
    const { o, onway } = sending();
    (await request(1)).reply(204);
    (await request(2)).reply(status, "too many at once", headers);
    await failsWith(o, "busy");
    await pass(10_000);
    assert.equal(asked(), "wait wait");
    assert.deepEqual(onway, []);
  });

test("send: a request that hangs is dropped, then asked again", async () => {
  const { o } = sending();
  const q = await request(1);
  await pass(30_000);
  assert.equal(q.signal.aborted, true, "the dead request must be closed");
  assert.equal(o.state, "running", "a time-out isn't a cancel");
  await pass(1500);
  assert.equal(reqs.length, 2);
  assert.equal(reqs[1]!.signal.aborted, false, "the new one needs its own time limit");
});

test("send: the server may hold a request for 20 seconds, and somewhat more on a slow line", async () => {
  const { o } = sending();
  const q = await request(1);
  await pass(25_000);
  assert.equal(q.signal.aborted, false);
  q.reply(200);
  (await request(2)).reply(204);
  await finishes(o);
  assert.equal(asked(), "wait send");
});

/* Sending: ten minutes. */

test("send: if nobody comes, it gives up after exactly 10 minutes", async () => {
  answer = (q) => later(() => q.reply(204), 20_000);
  const start = now;
  const { o, onway } = sending();
  await request(1);
  await pass(10 * 60_000 - 1);
  assert.equal(o.state, "running", "gave up early");
  await pass(1);
  await failsWith(o, "expired");
  assert.equal(reqs.length, 30);
  assert.equal(reqs.at(-1)!.at - start, 580_000);
  assert.deepEqual(onway, []);
});

test("send: offline all along, it stops after 10 minutes too", async () => {
  answer = (q) => q.fail();
  const { o } = sending();
  await request(1);
  await pass(LIFE);
  await failsWith(o, "expired");
  assert.equal(reqs.length, 400); // every 1.5 seconds
  await pass(60_000);
  assert.equal(reqs.length, 400, "still asking afterwards");
});

test("send: a millisecond before the end it still asks; at the end it doesn't", async () => {
  const { o } = sending();
  const first = await request(1);
  now += LIFE - 1;
  first.reply(204);
  const second = await request(2);
  now += 1;
  second.reply(204);
  await failsWith(o, "expired");
  assert.equal(reqs.length, 2);
});

test("send: waking after an hour's sleep, it says the code is old instead of opening the room again", async () => {
  const { o } = sending();
  const q = await request(1);
  now += 60 * 60_000;
  q.fail();
  await drain();
  await pass(1500);
  await failsWith(o, "expired");
  assert.equal(asked(), "wait");
});

test("send: the 10 minutes start with the code, not once the slow key is ready", async () => {
  let ready!: () => void;
  const held = new Promise<void>((next) => { ready = next; });
  const derive = subtle.deriveBits;
  let started = false;
  stubSubtle("deriveBits", async (...a: Parameters<typeof derive>) => { started = true; await held; return derive(...a); });
  const { o } = sending();
  await until("the key is being made", () => started);
  now += LIFE;
  ready();
  await failsWith(o, "expired");
  assert.equal(asked(), "");
});

test("send: if the other device came just as time ran out, the data still goes", async () => {
  const { o, onway } = sending();
  const q = await request(1);
  now += LIFE + 5000;
  q.reply(200);
  (await request(2)).reply(204);
  await finishes(o);
  assert.equal(asked(), "wait send");
  assert.equal(onway.length, 1);
});

test("send: with the clock set back an hour, the server's 410 still ends it", async () => {
  const { o } = sending();
  const q = await request(1);
  now -= 60 * 60_000;
  q.reply(204);
  (await request(2)).reply(410);
  await failsWith(o, "expired");
  assert.equal(asked(), "wait wait");
});

/* Sending: the upload. */

for (const [name, end] of [
  ["the connection breaks", (q: Req) => q.fail()],
  ["the other device left (409)", (q: Req) => q.reply(409)],
  ["something else answers 200, such as a hotel's login page", (q: Req) => q.reply(200, "<html>")],
] as const)
  test(`send: lost, and not uploaded twice, if ${name}`, async () => {
    const { o, onway } = sending();
    (await request(1)).reply(200);
    end(await request(2));
    await failsWith(o, "lost");
    await pass(10_000);
    assert.equal(asked(), "wait send");
    assert.equal(onway.length, 1);
  });

test("send: an upload may take the server's full 2 minutes, but no longer", async () => {
  const { o } = sending();
  (await request(1)).reply(200);
  const up = await request(2);
  await pass(119_999);
  assert.equal(o.state, "running");
  assert.equal(up.signal.aborted, false);
  await pass(1);
  await failsWith(o, "lost");
  assert.equal(up.signal.aborted, true);
});

/* Sending: Cancel. */

test("send: cancelled before it starts, it asks for nothing", async () => {
  const stop = new AbortController();
  stop.abort(STOPPED);
  const o = watch(send(CODE, TEXT, stop.signal, () => assert.fail("onway was called")));
  assert.equal(await failure(o), STOPPED);
  assert.equal(asked(), "");
});

test("send: cancelled while waiting, it closes the request and stays quiet", async () => {
  const { o, stop, onway } = sending();
  const q = await request(1);
  stop.abort(STOPPED);
  assert.equal(await failure(o), STOPPED);
  assert.equal(q.signal.aborted, true);
  await pass(10_000);
  assert.equal(asked(), "wait");
  assert.deepEqual(onway, []);
});

test("send: cancelled between two tries, it doesn't open the room again", async () => {
  const { o, stop } = sending();
  (await request(1)).fail();
  await pass(700);
  stop.abort(STOPPED);
  await pass(5000);
  assert.equal(await failure(o), STOPPED);
  assert.equal(asked(), "wait");
});

for (const status of [200, 410])
  test(`send: Cancel wins over a ${status} that arrives at the same moment`, async () => {
    const { o, stop, onway } = sending();
    (await request(1)).reply(status);
    stop.abort(STOPPED);
    assert.equal(await failure(o), STOPPED);
    assert.equal(asked(), "wait", "nothing may be uploaded after Cancel");
    assert.deepEqual(onway, []);
  });

test("send: cancelled from inside onway, the data never leaves", async () => {
  const { o, stop, onway } = sending(CODE, TEXT, () => stop.abort(STOPPED));
  (await request(1)).reply(200);
  assert.equal(await failure(o), STOPPED);
  assert.equal(asked(), "wait");
  assert.equal(onway.length, 1);
});

test("send: cancelled during the upload, it reports the cancel, not a lost connection", async () => {
  const { o, stop } = sending();
  (await request(1)).reply(200);
  const up = await request(2);
  stop.abort(STOPPED);
  assert.equal(await failure(o), STOPPED);
  assert.equal(up.signal.aborted, true);
});

test("two sends at once: cancelling one leaves the other alone", async () => {
  const a = sending(CODE, "first");
  await request(1);
  const b = sending(OTHER, "second");
  await request(2);
  const [one, two] = reqs as [Req, Req];
  assert.notEqual(one.room, two.room);
  a.stop.abort(STOPPED);
  assert.equal(await failure(a.o), STOPPED);
  assert.equal(two.signal.aborted, false);
  two.reply(200);
  const up = await request(3);
  assert.equal(up.room, two.room);
  assert.equal(await unseal(up.body!, (await secrets(OTHER)).key), "second");
  up.reply(204);
  await finishes(b.o);
});

/* Receiving. */

for (const [status, headers, why] of [[404, {}, "nothing"], [429, {}, "busy"], [503, RETRY, "busy"], [503, {}, "lost"]] as const)
  test(`receive: ${status}${"Retry-After" in headers ? " with Retry-After" : ""} is "${why}", and isn't tried again`, async () => {
    const { o } = receiving();
    (await request(1)).reply(status, "no", headers);
    await failsWith(o, why);
    await pass(10_000);
    assert.equal(asked(), "receive");
  });

test("receive: a dropped connection is lost, and isn't tried again, as the code is used up", async () => {
  const { o } = receiving();
  (await request(1)).fail();
  await failsWith(o, "lost");
  await pass(10_000);
  assert.equal(asked(), "receive");
});

test("receive: waits as long as the server may take (20 seconds and 2 minutes), then gives up", async () => {
  const patient = receiving();
  const q = await request(1);
  await pass(140_000);
  assert.equal(patient.o.state, "running", "gave up before the server did");
  q.reply(200, await seal(TEXT, (await secrets(CODE)).key));
  assert.equal(await finishes(patient.o), TEXT);

  const stuck = receiving();
  await request(2);
  await pass(150_000);
  await failsWith(stuck.o, "lost");
});

test("receive: a connection that breaks halfway through the data is lost, not damaged", async () => {
  const data = await seal(TEXT, (await secrets(CODE)).key);
  const { o } = receiving();
  const rest = partial(await request(1), data.slice(0, 20));
  await drain();
  assert.equal(o.state, "running");
  rest.error(new TypeError("network error"));
  await failsWith(o, "lost");
});

test("receive: data that stops coming doesn't hang the page forever", async () => {
  const data = await seal(TEXT, (await secrets(CODE)).key);
  const { o } = receiving();
  partial(await request(1), data.slice(0, 20));
  await pass(149_999);
  assert.equal(o.state, "running");
  await pass(1);
  await failsWith(o, "lost");
});

test("receive: data that ends early without an error is unreadable, never half a backup", async () => {
  const data = await seal(TEXT, (await secrets(CODE)).key);
  const { o } = receiving();
  partial(await request(1), data.slice(0, -5)).close();
  await failsWith(o, "unreadable");
});

test("receive: cancelled before it starts, it doesn't use up the code", async () => {
  const stop = new AbortController();
  stop.abort(STOPPED);
  assert.equal(await failure(watch(receive(CODE, stop.signal))), STOPPED);
  assert.equal(asked(), "");
});

test("receive: cancelled while waiting, it closes the request and reports the cancel", async () => {
  const { o, stop } = receiving();
  const q = await request(1);
  stop.abort(STOPPED);
  assert.equal(await failure(o), STOPPED);
  assert.equal(q.signal.aborted, true);
});

test("receive: cancelled halfway through the data, it reports the cancel, not a lost connection", async () => {
  const data = await seal(TEXT, (await secrets(CODE)).key);
  const { o, stop } = receiving();
  partial(await request(1), data.slice(0, 20));
  await drain();
  stop.abort(STOPPED);
  assert.equal(await failure(o), STOPPED);
});

test("receive: Cancel wins over a 404 that arrives at the same moment", async () => {
  const { o, stop } = receiving();
  (await request(1)).reply(404);
  stop.abort(STOPPED);
  assert.equal(await failure(o), STOPPED);
});

test("receive: cancelled while decrypting, it hands over nothing", async () => {
  const data = await seal(TEXT, (await secrets(CODE)).key);
  const { o, stop } = receiving();
  stubSubtle("decrypt", (...a: Parameters<typeof slow.decrypt>) => { stop.abort(STOPPED); return slow.decrypt(...a); });
  (await request(1)).reply(200, data);
  assert.equal(await failure(o), STOPPED);
});

test("two receives at once, answered in the opposite order, each get their own data", async () => {
  const a = receiving(CODE);
  await request(1);
  const b = receiving(OTHER);
  await request(2);
  reqs[1]!.reply(200, await seal("for the second", (await secrets(OTHER)).key));
  assert.equal(await finishes(b.o), "for the second");
  assert.equal(a.o.state, "running");
  reqs[0]!.reply(200, await seal("for the first", (await secrets(CODE)).key));
  assert.equal(await finishes(a.o), "for the first");
});

/* Both ends together. */

test("a whole move works although the sender's connection dropped as the other device came", async () => {
  const s = sending();
  const first = await request(1);
  const r = receiving();
  const get = await request(2);
  assert.equal(get.room, first.room);
  first.fail(); // its 200 never arrived
  await pass(1500);
  (await request(3)).reply(200);
  const up = await request(4);
  get.reply(200, up.body);
  up.reply(204);
  await finishes(s.o);
  assert.equal(await finishes(r.o), TEXT);
  assert.equal(asked(), "wait receive wait send");
});
