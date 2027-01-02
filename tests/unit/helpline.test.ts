// The line between the two pages: its encryption, and coming back. The server is played
// by `Relay`, which follows server/help.go but can also misbehave.
import assert from "node:assert/strict";
import { hkdfSync, pbkdf2Sync } from "node:crypto";
import { afterEach, test } from "node:test";
import type { Msg, Role } from "../../web/help.ts";
import { type End, hex, LIFE, Line, type LineOptions, type Link, newMe, openHi, seal, sealHi, secrets, talkKey, unseal } from "../../web/helpline.ts";
import { secrets as moveSecrets } from "../../web/move.ts";

const CODE = "ABCDEFGHJKMNPQRS";
type Bytes = Uint8Array<ArrayBuffer>;
/** Also while a test plays with the clock. */
const later = setTimeout;
const wait = (ms: number) => new Promise((r) => later(r, ms));
const raw = (n: number, fill: number): Bytes => new Uint8Array(n).fill(fill);

class Socket {
  static all: Socket[] = [];
  static relay: Relay;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number; wasClean?: boolean }) => void) | null = null;
  sent: (string | Bytes)[] = [];
  role: Role = "helper";
  url: string;
  constructor(url: URL) {
    this.url = String(url);
    Socket.all.push(this);
    queueMicrotask(() => {
      if (Socket.relay.down) return this.cut(1006);
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string | Bytes) {
    this.sent.push(data);
    Socket.relay.take(this, data);
  }
  hear(data: string | Bytes) { if (this.readyState === 1) this.onmessage?.({ data: typeof data === "string" ? data : data.slice().buffer }); }
  close() { this.readyState = 3; Socket.relay.gone(this); }
  /** The connection ends from outside. */
  cut(code: number) { this.readyState = 3; Socket.relay.gone(this); this.onclose?.({ code, wasClean: code !== 1006 }); }
}
class Relay {
  down = false;
  met = 0;
  lines: Partial<Record<Role, Socket>> = {};
  frames: { from: Role; data: Bytes }[] = [];
  /** Changes, drops or repeats a frame. */
  twist: (from: Role, data: Bytes) => Bytes[] = (_, data) => [data];
  other = (r: Role): Role => (r === "helper" ? "helped" : "helper");
  take(s: Socket, data: string | Bytes) {
    if (typeof data !== "string") {
      this.frames.push({ from: s.role, data });
      if (this.lines[s.role] === s) for (const d of this.twist(s.role, data)) this.lines[this.other(s.role)]?.hear(d);
    } else if (data === "bye") {
      const o = this.lines[this.other(s.role)];
      this.lines = {};
      o?.cut(4006);
      queueMicrotask(() => s.cut(1000)); // once it has read the goodbye, and for nothing else
    } else if (data !== "tick") {
      s.role = data.split(" ")[0] as Role;
      this.lines[s.role] = s;
      const o = this.lines[this.other(s.role)];
      if (!o) return s.hear("wait");
      this.met++;
      o.hear(`here ${this.met}`);
      s.hear(`here ${this.met}`);
    }
  }
  gone(s: Socket) {
    if (this.lines[s.role] !== s) return;
    delete this.lines[s.role];
    this.lines[this.other(s.role)]?.hear("gone");
  }
}

interface Side { line: Line; links: Link[]; ends: End[]; heard: Msg[]; peer: string | null; me: LineOptions["me"] }
// Asking why a connection was refused. Nothing here may reach a real network.
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
const lines: Line[] = [];
Object.assign(globalThis, { WebSocket: Socket, location: { origin: "https://speed.example" } });
afterEach(() => { for (const l of lines.splice(0)) l.leave(); Socket.all = []; });
const fresh = () => (Socket.relay = new Relay());

function side(role: Role, more: Partial<LineOptions> = {}): Side {
  const s: Side = { line: null!, links: [], ends: [], heard: [], peer: more.peer ?? null, me: more.me ?? newMe() };
  s.line = new Line({
    role, code: CODE, me: s.me, peer: s.peer, until: Date.now() + LIFE,
    onlink: (l) => s.links.push(l), onend: (e) => s.ends.push(e), onpeer: (p) => (s.peer = p),
    greet: () => [], hear: (m) => s.heard.push(m), ...more,
  });
  lines.push(s.line);
  void s.line.start();
  return s;
}
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await wait(10);
  }
  assert.fail(`never: ${what}`);
}
const connected = (...ss: Side[]) => until(() => ss.every((s) => s.links.at(-1) === "connected"), "both connected");
const did = (n: number): Msg => ({ t: "did", n });
const step = (n: number): Msg => ({ t: "step", n, step: "test" });

