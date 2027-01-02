import assert from "node:assert/strict";
import { test } from "node:test";
import { byName, compare, decode, encode, type Entry, fromHash, load, MAX_NAME, save, settle, tidyName, toCsv, toHash } from "../../web/record.ts";

type Ping = Entry["result"]["ping"];
const ping = (median: number): Ping => ({ median, min: median / 2, max: median * 2, jitter: 1, spikes: 0, count: 20 });
const entry = (at: number, download = 100, upload = 20, name?: string): Entry => ({
  at, result: { ping: ping(20), download, upload, downloadPing: ping(40), uploadPing: null }, ...(name !== undefined && { name }),
});
const AT = Date.UTC(2026, 11, 28, 9, 30);
const GOOD = "1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_41,30,80,2,0,60_n";
/** The good link with one of its fields replaced. */
const swap = (field: number, value: string) => GOOD.split("_").with(field, value).join("_");
const refused = (field: number, values: string[]) => {
  assert.ok(decode(GOOD), "the undamaged link must be readable");
  for (const v of values) assert.equal(decode(swap(field, v)), null, `field ${field} = ${JSON.stringify(v)}`);
};

/** Storage that, like a browser's, keeps values apart by key. */
function storage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}
const KEY = "speedtest.history";
const loadText = (text: string) => load(storage({ [KEY]: text }));

/** Same numbers every run (mulberry32). */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T>(xs: readonly T[]) => xs[int(xs.length)]! };
}
type Random = ReturnType<typeof seeded>;
function randomPing(r: Random): Ping {
  const [min, median, max] = [r.next() * 900, r.next() * 900, r.next() * 900].sort((a, b) => a - b) as [number, number, number];
  const count = 1 + r.int(200);
  return { min, median, max, jitter: r.next() * 50, spikes: r.int(count + 1), count };
}
const PIECES = ["_", "%", "%5F", ",", '"', "'", "=", "+", "-", "@", "\r\n", "\t", " ", "\u00a0", "a", "é", "e\u0301", "家", "🏠", "👩‍👧", "\ud800", "\udc00", "\u202e", "<b>", "&", "#r=", "\\", "$&"];
const randomName = (r: Random) => Array.from({ length: r.int(45) }, () => r.pick(PIECES)).join("");
function randomEntry(r: Random): Entry {
  const speed = () => r.next() * 10 ** r.int(6);
  const busy = () => (r.int(3) ? randomPing(r) : null);
  const name = tidyName(randomName(r));
  return {
    at: AT + r.next() * 1e9,
    result: { ping: randomPing(r), download: speed(), upload: speed(), downloadPing: busy(), uploadPing: busy() },
    ...(name && { name }),
  };
}

// Links: each field, damaged.

test("a link's speed must be in plain digits, not ones from other scripts", () => refused(2, ["９４", "٩٤", "9４.2", "94．2"]));
test("a link's speed can't be another way of writing a number", () => refused(3, ["0x10", "+5", ".5", "5.", "1_000", "5e1", "1 8", " 18", "18 "]));
test("a line break after a number spoils the link", () => refused(2, ["94.2\n", "94.2\r", "\n94.2", "94.2\n<b>"]));
test("numbers longer than this site writes are refused", () => refused(3, ["18.123", "0000000018", "18.1.1"]));

test("speeds are accepted up to 1,000,000 Mbps and no further", () => {
  for (const field of [2, 3]) {
    const e = decode(swap(field, "1000000"));
    assert.equal(e?.result[field === 2 ? "download" : "upload"], 1_000_000, `field ${field}`);
    refused(field, ["1000000.01", "1000001"]);
  }
});

test("pings are accepted up to 100 seconds and no further", () => {
  assert.equal(decode(swap(4, "22,21,100000,1,0,20"))?.result.ping.max, 100_000);
  refused(4, ["22,21,100000.01,1,0,20", "22,21,30,100001,0,20"]);
});

test("a typical ping below the lowest one is refused", () => refused(4, ["20,21,30,1,0,20"]));
test("a ping with a value too many or an empty one is refused", () => refused(4, ["22,21,30,1,0,20,5", "22,21,30,1,0,20,", "22,,30,1,0,20", ",,,,,"]));

test("a damaged busy ping spoils the link, rather than reading as not measured", () => {
  for (const field of [5, 6]) refused(field, ["", "N", "nn", "null", "41,30", "41,30,80,2,61,60", "41,30,80,2,0,-60"]);
});

test("only this exact version is read", () => refused(0, ["", "01", "1.0", " 1", "+1", "11", "0"]));
test("a link's time must be written as this site writes it", () => refused(1, ["", "MJQ2K1C0", "mjq2k1c0\n", "mjq2.1c0", " mjq2k1c", "+jq2k1c0", "0000000001"]));

