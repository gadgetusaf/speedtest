// What a helper and the person helped can say to each other, and what is made of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { add, ENDED, fromLink, fromMsg, helpVerdict, type Kept, loadKept, MOST, type Msg, nextStep, type Place, placeAfter, readMsgs, readTyped, saveKept, type Seen, STEP_NAMES, STEPS, toLink, toMsg } from "../../web/help.ts";
import { fromLink as moveFrom, toLink as moveLink } from "../../web/move.ts";
import { encode, type Entry } from "../../web/record.ts";

const CODE = "ABCDEFGHJKMNPQRS";
const ping = { median: 12, min: 11, max: 20, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, download = 100, more: Partial<Entry> = {}): Entry => ({ at, result: { ping, download, upload: 20, downloadPing: null, uploadPing: null } satisfies Result, ...more });
const seen = (at: number, place: Place, download = 100, more: Partial<Seen> = {}): Seen => ({ entry: entry(at, download), place, vpnOff: false, paused: false, crowded: false, ...more });
const result = toMsg(seen(1000, "router"));

test("a help link and a move link are never taken for each other", () => {
  assert.equal(fromLink(new URL(toLink("https://example.com/", CODE)).hash), CODE);
  assert.deepEqual([fromLink("#help=x"), fromLink("#r=1"), fromLink("")], [null, undefined, undefined]);
  assert.equal(fromLink(new URL(moveLink("https://example.com/", CODE)).hash), undefined);
  assert.equal(moveFrom(new URL(toLink("https://example.com/", CODE)).hash), undefined);
});

test("everything the page says itself is allowed", () => {
  const helped: Msg[] = [{ t: "live", phase: "upload", value: 12.345 }, { t: "still", failed: true }, result, { t: "did", n: 3 }];
  assert.deepEqual(readMsgs("helped", JSON.stringify(helped)), helped);
  const steps = STEP_NAMES.map((step, i): Msg => ({ t: "step", n: i + 1, step }));
  assert.deepEqual(readMsgs("helper", JSON.stringify(steps)), steps);
  assert.deepEqual(readMsgs("helper", "[]"), []);
  const full = Array.from({ length: MOST }, (_, i) => toMsg(seen(i, "usual")));
  assert.equal(readMsgs("helped", JSON.stringify(full))?.length, MOST);
  assert.ok(JSON.stringify(full).length < 15_000, "all of an hour fits in one frame");
});

const packed = encode(entry(1000));
const live = { t: "live", phase: "ping", value: 1 };
for (const [what, side, m] of [
  ["a step from the person helped", "helped", { t: "step", n: 1, step: "test" }],
  ["a result from the helper", "helper", result],
  ["an unknown kind", "helped", { t: "text", text: "hello" }],
  ["a kind every object has", "helped", { t: "constructor" }],
  ["a step every object has", "helper", { t: "step", n: 1, step: "toString" }],
  ["an unknown step", "helper", { t: "step", n: 1, step: "install this" }],
  ["a step number of 0", "helper", { t: "step", n: 0, step: "test" }],
  ["half a step number", "helper", { t: "step", n: 1.5, step: "test" }],
  ["something extra", "helper", { t: "step", n: 1, step: "test", note: "http://evil.example" }],
  ["something missing", "helper", { t: "step", n: 1 }],
  ["a phase that isn't one", "helped", { ...live, phase: "<b>" }],
  ["a negative speed", "helped", { ...live, value: -1 }],
  ["a speed beyond belief", "helped", { ...live, value: 1e7 }],
  ["a speed as text", "helped", { ...live, value: "1" }],
  ["a speed of null", "helped", { ...live, value: null }],
  ["an unknown place", "helped", { ...result, place: "<img src=x>" }],
  ["a place every object has", "helped", { ...result, place: "valueOf" }],
  ["a named test", "helped", { ...result, entry: encode(entry(1000, 100, { name: "Call 555" }), true) }],
  ["a test with an empty name", "helped", { ...result, entry: `${packed}_` }],
  ["a test written another way", "helped", { ...result, entry: packed.replace("_100_", "_100.0_") }],
  ["a test that isn't one", "helped", { ...result, entry: "1_a_b" }],
  ["a list as a test", "helped", { ...result, entry: [packed] }],
  ["a flag that isn't one", "helped", { ...result, crowded: 1 }],
  ["null", "helped", null],
  ["a list", "helped", []],
] as const) test(`refused: ${what}`, () => {
  assert.equal(readMsgs(side, JSON.stringify([m])), null);
  assert.equal(readMsgs(side, JSON.stringify([...(side === "helped" ? [live] : []), m])), null, "also after a good one");
});
test("refused: what isn't a list of messages, or is too long", () => {
  for (const text of ["", "{", "1", "null", "{}", JSON.stringify(live), JSON.stringify(Array(MOST + 6).fill(live)), '[{"t":"did","n":1,"__proto__":{}}]']) assert.equal(readMsgs("helped", text), null, text.slice(0, 40));
});