test("the room and the key are what the server and other versions of the page expect", async () => {
  const { room, base } = await secrets(CODE);
  const bits = pbkdf2Sync(CODE, "speedtest help 1", 100_000, 48, "sha512");
  assert.equal(room, bits.subarray(0, 16).toString("hex"));
  const [a, b] = [raw(16, 1), raw(16, 2)];
  const key = await crypto.subtle.importKey("raw", hkdfSync("sha256", bits.subarray(16), Buffer.concat([a, b]), "talk", 32), "AES-GCM", false, ["encrypt"]);
  assert.equal(await unseal(await talkKey(base, a, b), "helper", 1, 0, await seal(key, "helper", 1, 0, "ok")), "ok");
  await assert.rejects(crypto.subtle.exportKey("raw", base));
});
test("the same code gives a move and a help nothing in common", async () => {
  const [move, help] = await Promise.all([moveSecrets(CODE), secrets(CODE)]);
  assert.notEqual(move.room, help.room);
  const data = await sealHi(help.base, "helper", 1, raw(16, 1), raw(16, 2));
  await assert.rejects(crypto.subtle.decrypt({ name: "AES-GCM", iv: data.subarray(0, 12) }, move.key, data.subarray(12)));
});
test("a frame opens only for its side, meeting and place in the order", async () => {
  const { base } = await secrets(CODE);
  const key = await talkKey(base, raw(16, 1), raw(16, 2));
  const data = await seal(key, "helped", 3, 7, "[]");
  assert.equal(await unseal(key, "helped", 3, 7, data), "[]");
  for (const [from, met, n] of [["helper", 3, 7], ["helped", 4, 7], ["helped", 3, 6], ["helped", 3, 8]] as const) await assert.rejects(unseal(key, from, met, n, data));
  await assert.rejects(unseal(await talkKey(base, raw(16, 2), raw(16, 1)), "helped", 3, 7, data));
  const hi = await sealHi(base, "helper", 1, raw(16, 1), raw(16, 2));
  assert.equal(hex((await openHi(base, "helper", 1, hi)).id), "02".repeat(16));
  await assert.rejects(openHi(base, "helped", 1, hi), "sent back");
  await assert.rejects(openHi(base, "helper", 2, hi), "from another meeting");
  await assert.rejects(openHi((await secrets("ABCDEFGHJKMNPQRT")).base, "helper", 1, hi), "another code");
});

test("the two meet, greet and talk, and the server can read none of it", async () => {
  const relay = fresh();
  const helper = side("helper", { greet: () => [step(1)] });
  await until(() => helper.links.at(-1) === "waiting", "waiting");
  const helped = side("helped", { greet: () => [did(9)] });
  await connected(helper, helped);
  for (let n = 1; n <= 20; n++) helped.line.send(did(n));
  await until(() => helper.heard.length === 21 && helped.heard.length === 1, "all arrive");
  assert.deepEqual(helper.heard, [did(9), ...Array.from({ length: 20 }, (_, i) => did(i + 1))]);
  assert.deepEqual(helped.heard, [step(1)]);
  assert.equal(helper.peer, helped.me.id);
  const wire = Buffer.concat(relay.frames.map((f) => f.data)).toString("latin1");
  assert.ok(!/did|step/.test(wire));
  assert.ok(Socket.all.every((s) => !s.url.includes(CODE) && !s.sent.join().includes(CODE)), "nor the code");
  assert.ok(Socket.all.every((s) => s.url === "wss://speed.example/api/help"), "no address names the room");
  assert.ok(Socket.all.every((s) => /^help(er|ed) [0-9a-f]{64} [0-9a-f]{32}$/.test(String(s.sent[0]))));
  helped.line.stop();
  await until(() => helper.ends.length > 0, "the helper hears of it");
  assert.deepEqual([helped.ends, helper.ends], [["stopped"], ["left"]]);
});

