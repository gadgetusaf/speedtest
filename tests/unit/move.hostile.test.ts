import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";
import { afterEach, test } from "node:test";
import { deflateSync, gunzipSync, gzipSync } from "node:zlib";
import { MAX_FILE } from "../../web/backup.ts";
import { fromLink, LIFE, MoveError, newCode, readCode, receive, seal, secrets, send, showCode, toLink, unseal } from "../../web/move.ts";

type Bytes = Uint8Array<ArrayBuffer>;
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE = "ABCDEFGHJKMNPQRS";
const bytes = (b: Uint8Array): Bytes => new Uint8Array(b);

/** What the other end must work out from a code, done with node's own crypto rather than the page's. */
function derive(code: string) {
  const b = pbkdf2Sync(code, "speedtest move 1", 100_000, 48, "sha512");
  return { room: b.subarray(0, 16).toString("hex"), key: b.subarray(16) };
}
const OURS = derive(CODE);
const OTHER = derive("ABCDEFGHJKMNPQRT");
const keyOf = (raw: Uint8Array) => crypto.subtle.importKey("raw", bytes(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
const KEY = await keyOf(OURS.key);

/** Encrypts anything, also what `seal` never would. */
function wrap(inside: Uint8Array, key: Uint8Array = OURS.key): Bytes {
  const iv = Buffer.alloc(12, 7);
  const c = createCipheriv("aes-256-gcm", key, iv);
  return bytes(Buffer.concat([iv, c.update(inside), c.final(), c.getAuthTag()]));
}
function unwrap(data: Uint8Array, key: Uint8Array = OURS.key): string {
  const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  d.setAuthTag(data.subarray(-16));
  return gunzipSync(Buffer.concat([d.update(data.subarray(12, -16)), d.final()])).toString("utf8");
}

/** The same "random" numbers every time (mulberry32). */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: ArrayLike<T>) => xs[below(xs.length)]!;
  return { below, pick, code: () => Array.from({ length: 16 }, () => pick(LETTERS)).join("") };
}

const undo: (() => void)[] = [];
afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });
function stub(on: object, name: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(on, name);
  Object.defineProperty(on, name, { value, configurable: true, writable: true });
  undo.push(() => (old ? Object.defineProperty(on, name, old) : Reflect.deleteProperty(on, name)));
}

interface Call { url: string; init: RequestInit; ms: number; at: number; timeOut: () => void }
type Answer = (c: Call) => Response | Promise<Response>;
/** A server that gives these answers in turn, and a clock that only moves when told to.
 * A page that asks more often than expected is stopped with an error saying so. */
function world(...answers: Answer[]) {
  const w = { calls: [] as Call[], pauses: [] as number[], now: 1_800_000_000_000, stop: new AbortController(), onpause: () => {}, what: () => w.calls.map((c) => c.url.split("/").at(-1)) };
  const limits = new Map<AbortSignal, { ms: number; timeOut: () => void }>();
  let last: AbortSignal | undefined;
  const bits = bytes(Buffer.from(OURS.room, "hex"));
  stub(crypto.subtle, "deriveBits", async () => bytes(Buffer.concat([bits, OURS.key])).buffer); // slow; tested on its own below
  stub(Date, "now", () => w.now);
  stub(AbortSignal, "timeout", (ms: number) => {
    const c = new AbortController();
    limits.set((last = c.signal), { ms, timeOut: () => c.abort(new DOMException("took too long", "TimeoutError")) });
    return c.signal;
  });
  stub(globalThis, "setTimeout", (f: () => void, ms: number) => {
    w.pauses.push(ms);
    w.now += ms;
    w.onpause();
    setImmediate(f);
  });
  stub(globalThis, "fetch", async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const call = { url, init, at: w.now, ...limits.get(last!)! };
    w.calls.push(call);
    const answer = answers[w.calls.length - 1] ?? (answers.length === 1 && w.calls.length < 1000 ? answers[0] : undefined);
    if (!answer) {
      w.stop.abort(new Error(`an unexpected request, number ${w.calls.length}: ${url}`));
      throw w.stop.signal.reason;
    }
    return answer(call);
  });
  return w;
}
const say = (status: number, body: BodyInit | null = null, headers: HeadersInit = {}): Answer => () => new Response(body, { status, headers });
const offline: Answer = () => { throw new TypeError("Failed to fetch"); };
const never = () => assert.fail("onway was called");
/** Never answers, but like a browser gives up when the request's signal says so. */
const hang = (then: (c: Call) => void): Answer => (c) => new Promise((_, no) => {
  c.init.signal!.addEventListener("abort", () => no(c.init.signal!.reason));
  setImmediate(() => then(c));
});
const fails = (why: string) => (e: unknown) => {
  assert.ok(e instanceof MoveError, `expected MoveError ${why}, got ${e}`);
  assert.equal(e.why, why);
  return true;
};
const same = (reason: unknown) => (e: unknown) => {
  assert.equal(e, reason);
  return true;
};