test("the latest time a link can hold still has a date", () => {
  const e = decode(swap(1, "zzzzzzzzz"))!;
  assert.equal(e.at, 36 ** 9 - 1);
  assert.match(toCsv([e]).split("\r\n")[1]!, /^5188-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z,94\.2,/);
});

test("a link cut off anywhere is refused", () => {
  for (let i = 0; i < GOOD.length; i++) assert.equal(fromHash(`#r=${GOOD.slice(0, i)}`), null, `cut after ${i} characters`);
});

test("only an address that starts with a result counts as one", () => {
  for (const h of ["", "#", "#r", "r=" + GOOD, "#R=" + GOOD, "#x#r=" + GOOD, " #r=" + GOOD]) assert.equal(fromHash(h), undefined, h);
  for (const h of ["#r=", "#r=#r=" + GOOD, "#r= " + GOOD, "#r=" + GOOD + "&utm=1"]) assert.equal(fromHash(h), null, h);
});

test("sharing works even if the name could never be put in a link", () => {
  assert.equal(toHash(entry(AT, 100, 20, "\ud800")), toHash(entry(AT)));
});

// Names.

test("a name of only spaces is no name", () => {
  for (const blank of ["", "%20", "%0A%09", "%C2%A0%E3%80%80", "%EF%BB%BF"]) {
    assert.deepEqual(decode(`${GOOD}_${blank}`), decode(GOOD), JSON.stringify(blank));
  }
});

test("every kind of space and line break in a name becomes one plain space", () => {
  for (const s of ["\u00a0", "\u3000", "\u2028", "\u2029", "\ufeff", "\r\n", "\v\f", " \t \n "]) {
    assert.equal(tidyName(`${s}Living${s}room${s}`), "Living room", JSON.stringify(s));
  }
});

test("a name cut at a space doesn't end in one", () => {
  const word = "x".repeat(MAX_NAME - 1);
  assert.equal(tidyName(`${word} kitchen`), word);
});

test("leading spaces don't use up a name's length", () => {
  assert.equal(tidyName(" ".repeat(500) + "y".repeat(MAX_NAME)), "y".repeat(MAX_NAME));
});

test("only broken halves of an emoji are replaced", () => {
  assert.equal(tidyName("\udc00\ud800"), "\ufffd\ufffd");
  assert.equal(tidyName("\ud83c\ud83c\udfe0"), "\ufffd🏠");
  assert.equal(tidyName("👩‍👧"), "👩‍👧");
});

for (const [why, name] of [
  ["zero", "0"], ["percent codes", "100%5F%20_%25"], ["markup", `<img src=x onerror="a">`],
] as const) {
  test(`a name made of ${why} is saved exactly as typed`, () => {
    const store = storage();
    assert.equal(save(store, [entry(AT, 100, 20, name)]), true);
    assert.deepEqual(load(store), [entry(AT, 100, 20, name)]);
  });
}

// Storage.

test("storage that can't even be read counts as an empty history", () => {
  const blocked = { getItem: (): string => { throw new DOMException("denied", "SecurityError"); }, setItem: () => {} };
  assert.deepEqual(load(blocked), []);
});

test("saved data that isn't a list is an empty history", () => {
  for (const text of ["", "null", "5", "true", JSON.stringify(GOOD), JSON.stringify({ 0: GOOD, length: 1 })]) {
    assert.deepEqual(loadText(text), [], text);
  }
});

test("entries of the wrong type are skipped and the good one is kept", () => {
  const junk = [[GOOD], { at: AT, result: entry(AT).result }, 1, 0, true, null, "", {}, []];
  assert.deepEqual(loadText(JSON.stringify([...junk, GOOD, ...junk])), [decode(GOOD)]);
});

test("one time written two ways is one test", () => {
  const es = loadText(JSON.stringify([swap(1, "a"), swap(1, "00a"), swap(1, "b")]));
  assert.deepEqual(es.map((e) => e.at), [11, 10]);
});

test("a test that can't be written leaves the saved history as it was", () => {
  const store = storage();
  save(store, [entry(AT)]);
  const before = store.data.get(KEY);
  assert.equal(save(store, [entry(AT + 1), entry(AT + 2, 100, 20, "\ud800")]), false);
  assert.equal(store.data.get(KEY), before);
});

test("impossible numbers cost only the test that has them", () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, 1e21, Number.MAX_VALUE]) {
    const store = storage();
    save(store, [entry(3), entry(2, bad), entry(1)]);
    assert.deepEqual(load(store).map((e) => e.at), [3, 1], `download ${bad}`);
  }
});

