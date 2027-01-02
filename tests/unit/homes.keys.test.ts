// The page's side of the homes protocol: keys, sealed data and what may be believed.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { changeHomes, finderText, fromLink, getResults, type Home, HomeError, HOMES_KEY, homesNews, loadHomes, look, moodOf, type Mood, nameOf, readKey, readName, readState, secrets, setPush, showKey, tidyHomeName, toLink, updateHome, unseal, type View, deleteHome, fromBase64 } from "../../web/homes.ts";

const KEY = "00041061050R3GG28A1C60T3GF"; // from the comment in server/homes.go
const SEAL = "7cd2ca6037246c6832c6cc00172e8c9ead556a523981e96e327b412464ac67ce";
const sha = (hex: string) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const bytes = (s: string) => new Uint8Array(new TextEncoder().encode(s));
const pad = (v: unknown) => bytes(JSON.stringify(v).padEnd(1024));

async function sealed(id: string, kind: string, version: number, plain: Uint8Array<ArrayBuffer>, iv = webcrypto.getRandomValues(new Uint8Array(12))) {
  const key = await crypto.subtle.importKey("raw", Buffer.from(SEAL, "hex"), "AES-GCM", false, ["encrypt"]);
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes(`speedtest home 1 ${id} ${kind} ${version}`) }, key, plain);
  return new Uint8Array([...iv, ...new Uint8Array(out)]);
}

test("the vectors of the protocol", async () => {
  const s = await secrets(KEY);
  assert.equal(s.id, "aff43d5e1504c65c6208b6c686c9eab6");
  assert.equal(s.remove, "3d57738b81cd8bcea8b0b3d16a927308ca44646eda78461127d16135c7077c98");
  assert.equal(s.read, "1d68b2994a69afcb8e52fd85146977c85dba64064f5a3053dde4c974ad99ba2f");
  assert.equal(sha(s.remove), "80d088700de06acea85f5144bc8894469e6f3c0df4f86a40acb88715282a6079");
  assert.equal(sha(s.read), "a93a9257d3be4bc7a689e5914ccaaea8e8ede62aa9362bdf664bf58010e42edf");
  const box = await sealed(s.id, "name", 7, pad({ name: "Cabin" }), new Uint8Array([...Array(12).keys()].map((i) => i + 16)));
  assert.equal(createHash("sha256").update(box).digest("hex"), "d7522fa67b5dfad87147243adc93efdecf444c30f12a7ab92bbc117d42d3d310");
  assert.equal(readName(await unseal(s, "name", 7, box)), "Cabin");
  // Another kind, version or home, and any changed byte, don't open.
  await assert.rejects(unseal(s, "state", 7, box));
  await assert.rejects(unseal(s, "name", 8, box));
  await assert.rejects(unseal({ ...s, id: "0".repeat(32) }, "name", 7, box));
  for (const i of [0, 12, box.length - 1]) await assert.rejects(unseal(s, "name", 7, box.map((b, n) => (n === i ? b ^ 1 : b))));
  await assert.rejects(unseal(s, "name", 7, new Uint8Array(3)));
});

test("reads a key as people type it", () => {
  const link = toLink("https://speed.example/", KEY);
  assert.equal(link, `https://speed.example/#home=${KEY}`);
  for (const typed of [KEY, link, ` ${link}\n`, KEY.toLowerCase(), showKey(KEY), showKey(KEY).replaceAll("-", " "), KEY.replaceAll("0", "o").replaceAll("1", "l")]) assert.equal(readKey(typed), KEY, typed);
  for (const bad of ["", "ABC", `${KEY}0`, KEY.slice(1), `8${KEY.slice(1)}`, `U${KEY.slice(1)}`, "<img src=x>", `#home=${KEY}&x=1`, "é".repeat(26)]) assert.equal(readKey(bad), null, bad);
  assert.equal(fromLink("#r=abc"), undefined);
  assert.equal(fromLink(""), undefined);
  assert.equal(fromLink("#home="), null);
  assert.equal(fromLink(`#home=${KEY}`), KEY);
});