// Codes

test("a code reads the same through any mix of case, dashes, spaces and lookalikes", () => {
  const r = seeded(1);
  const alike: Record<string, string> = { "0": "0oO", "1": "1iIlL" };
  for (let i = 0; i < 2000; i++) {
    const code = r.code();
    const typed = [...code].map((c) => r.pick(["", "", "-", "–", "—", " ", "\u00a0", "\t", "\r\n", "\u2009", "\ufeff"]) + r.pick(alike[c] ?? c + c.toLowerCase())).join("") + r.pick(["", " ", "\n"]);
    assert.equal(readCode(typed), code, JSON.stringify(typed));
  }
});

test("whatever is typed gives null or 16 proper letters that read back unchanged", () => {
  const r = seeded(2);
  const odd = [...LETTERS, ..."oilu -–/.%#?&=\0\"'<>ßıſéＡ０٣", "🏠", "\ud800", "\u0301", "\u202e"];
  let read = 0;
  for (let i = 0; i < 5000; i++) {
    const typed = Array.from({ length: 12 + r.below(9) }, () => (r.below(12) ? r.pick(LETTERS) : r.pick(odd))).join("");
    const code = readCode(typed);
    if (code === null) continue;
    read++;
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{16}$/, JSON.stringify(typed));
    assert.equal(readCode(showCode(code)), code, JSON.stringify(typed));
  }
  assert.ok(read > 100, `only ${read} were codes`);
});

test("one wrong letter never passes for the code meant", () => {
  const r = seeded(3);
  for (let i = 0; i < 1000; i++) {
    const code = r.code();
    const at = r.below(16);
    const wrong = r.pick(LETTERS.replace(code[at]!, ""));
    const typed = code.slice(0, at) + wrong + code.slice(at + 1);
    assert.equal(readCode(typed), typed, `${code} with ${wrong} at ${at}`);
  }
});

for (const [name, typed] of [
  ["markup", "<IMG SRC=X:Y Z=1>"],
  ["eight emoji, which are 16 units long", "🏠".repeat(8)],
  ["digits of another script", "٠١٢٣٤٥٦٧٨٩٠١٢٣٤٥"],
  ["a NUL in the middle", "ABCDEFGH\0KMNPQRS"],
  ["an accent on top of a letter", "ABCDEFGHJKMNPQR\u0301"],
] as const) test(`a typed code is refused if it is ${name}`, () => assert.equal(readCode(typed), null));

test("something enormous pasted as a code is refused, unless it is only spaces around one", () => {
  assert.equal(readCode("A".repeat(2_000_000)), null);
  assert.equal(readCode(" -".repeat(500_000) + CODE + "\n".repeat(500_000)), CODE);
});

test("every random byte makes a letter, and all letters are equally likely", () => {
  let from = 0;
  stub(crypto, "getRandomValues", (to: Uint8Array) => {
    for (let i = 0; i < to.length; i++) to[i] = from++;
    return to;
  });
  const seen = new Map<string, number>();
  while (from < 256) {
    const code = newCode();
    assert.equal(code.length, 16);
    for (const c of code) seen.set(c, (seen.get(c) ?? 0) + 1);
  }
  assert.deepEqual([...seen].sort(), [...LETTERS].map((c) => [c, 8]));
});

// Links

test("other addresses are not taken for a code, so nothing about a code is shown", () => {
  for (const hash of ["#", "#move", "#movement=" + CODE, "move=" + CODE, "#r=1#move=" + CODE, "#x&move=" + CODE, "?move=" + CODE, "#\0move=" + CODE, " #move=" + CODE])
    assert.equal(fromLink(hash), undefined, JSON.stringify(hash));
});

