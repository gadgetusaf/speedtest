// Helping someone and My homes, where the site answers late, wrongly or not at all.
import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { renew, turnOff } from "../../web/homenews.ts";
import { getResults, HomeError, look, moodNow, NO_NEWS, secrets, setPush, type View } from "../../web/homes.ts";
import { type End, LIFE, Line, type LineOptions, newMe } from "../../web/helpline.ts";

const KEY = "00041061050R3GG28A1C60T3GF";
const later = setTimeout;
const wait = (ms: number) => new Promise((r) => later(r, ms));
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400; i++, await wait(10)) if (ok()) return;
  assert.fail(`never: ${what}`);
}

// --- The line between a helper and the person helped

/** How the server ends a connection that says goodbye. Null: it never opens; 0: it opens and then nothing comes. */
let ends: (nth: number) => number | null = () => 1000;
class Socket {
  static all: Socket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  closed = 0;
  onopen: (() => void) | null = null;
  onmessage: unknown = null;
  onclose: ((e: { code: number; wasClean: boolean }) => void) | null = null;
  constructor() {
    const nth = Socket.all.push(this);
    if (ends(nth) !== null) queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) {
    this.sent.push(data);
    const code = ends(Socket.all.indexOf(this) + 1);
    if (data === "bye" && code) queueMicrotask(() => this.end(code));
  }
  close() { this.closed++; this.readyState = 3; }
  end(code: number) { this.readyState = 3; this.onclose?.({ code, wasClean: code !== 1006 }); }
}
Object.assign(globalThis, { WebSocket: Socket, location: { origin: "https://speed.example" } });
globalThis.fetch = () => Promise.reject(new TypeError("no network"));
const lines: Line[] = [];
afterEach(() => { for (const l of lines.splice(0)) l.leave(); Socket.all = []; });
function line(more: Partial<LineOptions> = {}): { line: Line; ended: End[] } {
  const ended: End[] = [];
  const l = new Line({ role: "helper", code: "ABCDEFGHJKMNPQRS", me: newMe(), peer: "ab".repeat(16), until: Date.now() + LIFE, onlink() {}, onpeer() {}, onend: (e) => ended.push(e), greet: () => [], hear() {}, ...more });
  lines.push(l);
  void l.start();
  return { line: l, ended };
}
const goodbyes = () => Socket.all.filter((s) => s.sent[1] === "bye").length;

test("a first connection that hangs is closed before the next one is tried", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  ends = () => null;
  const { ended } = line({ peer: null, until: 1_000_000 + LIFE });
  await until(() => Socket.all.length === 1, "the first try");
  for (let i = 0; i < 100 && !ended.length; i++) t.mock.timers.tick(1000);
  assert.deepEqual([ended, Socket.all.map((s) => s.closed)], [["refused"], [1, 1, 1, 1]]);
});

test("Stop right after a reload still says goodbye, and leaving doesn't", async () => {
  ends = () => 1000;
  const a = line({ peer: null, back: true });
  a.line.stop();
  assert.deepEqual(a.ended, ["stopped"]);
  await until(() => goodbyes() === 1, "the goodbye");
  assert.match(Socket.all[0]!.sent[0]!, /^helper /);
  Socket.all = [];
  line({ back: true }).line.leave();
  const fresh = line({ peer: null }); // the site never heard of this one
  fresh.line.stop();
  await wait(300);
  assert.equal(Socket.all.length, 0);
});

for (const [what, code] of [["came back too often", 4008], ["isn't known since the site restarted", 4001], ["comes while the site restarts", 1001], ["finds no free place", 4004], ["breaks off", 1006]] as const) {
  test(`a goodbye from a page that ${what} is said again, until it is heard`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    ends = (nth) => (nth < 4 ? code : 1000);
    const { line: l } = line({ role: "helped", back: true });
    l.stop();
    for (let n = 1; n <= 4; n++) {
      await until(() => goodbyes() === n, `goodbye ${n}`);
      await wait(5);
      t.mock.timers.tick(9000);
      await wait(5);
      assert.equal(goodbyes(), n, "not at once");
      t.mock.timers.tick(1000);
    }
    t.mock.timers.tick(120_000);
    await wait(20);
    assert.equal(Socket.all.length, 4, "then it is done");
  });
}
test("a goodbye isn't repeated where nobody waits for it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  for (const [code, peer] of [[4002, "ab".repeat(16)], [4003, "ab".repeat(16)], [4006, "ab".repeat(16)], [1008, "ab".repeat(16)], [4001, null]] as const) {
    Socket.all = [];
    ends = () => code;
    line({ role: "helped", back: true, peer }).line.stop();
    await until(() => goodbyes() === 1, "the goodbye");
    await wait(5);
    t.mock.timers.tick(60_000);
    await wait(10);
    assert.equal(Socket.all.length, 1, `${code}`);
  }
});
test("a goodbye on a connection that says nothing more is tried on another one", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  ends = (nth) => (nth === 1 ? 0 : nth === 2 ? null : 1000);
  line({ back: true }).line.stop();
  await until(() => goodbyes() === 1, "the goodbye");
  for (const n of [2, 3]) {
    t.mock.timers.tick(25_000);
    t.mock.timers.tick(1);
    assert.deepEqual([Socket.all.length, Socket.all[n - 2]!.closed], [n, 1]);
  }
  await until(() => goodbyes() === 2, "it is heard");
});
test("the first goodbye counts only if the site took it", async () => {
  for (const [code, sockets] of [[1000, 1], [4008, 2]] as const) {
    Socket.all = [];
    ends = (nth) => (nth === 1 ? 0 : 1000);
    const { line: l } = line({ back: true });
    await until(() => Socket.all[0]?.sent.length === 1, "it is connected");
    l.stop();
    Socket.all[0]!.end(code);
    await wait(20);
    assert.deepEqual([Socket.all.length, goodbyes()], [sockets, sockets], `${code}`);
  }
});