test("history has its own place, and clearing it leaves the rest alone", () => {
  const store = storage({ "speedtest.plan": "mine", [KEY]: JSON.stringify([GOOD]) });
  assert.equal(load(store).length, 1);
  assert.equal(save(store, []), true);
  assert.deepEqual([...store.data], [["speedtest.plan", "mine"], [KEY, "[]"]]);
});

// Finishing a test.

test("a result too strange to save is still shown", () => {
  for (const bad of [NaN, Infinity, 2_000_000]) {
    const e = entry(AT, bad);
    assert.deepEqual(settle(e), e, `download ${bad}`);
  }
});

test("a trickle too small to show is settled as zero", () => {
  const { download, upload } = settle(entry(AT, 0.0049, 1e-9)).result;
  assert.deepEqual([download, upload], [0, 0]);
});

// Comparisons.

test("a history of dead connections gives no comparison", () => {
  assert.ok(!compare(entry(9, 50, 5), [entry(8, 0, 0), entry(7, 0, 0)]));
});

test("a direction that never worked is left out of the comparison", () => {
  assert.equal(compare(entry(9, 50, 30), [entry(8, 0, 20), entry(7, 0, 20)]), "Upload is 50% above your usual 20.0 Mbps.");
  assert.equal(compare(entry(9, 0, 30), [entry(8, 100, 0), entry(7, 100, 0)]), "Download is 100% below your usual 100 Mbps.");
});

test("tests dated later, by a wrong clock, aren't compared with", () => {
  const history = [entry(AT + 2), entry(AT + 1), entry(AT), entry(AT - 1)];
  assert.equal(compare(entry(AT), history), null);
});

test("a name with special characters is quoted as it is in a comparison", () => {
  const name = "$& ${x} “<b>”";
  const usual = (n: string) => `about the same as your usual ${n} Mbps for “${name}”`;
  assert.equal(
    compare(entry(9, 100, 20, name), [entry(8, 100, 20, name), entry(7, 100, 20, name)]),
    `Download is ${usual("100")}, and upload is ${usual("20.0")}.`,
  );
});

test("names that mean something to JavaScript are ordinary names", () => {
  const names = ["__proto__", "constructor", "toString"];
  const groups = byName(names.flatMap((n, i) => [entry(i * 2 + 1, 300 - i * 100, 20, n), entry(i * 2 + 2, 300 - i * 100, 20, n)]));
  assert.deepEqual(groups.map((g) => [g.name, g.count, g.download]), [["__proto__", 2, 300], ["constructor", 2, 200], ["toString", 2, 100]]);
});

test("a busy ping of zero is a measurement, not a gap", () => {
  const zero = (name: string): Entry => ({ at: AT, name, result: { ...entry(AT).result, ping: ping(0), downloadPing: ping(0) } });
  const none: Entry = { at: AT, name: "B", result: { ...entry(AT).result, downloadPing: null } };
  assert.deepEqual(byName([zero("A"), none]).map((g) => [g.name, g.busy]), [["A", 0], ["B", null]]);
  assert.deepEqual(toCsv([zero("A")]).split("\r\n")[1]!.split(",").slice(3, 11), ["0", "1", "0", "0", "20", "0", "", "A+"]);
});

// The spreadsheet.

test("no name can start a formula in a spreadsheet", () => {
  for (const c of "=+-@") {
    assert.ok(toCsv([entry(AT, 100, 20, `${c}cmd|' /C calc'!A0`)]).includes(`,"'${c}cmd|' /C calc'!A0",,,,`), c);
  }
  assert.ok(toCsv([entry(AT, 100, 20, "a=b")]).includes(`,"a=b",,,,`), "one in the middle is harmless");
});