test("a link whose code was damaged on the way is reported as broken, not ignored", () => {
  for (const rest of ["", "=" + CODE, CODE.slice(1), CODE + "&utm_source=mail", CODE + "#move=" + CODE, CODE + ".", CODE + "%20", "%E0%A4%A", "<script>alert(1)", "null", "undefined", "__proto__"])
    assert.equal(fromLink("#move=" + rest), null, JSON.stringify(rest));
});

test("a link keeps the code out of everything a browser sends", () => {
  for (const page of ["https://example.com/", "https://example.com/speed/index.html", "http://[::1]:8080/", "https://xn--kche-0ra.example/%C3%BC/"]) {
    const url = new URL(toLink(page, CODE));
    assert.equal(url.hash, "#move=" + CODE, page);
    url.hash = "";
    assert.equal(url.href, page);
  }
});

// Encryption

test("any code gives the room and key that other versions of the page work out", async () => {
  const r = seeded(4);
  await Promise.all(["0000000000000000", "ZZZZZZZZZZZZZZZZ", r.code(), r.code()].map(async (code) => {
    const { room, key } = await secrets(code);
    const want = derive(code);
    assert.equal(room, want.room, code);
    assert.equal(unwrap(await seal(code, key), want.key), code, code);
  }));
});

test("a room's name keeps its zeros, however many there are", async () => {
  stub(crypto.subtle, "deriveBits", async () => new Uint8Array(48).fill(10, 8, 16).buffer);
  assert.equal((await secrets(CODE)).room, "0".repeat(16) + "0a".repeat(8));
});

test("any text comes out as it went in", async () => {
  const r = seeded(5);
  const odd = ["\0", "\u0001", "\n", "\r\n", "\\", "\"", "é", "e\u0301", "🏠", "👩‍👩‍👧", "\u202e", "\u2028", "\uffff", "\u{10ffff}", "ß", "a", "</script>"];
  for (let i = 0; i < 150; i++) {
    const text = Array.from({ length: i && r.below(400) }, () => r.pick(odd)).join("");
    assert.equal(await unseal(await seal(text, KEY), KEY), text, JSON.stringify(text));
  }
});

test("an invisible mark inside a name survives the move", async () => {
  const text = '{"name":"\ufeffhome\u200b"}';
  assert.equal(await unseal(await seal(text, KEY), KEY), text);
});

test("every message gets 12 fresh random bytes of its own", async () => {
  const ivs = await Promise.all(Array.from({ length: 64 }, async () => (await seal("same", KEY)).slice(0, 12)));
  for (let i = 0; i < 12; i++) assert.ok(new Set(ivs.map((iv) => iv[i])).size > 16, `byte ${i} hardly changes`);
});

test("a change to any single byte is noticed", async () => {
  const good = await seal('{"app":"speedtest"}', KEY);
  for (let i = 0; i < good.length; i++) {
    const bad = good.slice();
    bad[i]! ^= 0x80;
    await assert.rejects(unseal(bad, KEY), fails("unreadable"), `byte ${i} of ${good.length}`);
  }
});

test("data cut off anywhere, at either end, is noticed", async () => {
  const good = await seal("{}", KEY);
  for (let n = 1; n < good.length; n++) {
    await assert.rejects(unseal(good.slice(0, n), KEY), fails("unreadable"), `the first ${n} of ${good.length} bytes`);
    await assert.rejects(unseal(good.slice(n), KEY), fails("unreadable"), `without the first ${n} bytes`);
  }
});

test("data with something added, or parts of two messages, is noticed", async () => {
  const [a, b] = [await seal("one", KEY), await seal("two", KEY)];
  const join = (...parts: Uint8Array[]) => bytes(Buffer.concat(parts));
  for (const [name, bad] of Object.entries({
    "a zero after": join(a, new Uint8Array(1)), "a line break before": join(new Uint8Array([10]), a), "both": join(a, b),
    "the start of one, the rest of the other": join(a.subarray(0, 12), b.subarray(12)),
  })) await assert.rejects(unseal(bad, KEY), fails("unreadable"), name);
});