// --- My homes

const view: View = { heard: Date.now(), silent: false, state: null, name: "", results: null, away: null, push: "BAAA", older: [], damaged: [], seen: {} };

test("only the site's own words mean that a home was deleted", async (t) => {
  const s = await secrets(KEY);
  let text = "";
  t.mock.method(globalThis, "fetch", async () => new Response(text, { status: 404 }));
  const why = (e: unknown) => e instanceof HomeError && e.why;
  for (text of ["404 page not found\n", "", "<html><title>404 Not Found</title>no such home</html>"]) {
    await assert.rejects(look(s, {}), (e) => why(e) === "unreachable", text);
    await assert.rejects(getResults(s), (e) => why(e) === "unreachable", text);
    await assert.rejects(setPush(s, "https://push.example/a", false), (e) => why(e) === "unreachable", text);
  }
  assert.doesNotMatch(moodNow({ trouble: "unreachable" }, 0)!.note, /deleted|remove/i);
  text = "no such home\n"; // as server/homesapi.go says it
  await assert.rejects(look(s, {}), (e) => why(e) === "gone");
  assert.match(NO_NEWS.gone.note, /deleted/);
  text = "no results yet\n";
  assert.equal(await getResults(s), null);
});

/** A browser whose messages go to `endpoint`, and a site that keeps up to `most` addresses. */
function pushes(t: TestContext, endpoint: string, held: string[], most: number, fails: (on: boolean) => boolean = () => false): string[] {
  const sub = { endpoint, options: { applicationServerKey: new Uint8Array([4, 0, 0]).buffer }, unsubscribe: async () => true };
  const fakes: Record<string, unknown> = {
    navigator: { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => sub } }) } },
    PushManager: class {}, Notification: { permission: "granted" },
  };
  for (const [name, value] of Object.entries(fakes)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name)));
  }
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => { // as device() in server/homes.go
    const { endpoint, on } = JSON.parse(String(init.body)) as { endpoint: string; on: boolean };
    asked.push(`${on ? "on" : "off"} ${endpoint}`);
    if (fails(on)) throw new TypeError("no network");
    const next = [...held.filter((x) => x !== endpoint), ...(on ? [endpoint] : [])];
    if (next.length > most) return new Response("too many devices", { status: 409 });
    held.splice(0, held.length, ...next);
    return new Response(null, { status: 204 });
  });
  return asked;
}
const OLD = "https://push.example/old", NEW = "https://push.example/new";
const others = (n: number) => Array.from({ length: n }, (_, i) => `https://push.example/${i}`);

test("a browser with a new address takes its own old place at a home that is full", async (t) => {
  const held = [...others(19), OLD];
  pushes(t, NEW, held, 20);
  assert.equal(await renew({ key: KEY, seen: {}, push: OLD }, await secrets(KEY), view), NEW);
  assert.deepEqual([held.length, held.includes(NEW), held.includes(OLD)], [20, true, false]);
});
test("with room left, the new address still comes first, so that none is missing in between", async (t) => {
  const asked = pushes(t, NEW, [OLD], 20);
  assert.equal(await renew({ key: KEY, seen: {}, push: OLD }, await secrets(KEY), view), NEW);
  assert.deepEqual(asked, [`on ${NEW}`, `off ${OLD}`]);
});
test("a home that others filled meanwhile is still told as the end of messages", async (t) => {
  const asked = pushes(t, NEW, others(20), 20);
  assert.equal(await renew({ key: KEY, seen: {}, push: NEW }, await secrets(KEY), view), null);
  assert.deepEqual(asked, [`on ${NEW}`]);
});
test("messages aren't called off for a home while the site can't be told", async (t) => {
  const held = [OLD];
  pushes(t, OLD, held, 20, () => true);
  const s = await secrets(KEY);
  await assert.rejects(turnOff({ key: KEY, seen: {}, push: OLD }, s, false, false));
  await turnOff({ key: KEY, seen: {}, push: OLD }, s, true, true);
  assert.deepEqual(held, [OLD]);
});