test("a test arrives as it was, without its name, and once", () => {
  const s = seen(1000, "cable", 93.4, { vpnOff: true, crowded: true });
  const m = toMsg({ ...s, entry: { ...s.entry, name: "Kitchen" } });
  assert.ok(!JSON.stringify(m).includes("Kitchen"));
  assert.deepEqual(fromMsg(m as Msg & { t: "result" }), s);
  assert.equal(add(add([], s), { ...s }).length, 1);
  const many = Array.from({ length: MOST + 9 }, (_, i) => seen(i, "here")).reduce(add, [] as Seen[]);
  assert.deepEqual([many.length, many[0]!.entry.at], [MOST, 9], "a flood keeps only the newest");
});

test("places follow the steps", () => {
  assert.deepEqual(STEP_NAMES.map((s) => placeAfter(s, "here")), ["here", "router", "usual", "cable", "here", "here", "here"]);
  for (const s of Object.values(STEPS)) assert.doesNotMatch(s.ask + s.button, /[<>]|http/);
});

test("Wi-Fi is blamed only after two tests at each spot", () => {
  const near = [seen(1, "router", 200), seen(2, "router", 210)];
  assert.match(helpVerdict([]).need, /0 of 2 beside the router, 0 of 2 at the usual spot/);
  const three = helpVerdict([...near, seen(3, "usual", 50)]);
  assert.equal(three.verdict, null);
  assert.match(three.need, /2 of 2 beside the router, 1 of 2 at the usual spot\.$/);
  const all = helpVerdict([...near, seen(3, "usual", 50), seen(4, "usual", 52)]);
  assert.match(all.verdict!.headline, /^Your Wi-Fi loses speed/);
  assert.ok(!all.verdict!.notes.some((n) => /Enter your plan/.test(n)), "the helper has no plan to enter");
  assert.match(helpVerdict([...near, seen(3, "usual", 199), seen(4, "usual", 205)]).verdict!.headline, /about as fast as beside the router/);
});
test("tests from an unknown spot, or under other conditions, aren't compared", () => {
  const near = [seen(1, "router", 200), seen(2, "router", 210)];
  for (const place of ["here", "own"] as const) assert.match(helpVerdict([...near, seen(3, place, 5), seen(4, place, 5)]).need, /0 of 2 at the usual spot/);
  // The VPN was what slowed them: that isn't Wi-Fi.
  const far = [seen(3, "usual", 50, { vpnOff: true }), seen(4, "usual", 50, { vpnOff: true })];
  const mixed = helpVerdict([...near, ...far]);
  assert.equal(mixed.verdict, null);
  assert.match(mixed.need, /0 of 2 beside the router, 2 of 2 at the usual spot\. Tests from before the last change/);
  assert.match(helpVerdict([...near, seen(3, "usual", 50), seen(4, "usual", 50, { crowded: true })]).verdict!.headline, /server was busy/);
});
test("a cable is the better comparison, once it has enough tests", () => {
  const far = [seen(5, "usual", 50), seen(6, "usual", 50)];
  const beside = [seen(1, "router", 200), seen(2, "router", 200)];
  const wired = [seen(3, "cable", 900), seen(4, "cable", 900)];
  assert.match(helpVerdict([...beside, wired[0]!, ...far]).verdict!.notes[0]!, /by the router/);
  assert.match(helpVerdict([...beside, ...wired, ...far]).verdict!.notes[0]!, /on the cable/);
  assert.match(helpVerdict([wired[0]!, ...far]).need, /1 of 2 on a cable/);
});