for (const [what, twist] of [
  ["repeats a frame", (d: Bytes) => [d, d]],
  ["changes a frame", (d: Bytes) => [d.with(20, d[20]! ^ 1) as Bytes]],
  ["cuts a frame short", (d: Bytes) => [d.slice(0, -1)]],
  ["leaves one out", (() => { let n = 0; return (d: Bytes) => (n++ % 3 === 0 ? [] : [d]); })()],
] as const) test(`a server that ${what} is noticed, and nothing false is heard`, async () => {
  const relay = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  await until(() => relay.frames.length === 4, "the greetings are over");
  relay.twist = (from, d) => (from === "helped" ? twist(d) : [d]);
  helped.line.send(did(1));
  helped.line.send(did(2));
  await until(() => helper.links.includes("lost") || helper.ends.length > 0, "it is noticed");
  assert.ok(helper.heard.length <= 1 && helper.heard.every((m) => (m as { n: number }).n === 1), JSON.stringify(helper.heard));
});
test("frames sent back to their sender aren't taken for the other's", async () => {
  const relay = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  await until(() => relay.frames.length === 4, "the greetings are over");
  helper.line.send(step(1));
  await until(() => relay.frames.length === 5, "it is sent");
  relay.lines.helper!.hear(relay.frames.at(-1)!.data);
  await until(() => helper.links.includes("lost"), "it is noticed");
  assert.deepEqual(helper.heard, []);
});
test("frames from before a new meeting are ignored, not taken for damage", async () => {
  const relay = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  helped.line.send(did(1));
  await until(() => helper.heard.length === 1, "it arrives");
  const old = relay.frames.filter((f) => f.from === "helped").map((f) => f.data);
  relay.lines.helped!.cut(1006);
  await until(() => relay.met === 2, "they meet again");
  for (const d of old) relay.lines.helper!.hear(d);
  await connected(helper, helped);
  helped.line.send(did(2));
  await until(() => helper.heard.length === 2, "it goes on");
  assert.deepEqual([helper.heard, helper.ends, helper.links.includes("lost")], [[did(1), did(2)], [], false]);
});
test("only damage from the server ends it after three new starts", async () => {
  const relay = fresh();
  const [helper] = [side("helper"), side("helped")];
  relay.twist = (from, d) => (from === "helped" ? [raw(d.length, 0).with(0, d[0]!).with(1, d[1]!) as Bytes] : [d]);
  await until(() => helper.ends.length > 0, "it gives up");
  assert.deepEqual([helper.ends, helper.heard], [["unreadable"], []]);
});
test("a hostile person's message ends it at once", async () => {
  fresh();
  const helper = side("helper", { greet: () => [{ t: "step", n: 1, step: "<script>" } as unknown as Msg] });
  const helped = side("helped");
  await until(() => helped.ends.length > 0, "it ends");
  assert.deepEqual([helped.ends, helped.heard], [["unreadable"], []]);
  await until(() => helper.ends[0] === "left", "for both");
});