/** Reads CSV as RFC 4180 describes it. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]];
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n)/y;
  while (cell.lastIndex < text.length) {
    const at = cell.lastIndex;
    const m = cell.exec(text);
    assert.ok(m, `not CSV from character ${at}: ${JSON.stringify(text.slice(at, at + 60))}`);
    rows.at(-1)!.push(m[1]?.replaceAll('""', '"') ?? m[2]!);
    if (m[3] !== ",") rows.push([]);
  }
  return rows.slice(0, -1);
}

test("any names at all leave a spreadsheet with its rows and columns in place", () => {
  const r = seeded(1);
  // Not tidied, so line breaks are in there too.
  const es = Array.from({ length: 400 }, (_, i) => entry(AT + i, 100, 20, randomName(r)));
  const rows = parseCsv(toCsv(es, new Set(es.map((e) => e.at)))).slice(1);
  assert.equal(rows.length, es.length);
  rows.forEach((row, i) => {
    const name = es[i]!.name!;
    // A mark before each formula, also one that only starts where a spreadsheet splits at semicolons.
    const want = [21, name.replace(/(^|[;,\t]"*)(?=[=+\-@])/g, "$1'"), "yes"];
    assert.deepEqual([row.length, row[14], row[15]], want, `name ${JSON.stringify(name)}`);
  });
});

// Promises that hold for any input.

test("any finished test reads the same live, saved and shared", () => {
  const r = seeded(2);
  for (let i = 0; i < 500; i++) {
    const e = randomEntry(r);
    const live = settle(e);
    const input = JSON.stringify(e);
    const store = storage();
    assert.equal(save(store, [live]), true, input);
    assert.deepEqual(load(store), [live], input);
    const { name, ...unnamed } = live;
    assert.equal(name, e.name, input);
    const hash = toHash(live);
    assert.match(hash, /^#r=[\w.,]+$/, input);
    assert.deepEqual(fromHash(hash), unnamed, input);
    for (const key of ["download", "upload"] as const) {
      assert.ok(Math.abs(live.result[key] - e.result[key]) < 0.00501, `${key} moved too far: ${input}`);
    }
  }
});

test("a randomly damaged link is either refused or makes sense", () => {
  const r = seeded(3);
  const chars = [..."0123456789.,_-n%eE \n٣z"];
  let accepted = 0;
  for (let i = 0; i < 5000; i++) {
    const text = [...GOOD];
    for (let n = 1 + r.int(3); n > 0; n--) text.splice(r.int(text.length), r.int(3), ...(r.int(3) ? [r.pick(chars)] : []));
    const link = text.join("");
    const e = decode(link);
    if (!e) continue;
    accepted++;
    const { ping: idle, downloadPing, uploadPing, download, upload } = e.result;
    assert.ok(Number.isSafeInteger(e.at) && e.at >= 0, link);
    for (const v of [download, upload]) assert.ok(v >= 0 && v <= 1_000_000, link);
    for (const p of [idle, downloadPing, uploadPing]) {
      if (!p) continue;
      assert.ok(Object.values(p).every((v) => v >= 0 && v <= 100_000), link);
      assert.ok(p.min <= p.median && p.median <= p.max && p.spikes <= p.count && p.count >= 1, link);
    }
    assert.deepEqual(decode(encode(e, true)), e, `changes when saved again: ${link}`);
  }
  assert.ok(accepted > 100 && accepted < 4900, `${accepted} accepted: the damage is too mild or too harsh to test anything`);
});

test("any saved list loads newest first with no time twice", () => {
  const r = seeded(4);
  for (let i = 0; i < 100; i++) {
    const times = Array.from({ length: r.int(40) }, () => r.int(60));
    const saved = times.flatMap((t) => [encode(entry(t)), r.pick(["junk", null, 7, GOOD.slice(3)])]);
    const want = [...new Set(times)].sort((a, b) => b - a);
    assert.deepEqual(loadText(JSON.stringify(saved)).map((e) => e.at), want, JSON.stringify(times));
  }
});

test("any name, once tidied, stays as it is and can be saved", () => {
  const r = seeded(5);
  for (let i = 0; i < 2000; i++) {
    const raw = randomName(r);
    const name = tidyName(raw);
    const input = JSON.stringify(raw);
    assert.equal(tidyName(name), name, input);
    assert.ok([...name].length <= MAX_NAME && name.isWellFormed() && !/^\s|\s$|\s\s|[^\S ]/.test(name), input);
    assert.equal(decode(encode(entry(AT, 1, 1, name), true))?.name ?? "", name, input);
  }
});

test("any comparison is a sentence with real numbers in it", () => {
  const r = seeded(6);
  const speeds = [0, 0, 0.01, 0.5, 30, 940, 1_000_000];
  const part = String.raw`(?:about the same as|[1-9]\d+% (?:above|below)) your usual [\d,]+(?:\.\d+)? Mbps`;
  const sentence = new RegExp(`^(?:Download is ${part}(?:, and upload is ${part})?|Upload is ${part})\\.$`);
  let compared = 0;
  for (let i = 0; i < 1000; i++) {
    const [now, ...history] = Array.from({ length: 3 + r.int(4) }, (_, k) => entry(100 - k, r.pick(speeds), r.pick(speeds)));
    const text = compare(now!, history);
    if (!text) continue;
    compared++;
    assert.match(text, sentence, JSON.stringify([now, ...history].map((e) => [e!.result.download, e!.result.upload])));
  }
  assert.ok(compared > 500, `only ${compared} compared`);
});