test("properly encrypted rubbish is called unreadable, never returned", async () => {
  const gz = gzipSync('{"app":"speedtest"}'.repeat(20));
  const crc = Buffer.from(gz);
  crc[gz.length - 8]! ^= 1;
  for (const [name, inside] of Object.entries({
    "nothing": Buffer.alloc(0), "plain text": Buffer.from('{"app":"speedtest"}'), "deflate": deflateSync("{}"),
    "half of a gzip": gz.subarray(0, gz.length / 2), "gzip without its end": gz.subarray(0, -8), "a wrong checksum": crc,
    "gzip then more": Buffer.concat([gz, Buffer.from("more")]),
  })) await assert.rejects(unseal(wrap(inside), KEY), fails("unreadable"), name);
});

test("the biggest allowed backup still arrives", async () => {
  const text = await unseal(wrap(gzipSync(Buffer.alloc(MAX_FILE, "x"), { level: 1 })), KEY);
  assert.equal(text.length, MAX_FILE);
});

test("the size limit counts bytes, not letters", async () => {
  const data = wrap(gzipSync("é".repeat(MAX_FILE / 2 + 1), { level: 1 }));
  await assert.rejects(unseal(data, KEY), fails("unreadable"));
});

test("unpacking stops soon after the limit, however much there is", async () => {
  let made = 0;
  let cancelled = 0;
  stub(globalThis, "DecompressionStream", class {
    writable = new WritableStream();
    readable = new ReadableStream({
      pull(c) {
        if (made > 20 * MAX_FILE) return c.close();
        c.enqueue(new Uint8Array(100_000));
        made += 100_000;
      },
      cancel() { cancelled++; },
    });
  });
  await assert.rejects(unseal(wrap(gzipSync("")), KEY), fails("unreadable"));
  assert.equal(cancelled, 1);
  assert.ok(made <= MAX_FILE + 500_000, `unpacked ${made} bytes`);
});

test("data in the middle of a bigger buffer is read from the right place", async () => {
  const good = await seal("in the middle", KEY);
  const big = new Uint8Array(good.length + 50).fill(255);
  big.set(good, 20);
  assert.equal(await unseal(big.subarray(20, 20 + good.length), KEY), "in the middle");
});

// Sending

test("sending tells the server the room and nothing it could read", async () => {
  const w = world(say(204), say(200), say(204));
  const text = '{"name":"secret place"}';
  const order: unknown[] = [];
  await send(CODE, text, w.stop.signal, () => order.push(...w.what()));
  assert.deepEqual(order, ["wait", "wait"], "onway comes between waiting and sending");
  const at = `/api/move/${OURS.room}/`;
  assert.deepEqual(w.calls.map((c) => [c.url, c.init.method, c.init.cache]), [[at + "wait", "POST", "no-store"], [at + "wait", "POST", "no-store"], [at + "send", "POST", "no-store"]]);
  assert.deepEqual(w.calls.slice(0, 2).map((c) => c.init.body), [null, null]);
  const body = w.calls[2]!.init.body as Uint8Array;
  assert.equal(unwrap(body), text);
  for (const s of [CODE, "secret", OURS.key.toString("latin1")]) assert.ok(!Buffer.from(body).includes(s, 0, "latin1"), s);
  assert.deepEqual(w.pauses, [], "the server already held the request, so there is no need to pause");
});

test("strange answers while waiting are tried again, after a pause the server forgives", async () => {
  const odd: Record<string, Answer> = {
    "a network error": offline, "status 0": () => Response.error(), "a login page's redirect": say(302), "201": say(201), "400": say(400), "404": say(404),
    "500": say(500, "<h1>oops"), "502": say(502), "503 without Retry-After": say(503), "504": say(504), "599": say(599),
  };
  for (const [name, answer] of Object.entries(odd)) {
    const w = world(answer, say(200), say(204));
    await assert.doesNotReject(send(CODE, "{}", w.stop.signal, () => {}), name);
    assert.deepEqual(w.what(), ["wait", "wait", "send"], name);
    // The server forgets a sender after 10 seconds.
    assert.ok(w.pauses.length === 1 && w.pauses[0]! >= 1000 && w.pauses[0]! < 10_000, `${name}: paused ${w.pauses}`);
  }
});