test("a state that isn't one is never taken for good news", () => {
  const good = { at: 1000, open: [{ start: 5, fault: "line" }], results: 7, made: 900 };
  assert.deepEqual(readState(pad(good)), good);
  assert.deepEqual(readState(pad({ at: 1, open: [] })), { at: 1, open: [], results: 0, made: 0 });
  assert.deepEqual(readState(pad({ ...good, extra: "<b>", results: "7", made: -1 })), { ...good, results: 0, made: 0 });
  for (const bad of [null, 5, [], {}, { at: 1 }, { at: "1", open: [] }, { at: 0, open: [] }, { at: 1e300, open: [] }, { at: 1, open: {} }, { at: 1, open: [null] }, { at: 1, open: [{ start: 5, fault: "toString" }] }, { at: 1, open: [{ start: 5, fault: "new" }] }, { at: 1, open: [{ fault: "line" }] }, { at: 1, open: Array(6).fill({ start: 5, fault: "line" }) }])
    assert.equal(readState(pad(bad)), null, JSON.stringify(bad));
  assert.equal(readState(bytes("{")), null);
  // The finder's version is only a date, and never a reason to drop the state.
  assert.deepEqual(readState(pad({ ...good, finder: "2027-03-04" })), { ...good, finder: "2027-03-04" });
  for (const odd of ["", "March", "2027-13-04", "2027-03-04<b>", "0001-01-01", 20270304, null, ["2027-03-04"]]) assert.deepEqual(readState(pad({ ...good, finder: odd })), good, JSON.stringify(odd));
  const month = new Date(2027, 2, 15).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  for (const finder of ["2027-03-01", "2027-03-31"]) assert.equal(finderText({ ...good, open: [], finder }), `The finder there is from ${month}.`); // in every time zone
  assert.match(finderText({ ...good, open: [] }), /doesn't say which version it is/);
  assert.equal(readName(pad({ name: "  My\n\u202e cabin  " })), "My cabin");
  for (const bad of [null, 5, {}, { name: 5 }, { name: ["x"] }]) assert.equal(readName(pad(bad)), "");
  assert.equal([...tidyHomeName("😀".repeat(50))].length, 40);
});

function memory(first?: string) {
  const m = new Map(first === undefined ? [] : [[HOMES_KEY, first]]);
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
test("keeps homes, whatever the storage holds", () => {
  for (const bad of ["", "{", "null", "5", "{}", "[null,5,\"x\",{},{\"key\":5},{\"key\":\"short\"}]"]) assert.deepEqual(loadHomes(memory(bad)), [], bad);
  const odd = loadHomes(memory(JSON.stringify([{ key: KEY, name: 5, given: " Cabin ", seen: { state: "9", name: 3, results: 1.5, x: 4 }, push: "javascript:1", extra: 1 }, { key: KEY, name: "twice", seen: {} }])));
  assert.equal(odd.length, 1);
  const s = memory();
  changeHomes(s, (all) => [...all, { key: KEY, given: "Cabin", seen: { state: 5 } }]);
  // Versions never go down, also not from another tab that was slower.
  changeHomes(s, (all) => updateHome(all, KEY, { seen: { state: 3, name: 2 }, push: "https://x/" }));
  assert.deepEqual(loadHomes(s), [{ key: KEY, given: "Cabin", seen: { state: 5, name: 2 }, push: "https://x/" }]);
  changeHomes(s, (all) => updateHome(all, KEY, { name: "Mum", push: "" }));
  assert.deepEqual(loadHomes(s), [{ key: KEY, name: "Mum", given: "Cabin", seen: { state: 5, name: 2 } }]);
  assert.equal(nameOf(loadHomes(s)[0]!), "Mum");
  changeHomes(s, () => []);
  assert.equal(s.m.size, 0);
});

const T = new Date(2026, 11, 30, 19, 2).getTime();
const NOW = T + 30 * 60_000;
const view = (more: Partial<View> = {}): View => ({ heard: NOW, silent: false, state: { at: NOW, open: [], results: 5, made: NOW - 60_000 }, name: "", results: null, away: null, push: "", older: [], damaged: [], seen: {}, ...more });
const at = (h: number) => new Date(h).toLocaleTimeString(undefined, { timeStyle: "short" });

test("says how a home is, and never calls the unknown fine", () => {
  const open = (fault: string, more = {}) => view({ state: { at: NOW, open: [{ start: T, fault: fault as "line", ...more }], results: 0, made: NOW } });
  const say = (v: View) => { const m = moodOf(v, NOW); return [m.tone, m.text]; };
  assert.deepEqual(say(view()), ["fine", "Online"]);
  assert.deepEqual(say(open("line")), ["trouble", `Problem at the provider since ${at(T)}`]);
  assert.deepEqual(say(open("home")), ["trouble", `Problem at home since ${at(T)}`]);
  assert.deepEqual(say(open("unclear")), ["trouble", `Problem since ${at(T)}, unclear where`]);
  assert.deepEqual(say(open("outside", { vpn: true })), ["trouble", `Problem since ${at(T)}`]);
  assert.equal(say(open("dns"))[0], "trouble");
  assert.deepEqual(say(view({ state: { at: NOW, open: [], results: 0, made: 0 } })), ["fine", "Online, no results yet"]);
  assert.deepEqual(say(view({ state: { at: NOW, open: [], results: 5, made: NOW - 4 * 3_600_000 } })), ["fine", `Online, last results from ${at(NOW - 4 * 3_600_000)}`]);
  const silent = moodOf(view({ silent: true, heard: T }), NOW);
  assert.deepEqual([silent.tone, silent.text], ["trouble", `Not heard from since ${at(T)}`]);
  const odd: Partial<View>[] = [{ silent: null }, { heard: NOW - 3 * 86_400_000, state: { at: NOW - 3 * 86_400_000, open: [], results: 0, made: 0 } }, { state: null }, { state: null, damaged: ["state"] }, { older: ["state"] }, { state: { at: NOW - 86_400_000, open: [], results: 0, made: 0 } }, { state: { at: NOW + 86_400_000, open: [], results: 0, made: 0 } }];
  for (const o of odd) assert.equal(moodOf(view(o), NOW).tone, "unknown", JSON.stringify(o));
  const all: Mood[] = [silent, ...odd.map((o) => moodOf(view(o), NOW))];
  for (const m of all) assert.doesNotMatch(m.text + m.note, /outage|power cut/i);
  assert.match(homesNews([]), /anywhere/);
  assert.equal(homesNews([{ name: "A", mood: null }]), "Looking…");
  assert.equal(homesNews([{ name: "A", mood: moodOf(view(), NOW) }, { name: "B", mood: silent }]), `B: Not heard from since ${at(T)}`);
  assert.equal(homesNews([{ name: "A", mood: moodOf(view(), NOW) }, { name: "B", mood: null }]), "Looking…");
  assert.equal(homesNews([{ name: "A", mood: moodOf(view(), NOW) }, { name: "B", mood: moodOf(view(), NOW) }]), "All 2 are online");
});

test("what the site answers is checked, and older parts are noticed", async (t) => {
  const s = await secrets(KEY);
  const box = async (kind: string, version: number, v: unknown) => ({ version, data: Buffer.from(await sealed(s.id, kind, version, pad(v))).toString("base64") });
  let answer: () => Response = () => Response.json({});
  const asked: [string, RequestInit][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => { asked.push([url, init]); return answer(); });
  const state = await box("state", 50, { at: T, open: [], results: 9 });
  const base = { now: T, made: T, heard: T, silent: false, away: [T, T + 5], push: "", state, name: await box("name", 3, { name: "Cabin" }), results: { version: 9, size: 100 } };
  answer = () => Response.json(base);
  const v = await look(s, {});
  assert.deepEqual([v.name, v.state!.results, v.older, v.damaged, v.seen, v.away], ["Cabin", 9, [], [], { state: 50, name: 3 }, [T, T + 5]]);
  assert.equal(asked[0]![0], "/api/home"); // no number, no secret
  assert.equal(new Headers(asked[0]![1].headers).get("X-Home-Read"), s.read);
  assert.equal(new Headers(asked[0]![1].headers).get("X-Home-Write"), null);
  assert.deepEqual((await look(s, { state: 51, name: 3, results: 9 })).older, ["state"]);
  assert.deepEqual((await look(s, { results: 10 })).older, ["results"]);
  answer = () => Response.json({ ...base, state: null, results: { version: 8, size: 5 } });
  assert.deepEqual((await look(s, { state: 50, results: 9 })).older, ["state", "results"]);
  // An old one under a new number, another part, or nonsense.
  for (const bad of [{ ...state, version: 60 }, { ...base.name }, { version: 50, data: "?" }, { version: "50", data: state.data }, { version: 50 }]) {
    answer = () => Response.json({ ...base, state: bad });
    const got = await look(s, {});
    assert.deepEqual([got.damaged, got.state], [["state"], null], JSON.stringify(bad).slice(0, 60));
    assert.equal(moodOf(got).tone, "unknown");
  }
  for (const bad of [{}, null, { ...base, heard: "x" }, { ...base, silent: "no" }, { ...base, silent: undefined }]) {
    answer = () => Response.json(bad);
    await assert.rejects(look(s, {}), (e: HomeError) => e.why === "unreachable");
  }
  for (const [status, why] of [[404, "gone"], [429, "busy"], [503, "unreachable"], [403, "unreachable"]] as const) {
    answer = () => new Response("no such home\n", { status });
    await assert.rejects(look(s, {}), (e: HomeError) => e.why === why);
  }
  answer = () => { throw new TypeError("offline"); };
  await assert.rejects(look(s, {}), (e: HomeError) => e.why === "unreachable");
  answer = () => new Response(null, { status: 204 });
  await deleteHome(s);
  assert.equal(new Headers(asked.at(-1)![1].headers).get("X-Home-Delete"), s.remove);
  answer = () => new Response("", { status: 409 });
  assert.equal(await setPush(s, "https://x/", true), "full");

  const file = JSON.stringify({ app: "speedtest-finder", version: 1, id: "ABC", made: T, outages: [], hours: [{ at: T, watched: 3_600_000, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12 }] });
  const results = async (plain: Uint8Array<ArrayBuffer>, version = 9) => { const b = await sealed(s.id, "results", 9, plain); answer = () => new Response(b, { headers: { "X-Home-Version": String(version) } }); return getResults(s); };
  assert.equal((await results(new Uint8Array(gzipSync(file))))!.found!.id, "ABC");
  assert.equal((await results(new Uint8Array(gzipSync(file)), 10))!.found, null);
  assert.equal((await results(bytes(file)))!.found, null);
  assert.equal((await results(new Uint8Array(gzipSync(Buffer.alloc(60_000_000)))))!.found, null); // tiny, but enormous when unpacked
  answer = () => new Response("no results yet\n", { status: 404 });
  assert.equal(await getResults(s), null);
  assert.deepEqual([...fromBase64("-_8")], [251, 255]);
});

test("results older than what was announced don't count as read", async (t) => {
  const s = await secrets(KEY);
  t.mock.method(globalThis, "fetch", async () => new Response(await sealed(s.id, "results", 5, bytes("x")), { headers: { "X-Home-Version": "5" } }));
  assert.deepEqual(await getResults(s, 10), { version: 5, found: null });
});
