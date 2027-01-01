import assert from "node:assert/strict";
import { test } from "node:test";
import { byName, compare, decode, encode, type Entry, fromHash, load, MAX_ENTRIES, save, settle, toCsv, toHash } from "./record.ts";

const ping = (median: number) => ({ median, min: median - 1, max: median + 9.5, jitter: 0.25, spikes: 1, count: 20 });
const entry = (at: number, download = 94.21, upload = 18.1): Entry => ({
  at, result: { ping: ping(22), download, upload, downloadPing: ping(41), uploadPing: null },
});
const NOW = Date.UTC(2026, 11, 28, 9, 30);
const memory = (initial?: string) => {
  let value = initial ?? null;
  return { getItem: () => value, setItem: (_: string, v: string) => void (value = v) };
};

test("a result survives the trip through a link", () => {
  const hash = toHash(entry(NOW));
  assert.deepEqual(fromHash(hash), entry(NOW));
  assert.match(hash, /^#r=[\w.,]+$/); // nothing that needs escaping
  assert.ok(hash.length < 150);
  assert.equal(fromHash("#other"), undefined);
});

test("a new test reads the same live and shared", () => {
  const live = settle(entry(NOW + 0.4, 119.9961));
  assert.equal(live.result.download, 120);
  assert.deepEqual(fromHash(toHash(live)), live);
});

test("broken or tampered links are refused", () => {
  const good = encode(entry(NOW));
  const swap = (i: number, v: string) => good.split("_").with(i, v).join("_");
  const bad = [
    "", "x", good + "_a_b", good.slice(0, -2), swap(0, "2"), swap(1, "-5"), swap(1, "zzzzzzzzzz"), swap(2, "-1"), swap(2, "1e9"),
    swap(2, "NaN"), swap(2, "Infinity"), swap(2, "99999999"), swap(2, "<img>"), swap(3, ""), swap(4, "n"), swap(4, "1,2,3"),
    swap(4, "22,21,30,1,30,20"), swap(4, "22,21,30,1,0,0"), swap(4, "50,21,30,1,0,20"), swap(5, "x"),
  ];
  for (const b of bad) assert.equal(decode(b), null, b);
  assert.equal(fromHash(`#r=${good}_Kitchen`), null);
});

test("history is stored newest first, capped, and tolerant of damage", () => {
  const store = memory();
  assert.deepEqual(load(store), []);
  save(store, Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => entry(NOW - i)));
  assert.equal(load(store).length, MAX_ENTRIES);
  assert.equal(load(store)[0]!.at, NOW);
  assert.deepEqual(load(memory("not json")), []);
  assert.deepEqual(load(memory('{"a":1}')), []);
  assert.deepEqual(load(memory(JSON.stringify([5, null, "junk", encode(entry(NOW)), encode(entry(NOW))]))), [entry(NOW)]);
  const refuses = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  assert.equal(save(refuses, [entry(NOW)]), false);
});

test("comparison uses the median of earlier tests", () => {
  const history = [entry(5, 100, 20), entry(4, 200, 20), entry(3, 210, 21), entry(2, 5, 19)];
  assert.equal(compare(history[0]!, history), "Download is 50% below your usual 200 Mbps, and upload is about the same as your usual 20.0 Mbps.");
  assert.equal(compare(history[2]!, history), null); // only one test before it
});

test("CSV has one row per test and blanks for missing values", () => {
  const [header, row, end] = toCsv([entry(NOW)]).split("\r\n");
  assert.equal(header!.split(",").length, 21);
  assert.ok(row!.startsWith("2026-12-28T09:30:00.000Z,94.21,18.1,22,0.25,31.5,1,20,41,,A,Good,Good,Fair,,,,,20"));
  assert.equal(end, "");
  // A name mustn't break the file, or run as a formula in a spreadsheet.
  assert.ok(toCsv([{ ...entry(NOW), name: '=1+"a",b' }]).includes(`,"'=1+""a"",b",,,,`));
});

test("names are saved but stay out of links", () => {
  for (const name of ["Kitchen", "Mum's_room, 2 & é%", "🏠".repeat(30)]) {
    const store = memory();
    save(store, [{ ...entry(NOW), name }]);
    assert.equal(load(store)[0]!.name, name);
    assert.equal(toHash(load(store)[0]!), toHash(entry(NOW)));
  }
  assert.equal(decode(encode(entry(NOW)) + "_%E0%A4%A")!.name, undefined, "damaged name");
  assert.equal(settle({ ...entry(NOW), name: `  a \n b${"x".repeat(50)}` }).name!.length, 30);
});

test("names are compared by their typical result", () => {
  const named = (at: number, download: number, name?: string) => ({ ...entry(at, download), ...(name && { name }) });
  const history = [named(9, 500, "Desk"), named(8, 90, "Attic"), named(7, 110, "Attic"), named(6, 400, "Desk"), named(5, 900)];
  assert.deepEqual(byName(history).map((g) => [g.name, g.count, g.download, g.busy]), [["Desk", 2, 450, 41], ["Attic", 2, 100, 41]]);
  assert.deepEqual(byName(history.slice(1, 3)), [], "one name has nothing to compare with");
  // Against its own name once there are two earlier ones, else against everything.
  assert.match(compare(named(10, 100, "Attic"), history)!, /same as your usual 100 Mbps for “Attic”/);
  assert.match(compare(named(10, 100, "Shed"), history)!, /75% below your usual 400 Mbps,/);
});

test("a damaged name can't stop the history from being saved", () => {
  const e = decode("1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_n_n_a\ud800b")!;
  assert.equal(e.name, "a\ufffdb");
  assert.deepEqual(decode(encode(e, true)), e);
});

test("mobile data and the line at home aren't compared", () => {
  const history = [entry(5, 20, 5), entry(4, 300, 40), entry(3, 300, 40), entry(2, 20, 5), entry(1, 20, 5)];
  const mobile = new Set([5, 2, 1]);
  assert.match(compare(history[0]!, history, undefined, undefined, mobile)!, /^Download is about the same as your usual 20\.0 Mbps on mobile data/);
  assert.equal(compare(history[1]!, history, undefined, undefined, mobile), null, "only one before it was at home");
  assert.deepEqual(toCsv(history, new Set(), mobile).trimEnd().split("\r\n").map((l) => l.split(",").at(-1)), ["mobile_data", "yes", "", "", "yes", "yes"]);
});