test("both come back after the server restarted, and a third person with the code doesn't get in", async () => {
  const first = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  const next = fresh();
  for (const s of Object.values(first.lines)) s.cut(1001);
  await until(() => next.met === 1, "they meet at the new one");
  await connected(helper, helped);
  assert.deepEqual([helper.ends, helped.ends], [[], []]);

  // This time a third person is faster than the one helped.
  const last = fresh();
  const third = side("helped", { greet: () => [did(1)] });
  await until(() => last.lines.helped !== undefined, "the third is there");
  next.lines.helper!.cut(1001);
  await until(() => helper.ends.length > 0, "the helper's page notices");
  assert.deepEqual([helper.ends, helper.heard], [["used"], []]);
  assert.deepEqual(third.heard, []);
});
test("the one helped waits for the helper's page after a restart, but not on a wrong code", async () => {
  fresh();
  const stranger = side("helped");
  await until(() => Socket.relay.lines.helped !== undefined, "it is there");
  Socket.relay.lines.helped!.cut(4001);
  assert.deepEqual(stranger.ends, ["nothing"]);
  fresh();
  const known = side("helped", { peer: "ab".repeat(16) });
  await until(() => Socket.relay.lines.helped !== undefined, "it is there");
  Socket.relay.lines.helped!.cut(4001);
  assert.deepEqual([known.ends, known.links.at(-1)], [[], "lost"]);
});
test("each reason to hang up is told apart", async () => {
  for (const [code, why] of [[4002, "used"], [4003, "expired"], [4004, "busy"], [4005, "replaced"], [4006, "left"], [1008, "blocked"]] as const) {
    const relay = fresh();
    const s = side("helper");
    await until(() => relay.lines.helper !== undefined, "it is there");
    const sockets = Socket.all.length;
    relay.lines.helper!.cut(code);
    assert.deepEqual(s.ends, [why]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(Socket.all.length, sockets, "it doesn't try again");
  }
});
test("a silent connection is given up after about half a minute, and an old one after an hour", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const relay = fresh();
  const s = side("helper");
  await until(() => relay.lines.helper !== undefined, "it is there");
  for (let i = 0; i < 12; i++) t.mock.timers.tick(2000);
  assert.equal(s.links.at(-1), "waiting");
  t.mock.timers.tick(2000);
  assert.equal(s.links.at(-1), "lost");
  t.mock.timers.tick(600);
  await wait(20);
  assert.equal(Socket.all.length, 2);
  assert.equal(s.links.at(-1), "waiting");
  relay.lines.helper!.hear("tick");
  assert.equal(relay.lines.helper!.sent.at(-1), "tick");
  t.mock.timers.setTime(1_000_000 + LIFE);
  t.mock.timers.tick(2000);
  assert.deepEqual(s.ends, ["expired"]);
});
test("a site that can't be reached is said so, instead of trying for an hour", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  fresh().down = true;
  const s = side("helper");
  await until(() => { t.mock.timers.tick(200); return s.ends.length > 0; }, "it gives up");
  assert.deepEqual([s.ends, Socket.all.length], [["refused"], 4]);
});
test("a page that comes back without a network keeps its place, however long that takes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const relay = fresh();
  relay.down = true;
  const s = side("helper", { back: true }); // nobody has opened its link yet
  await until(() => { t.mock.timers.tick(500); return Socket.all.length >= 7; }, "it tries on");
  assert.deepEqual([s.ends, s.links], [[], ["lost"]]);
  relay.down = false;
  await until(() => { t.mock.timers.tick(500); return s.links.at(-1) === "waiting"; }, "it is back");
});
test("Stop without a connection still reaches the other one, once there is a network", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const relay = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  relay.down = true;
  relay.lines.helper!.cut(1006);
  helper.line.stop();
  await wait(20);
  assert.deepEqual([helper.ends, helped.ends, helped.links.at(-1)], [["stopped"], [], "away"]);
  relay.down = false;
  t.mock.timers.tick(10_000);
  await until(() => helped.ends.length > 0, "the one helped hears of it");
  assert.deepEqual([helped.ends, helper.ends], [["left"], ["stopped"]]);
  const last = Socket.all.at(-1)!;
  assert.deepEqual([last.sent.length, last.sent[1], last.readyState], [2, "bye", 3], "it says nothing else");
  const sockets = Socket.all.length;
  t.mock.timers.tick(60_000);
  await wait(20);
  assert.equal(Socket.all.length, sockets, "and only once");
});
test("a goodbye lost on a dead connection is said again", async () => {
  const relay = fresh();
  const [helper, helped] = [side("helper"), side("helped")];
  await connected(helper, helped);
  const socket = relay.lines.helper!;
  const take = relay.take.bind(relay);
  relay.take = () => {};
  helper.line.stop();
  relay.take = take;
  assert.deepEqual(helped.ends, []);
  socket.onclose?.({ code: 1006, wasClean: false });
  await until(() => helped.ends.length > 0, "the one helped hears of it");
  assert.deepEqual(helped.ends, ["left"]);
});

test("a block that came while the connection was down ends it", async (t) => {
  const relay = fresh();
  const s = side("helper");
  await until(() => relay.lines.helper !== undefined, "it is there");
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json({ reason: "blocked" }, { status: 403 })));
  relay.down = true;
  relay.lines.helper!.cut(1006);
  await until(() => s.ends.length > 0, "it ends");
  assert.deepEqual(s.ends, ["blocked"]);
});