test("a full server stops the sender at once, whatever Retry-After says", async () => {
  for (const [status, headers] of [[429, {}], [429, { "Retry-After": "60" }], [503, { "Retry-After": "60" }], [503, { "Retry-After": "" }], [503, { "retry-after": "-1e999" }]] as const) {
    const w = world(say(status, "too many", headers));
    await assert.rejects(send(CODE, "{}", w.stop.signal, never), fails("busy"), `${status} ${JSON.stringify(headers)}`);
    assert.equal(w.calls.length, 1);
  }
});

test("a code the server calls too old is expired at once", async () => {
  const w = world(say(410, "this code is too old", { "Retry-After": "60" }));
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), fails("expired"));
  assert.equal(w.calls.length, 1);
});

test("with no connection at all the code still expires after 10 minutes", async () => {
  const w = world(offline);
  const start = w.now;
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), fails("expired"));
  assert.ok(w.now - start >= 600_000 && w.now - start < 610_000, `gave up after ${w.now - start} ms`);
  assert.ok(w.calls.every((c) => c.url.endsWith("/wait")));
});

test("the last moment of a code still counts, and the next does not", async () => {
  assert.equal(LIFE, 600_000);
  const until = (ms: number): Answer => () => { w.now = start + ms; return new Response(null, { status: 204 }); };
  let w = world(until(599_999), say(200), say(204));
  let start = w.now;
  await send(CODE, "{}", w.stop.signal, () => {});
  assert.deepEqual(w.what(), ["wait", "wait", "send"]);
  w = world(until(600_000), say(200), say(204));
  start = w.now;
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), fails("expired"));
  assert.deepEqual(w.what(), ["wait"]);
});

test("only a 204 means the data got there, and it is sent once", async () => {
  const odd: Record<string, Answer> = {
    "a login page": say(200, "<html>Sign in"), "202": say(202), "409": say(409), "410": say(410), "413": say(413), "429": say(429), "503": say(503, null, { "Retry-After": "60" }),
    "status 0": () => Response.error(), "a network error": offline,
  };
  for (const [name, answer] of Object.entries(odd)) {
    const w = world(say(200), answer);
    let onway = 0;
    await assert.rejects(send(CODE, "{}", w.stop.signal, () => onway++), fails("lost"), name);
    assert.deepEqual([w.what(), onway], [["wait", "send"], 1], name);
  }
});

test("a wait that hangs is given up and asked again, but not before the server's 20 seconds", async () => {
  const w = world(hang((c) => c.timeOut()), say(200), say(204));
  await send(CODE, "{}", w.stop.signal, () => {});
  assert.deepEqual(w.what(), ["wait", "wait", "send"]);
  assert.ok(w.calls[0]!.ms > 20_000 && w.calls[0]!.ms <= 60_000, `${w.calls[0]!.ms} ms`);
});

test("data that hangs on the way is lost, but not before the server's 2 minutes", async () => {
  const w = world(say(200), hang((c) => c.timeOut()));
  await assert.rejects(send(CODE, "{}", w.stop.signal, () => {}), fails("lost"));
  assert.ok(w.calls[1]!.ms >= 120_000 && w.calls[1]!.ms <= 300_000, `${w.calls[1]!.ms} ms`);
});

test("cancelling a send before it starts asks the server nothing", async () => {
  const w = world(say(200));
  const why = new Error("closed");
  w.stop.abort(why);
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), same(why));
  assert.deepEqual(w.calls, []);
});

test("cancelling while waiting, pausing or sending ends it with the caller's reason", async () => {
  const why = new Error("cancelled");
  const stop = () => w.stop.abort(why);
  let w = world(hang(stop));
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), same(why), "waiting");
  assert.deepEqual([w.what(), w.pauses], [["wait"], []]);
  w = world(offline, say(200), say(204));
  w.onpause = stop;
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), same(why), "pausing");
  assert.deepEqual(w.what(), ["wait"]);
  w = world(say(200), hang(stop));
  await assert.rejects(send(CODE, "{}", w.stop.signal, () => {}), same(why), "sending");
  assert.deepEqual(w.what(), ["wait", "send"]);
});