test("the step pointed out leads to an answer, with the least walking", () => {
  const PLACE = { router: "router", back: "usual" } as const;
  for (const start of [[], [seen(1, "here")], [seen(1, "usual")], [seen(1, "cable")], [seen(1, "router")], [seen(1, "own")]] as Seen[][]) {
    let all = start;
    const said: string[] = [];
    for (let i = 2; !helpVerdict(all).verdict; i++) {
      const s = nextStep(all, "test")!;
      said.push(s);
      assert.ok(said.length <= 4, said.join());
      const last = all.findLast((x) => x.place !== "own" && x.place !== "here");
      all = [...all, seen(i, s === "test" ? last!.place : PLACE[s as "router" | "back"])];
    }
    assert.equal(nextStep(all, "test"), null);
  }
  for (const done of ["cable", "vpn", "pause"] as const) assert.equal(nextStep([], done), "test");
});

test("a code can be typed, or its whole link pasted", () => {
  assert.equal(readTyped(toLink("https://speed.example.com/", CODE)), CODE);
  assert.equal(readTyped(` ${CODE.toLowerCase()} `), CODE);
  for (const s of ["", "#help=", "https://speed.example.com/", CODE.slice(1)]) assert.equal(readTyped(s), null, s);
});

test("why it ended is said on both sides, in different words where it matters", () => {
  for (const role of ["helper", "helped"] as const) for (const text of Object.values(ENDED[role])) assert.match(text, /^[A-Z].*\.$/);
  for (const why of ["stopped", "left", "expired"] as const) assert.match(ENDED.helped[why], /can't see your tests/);
});

test("what is kept for a reload is checked, and forgotten after its hour", (t) => {
  const box = new Map<string, string>();
  const store = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v), removeItem: (k: string) => void box.delete(k) };
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => store });
  t.after(() => Reflect.deleteProperty(globalThis, "sessionStorage"));
  const [now, hour] = [1_000_000, 3_600_000];
  const k: Kept = { code: CODE, secret: "a".repeat(64), id: "b".repeat(32), peer: null, until: now + hour, n: 2, step: "cable", did: 1, place: "here", vpnOff: false, paused: true, tests: [{ at: 5, place: "own", vpnOff: false, paused: false }] };
  saveKept("helped", k);
  assert.deepEqual(loadKept("helped", now, hour), k);
  assert.equal(loadKept("helper", now, hour), null, "the two sides are apart");
  assert.equal(loadKept("helped", now + hour, hour), null);
  assert.equal(loadKept("helped", now - 1, hour), null, "nor longer than an hour ahead");
  for (const bad of [{ code: "x" }, { secret: "A".repeat(64) }, { id: 1 }, { peer: "" }, { until: "9" }, { n: -1 }, { did: 1.5 }, { step: "x" }, { place: "x" }, { vpnOff: 1 }, { tests: [null] }, { tests: {} }]) {
    box.set("speedtest.help.helped", JSON.stringify({ ...k, ...bad }));
    assert.equal(loadKept("helped", now, hour), null, JSON.stringify(bad));
  }
  box.set("speedtest.help.helped", "{");
  assert.equal(loadKept("helped", now, hour), null);
  saveKept("helped", null);
  assert.equal(box.size, 0);
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: () => { throw new Error("SecurityError"); } });
  saveKept("helped", k);
  assert.equal(loadKept("helped", now, hour), null);
});

test("a test on mobile data is told as such, and gives no answer about the Wi-Fi", () => {
  const away = seen(1, "usual", 20, { mobile: true });
  const msg = readMsgs("helped", JSON.stringify([toMsg(away)]))![0] as Msg & { t: "result" };
  assert.deepEqual(fromMsg(msg), away);
  assert.equal("mobile" in toMsg(seen(1, "usual")), false, "older pages don't know it");
  const all = [away, seen(2, "usual", 20), seen(3, "router"), seen(4, "router")];
  assert.match(helpVerdict(all).verdict!.headline, /ran on mobile data/);
  assert.match(helpVerdict(all.map((s) => ({ ...s, mobile: false }))).verdict!.headline, /^Your Wi-Fi loses speed/);
});
test("both sides are told when the site ends it on purpose", () => {
  for (const side of ["helper", "helped"] as const) assert.match(ENDED[side].blocked, /on purpose[\s\S]*doesn't accept connections from your network[\s\S]*didn't drop/);
});

test("an older test that is sent again keeps its place", () => {
  const all = [seen(1, "usual", 20), seen(2, "usual", 20), seen(3, "router")];
  const after = add(all, { ...all[0]!, mobile: true });
  assert.deepEqual(after.map((s) => [s.entry.at, s.mobile === true]), all.map((s, i) => [s.entry.at, i === 0]));
});