test("cancelling just as the other device comes sends nothing", async () => {
  const why = new Error("cancelled");
  const w = world(() => { w.stop.abort(why); return new Response(null, { status: 200 }); }, say(204));
  await assert.rejects(send(CODE, "{}", w.stop.signal, never), same(why));
  assert.deepEqual(w.what(), ["wait"]);
});

// Receiving

test("receiving asks once for the room, without the code, and gives the text", async () => {
  const text = '{"name":"Küche 🏠\\u0000","__proto__":{"x":1}}';
  const w = world(say(200, wrap(gzipSync(text)), { "Retry-After": "60" }), offline);
  assert.equal(await receive(CODE, w.stop.signal), text);
  assert.deepEqual(w.calls.map((c) => [c.url, c.init.method, c.init.cache, c.init.body]), [[`/api/move/${OURS.room}/receive`, "POST", "no-store", null]]);
});

test("each refusal to a receiver has its own reason, and the used code isn't tried again", async () => {
  const cases: [string, Answer, string][] = [
    ["404", say(404), "nothing"], ["404 with Retry-After", say(404, null, { "Retry-After": "60" }), "nothing"],
    ["429", say(429), "busy"], ["503 with Retry-After", say(503, null, { "Retry-After": "" }), "busy"],
    ["503 from a proxy", say(503), "lost"], ["504", say(504), "lost"], ["400", say(400), "lost"], ["500", say(500), "lost"], ["302", say(302), "lost"],
    ["500 with Retry-After", say(500, null, { "Retry-After": "60" }), "lost"], ["status 0", () => Response.error(), "lost"], ["a network error", offline, "lost"],
  ];
  for (const [name, answer, why] of cases) {
    const w = world(answer, say(200));
    await assert.rejects(receive(CODE, w.stop.signal), fails(why), name);
    assert.equal(w.calls.length, 1, name);
  }
});

test("a 200 that isn't from the other device is unreadable", async () => {
  for (const [name, body] of Object.entries({
    "nothing": null, "a login page": "<!doctype html><title>Sign in</title>", "an open backup": '{"app":"speedtest","version":1,"tests":[]}',
    "data for another code": wrap(gzipSync("{}"), OTHER.key), "data turned into text": Buffer.from(wrap(gzipSync("{}"))).toString("base64"),
  })) {
    const w = world(say(200, body));
    await assert.rejects(receive(CODE, w.stop.signal), fails("unreadable"), name);
  }
});

test("a connection that breaks halfway through the data is lost, not damaged", async () => {
  const good = wrap(gzipSync("{}"));
  let sent = false;
  const w = world(say(200, new ReadableStream({
    pull(c) {
      if (sent) return c.error(new TypeError("network error"));
      sent = true;
      c.enqueue(good.slice(0, 20));
    },
  })));
  await assert.rejects(receive(CODE, w.stop.signal), fails("lost"));
});

test("a receive that hangs is lost, but not before the server's 2 minutes 20", async () => {
  const w = world(hang((c) => c.timeOut()));
  await assert.rejects(receive(CODE, w.stop.signal), fails("lost"));
  assert.ok(w.calls[0]!.ms >= 140_000 && w.calls[0]!.ms <= 300_000, `${w.calls[0]!.ms} ms`);
});

test("cancelling a receive before or during it gives the caller's reason", async () => {
  const why = new Error("cancelled");
  let w = world(say(200));
  w.stop.abort(why);
  await assert.rejects(receive(CODE, w.stop.signal), same(why), "before");
  assert.deepEqual(w.calls, [], "the code must not be used up");
  w = world(hang(() => w.stop.abort(why)));
  await assert.rejects(receive(CODE, w.stop.signal), same(why), "asking");
  w = world(say(200, new ReadableStream({ pull(c) { w.stop.abort(why); c.error(why); } }, { highWaterMark: 0 })));
  await assert.rejects(receive(CODE, w.stop.signal), same(why), "reading");
});

test("cancelling while the data is unpacked gives nothing", async () => {
  const why = new Error("cancelled");
  const w = world(say(200, wrap(gzipSync("{}"))));
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  stub(crypto.subtle, "decrypt", (...a: Parameters<typeof decrypt>) => { w.stop.abort(why); return decrypt(...a); });
  await assert.rejects(receive(CODE, w.stop.signal), same(why));
});
