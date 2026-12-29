import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { qr } from "../../web/qr.ts";

// An independent reader, written from the tables in ISO/IEC 18004. It shares nothing with
// web/qr.ts, and it is strict: a camera forgives damage, this refuses the first wrong square.

type Grid = boolean[][];
interface Read { version: number; mask: number; text: string; count: number; filler: number[] }

/** Level M, by version: [error correction bytes per block, data bytes of every block in order]. */
const BLOCKS: [number, number[]][] = [
  [0, []], [10, [16]], [16, [28]], [26, [44]], [18, [32, 32]], [24, [43, 43]], [16, [27, 27, 27, 27]],
  [18, [31, 31, 31, 31]], [22, [38, 38, 39, 39]], [22, [36, 36, 36, 37, 37]], [26, [43, 43, 43, 43, 44]],
];
const CENTRES = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
/** The 15 format bits of level M, most significant first, by mask. */
const FORMATS = [
  "101010000010010", "101000100100101", "101111001111100", "101101101001011",
  "100010111111001", "100000011001110", "100111110010111", "100101010100000",
];
const VERSIONS: Record<number, string> = {
  7: "000111110010010100", 8: "001000010110111100", 9: "001001101010011001", 10: "001010010011010011",
};
const FINDER = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
const ALIGN = ["11111", "10001", "10101", "10001", "11111"];
/** The masks by row and column, as the standard words them. */
const COVERS: ((row: number, col: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => ((r >> 1) + Math.trunc(c / 3)) % 2 === 0,
  (r, c) => (r * c) % 6 === 0,
  (r, c) => (r * c) % 6 < 3,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

const EXP: number[] = [];
const LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x = x * 2 > 255 ? (x * 2) ^ 285 : x * 2;
}

/** The squares that carry no data, and what each must be ("?" where the format goes). */
function furniture(version: number): Map<string, string> {
  const size = 17 + 4 * version;
  const at = new Map<string, string>();
  const put = (row: number, col: number, v: string) => at.set(`${row},${col}`, v);
  for (let i = 8; i < size - 8; i++) for (const [r, c] of [[6, i], [i, 6]]) put(r!, c!, i % 2 ? "0" : "1");
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]] as const)
    for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) {
      const [row, col] = [top + r, left + c];
      if (row >= 0 && col >= 0 && row < size && col < size) put(row, col, FINDER[r]?.[c] ?? "0");
    }
  const centres = CENTRES[version]!;
  const last = centres.at(-1);
  for (const r of centres) for (const c of centres) {
    if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) put(r - 2 + y, c - 2 + x, ALIGN[y]![x]!);
  }
  const info = VERSIONS[version];
  if (info) for (let i = 0; i < 18; i++) {
    const [a, b] = [size - 11 + (i % 3), Math.trunc(i / 3)];
    put(a, b, info[17 - i]!);
    put(b, a, info[17 - i]!);
  }
  for (const [r, c] of [...formatPlaces(size)[0]!, ...formatPlaces(size)[1]!]) put(r, c, "?");
  put(size - 8, 8, "1");
  return at;
}

/** Where the two copies of the format are, most significant bit first, as [row, column]. */
function formatPlaces(size: number): [number, number][][] {
  const near: [number, number][] = [0, 1, 2, 3, 4, 5, 7, 8].map((c) => [8, c]);
  for (const r of [7, 5, 4, 3, 2, 1, 0]) near.push([r, 8]);
  const far: [number, number][] = [];
  for (let i = 1; i <= 7; i++) far.push([size - i, 8]);
  for (let i = 8; i >= 1; i--) far.push([8, size - i]);
  return [near, far];
}

function read(grid: Grid | null, about: string): Read {
  assert.ok(grid, `${about}: no code was drawn`);
  const size = grid.length;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 10, `${about}: ${size} rows is no version from 1 to 10`);
  grid.forEach((row, r) => assert.equal(row.length, size, `${about}: length of row ${r}`));
  const taken = furniture(version);
  for (const [place, want] of taken) {
    const [r, c] = place.split(",").map(Number) as [number, number];
    if (want !== "?") assert.equal(grid[r]![c], want === "1", `${about}: fixed square at row,column ${place}`);
  }
  const [near, far] = formatPlaces(size).map((places) => places.map(([r, c]) => (grid[r]![c] ? "1" : "0")).join(""));
  assert.equal(far, near, `${about}: the two copies of the format`);
  const mask = FORMATS.indexOf(near!);
  assert.notEqual(mask, -1, `${about}: ${near} is not a level M format`);

  // Up the first pair of columns, down the next, never using the timing column.
  let bits = "";
  const pairs = [];
  for (let c = size - 1; c > 6; c -= 2) pairs.push(c);
  pairs.push(5, 3, 1);
  pairs.forEach((right, n) => {
    for (let step = 0; step < size; step++) for (const c of [right, right - 1]) {
      const r = n % 2 ? step : size - 1 - step;
      if (!taken.has(`${r},${c}`)) bits += grid[r]![c] !== COVERS[mask]!(r, c) ? "1" : "0";
    }
  });
  const bytes = (bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2));
  assert.match(bits.slice(bytes.length * 8), /^0*$/, `${about}: spare bits`);

  // Deal the bytes back to their blocks, and check each against its error correction.
  const [ecc, sizes] = BLOCKS[version]!;
  assert.equal(bytes.length, sizes.reduce((a, b) => a + b + ecc, 0), `${about}: bytes in the code`);
  const blocks: number[][] = sizes.map(() => []);
  let at = 0;
  for (let i = 0; i < Math.max(...sizes); i++) sizes.forEach((n, b) => { if (i < n) blocks[b]!.push(bytes[at++]!); });
  for (let i = 0; i < ecc; i++) sizes.forEach((_, b) => blocks[b]!.push(bytes[at++]!));
  blocks.forEach((block, b) => {
    for (let power = 0; power < ecc; power++) {
      const sum = block.reduce((acc, byte) => (acc ? EXP[(LOG[acc]! + power) % 255]! : 0) ^ byte, 0);
      assert.equal(sum, 0, `${about}: error correction of block ${b}, check ${power}`);
    }
  });

  const stream = blocks.flatMap((block, b) => block.slice(0, sizes[b])).map((b) => b.toString(2).padStart(8, "0")).join("");
  assert.equal(stream.slice(0, 4), "0100", `${about}: mode`);
  const start = version < 10 ? 12 : 20;
  const count = parseInt(stream.slice(4, start), 2);
  const end = start + count * 8;
  assert.ok(end + 4 <= stream.length, `${about}: says ${count} bytes, more than fit`);
  assert.equal(stream.slice(end, end + 4), "0000", `${about}: end mark`);
  const all = stream.slice(start, end).match(/.{8}/g) ?? [];
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(all, (b) => parseInt(b, 2)));
  return { version, mask, text, count, filler: (stream.slice(end + 4).match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)) };
}

/** How hard a finished code is to read, by the four rules of the standard. */
function score(grid: Grid): number {
  const size = grid.length;
  const rows = grid.map((row) => row.map(Number).join(""));
  const cols = rows.map((_, c) => rows.map((row) => row[c]).join(""));
  let total = 0;
  for (const line of [...rows, ...cols]) {
    let run = 0;
    for (let i = 0; i < size; i++) {
      run = i && line[i] === line[i - 1] ? run + 1 : 1;
      total += run === 5 ? 3 : run > 5 ? 1 : 0;
      if (["10111010000", "00001011101"].includes(line.slice(i, i + 11))) total += 40;
    }
  }
  for (let r = 1; r < size; r++) for (let c = 1; c < size; c++)
    if (new Set([rows[r]![c], rows[r - 1]![c], rows[r]![c - 1], rows[r - 1]![c - 1]]).size === 1) total += 3;
  const share = (rows.join("").replaceAll("0", "").length * 100) / size ** 2;
  return total + 10 * Math.trunc(Math.abs(share - 50) / 5);
}

/** The same code laid under another mask. */
function under(grid: Grid, from: number, to: number): Grid {
  const taken = furniture((grid.length - 17) / 4);
  const next = grid.map((row, r) => row.map((d, c) => (taken.has(`${r},${c}`) || COVERS[from]!(r, c) === COVERS[to]!(r, c) ? d : !d)));
  for (const places of formatPlaces(grid.length)) places.forEach(([r, c], i) => (next[r]![c] = FORMATS[to]![i] === "1"));
  return next;
}

const show = (grid: Grid | null) => grid && grid.map((row) => row.map((d) => (d ? "#" : ".")).join("")).join("\n");
/** Text in which every stretch differs, so bytes that change places are noticed. */
const counted = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 37 + Math.floor(i / 94)) % 94))).join("");
/** The most bytes that fit, by version, from the capacity table of the standard. */
const MOST = [0, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213];

// ---- Order inside one code

for (let v = 1; v <= 10; v++)
  test(`version ${v}, full to the last byte, gives every byte back in its place`, () => {
    const text = counted(MOST[v]!);
    const got = read(qr(text), `${MOST[v]} bytes`);
    assert.deepEqual([got.version, got.count, got.text, got.filler], [v, MOST[v], text, []]);
  });

for (const [v, next] of [[1, 2], [6, 7], [9, 10], [10, null]] as const)
  test(`a last letter of two bytes that no longer fits version ${v} ${next ? `moves to version ${next}` : "gives no code"}`, () => {
    // As many characters as the version has room for, but one byte more.
    const text = counted(MOST[v]! - 1) + "é";
    const grid = qr(text);
    if (next === null) return assert.equal(grid, null);
    const got = read(grid, `${MOST[v]! + 1} bytes`);
    assert.deepEqual([got.version, got.count, got.text], [next, MOST[v]! + 1, text]);
  });

for (const [what, length, filler] of [
  ["one free byte is filled with EC", 25, [0xec]],
  ["three free bytes are filled with EC, 11, EC", 23, [0xec, 0x11, 0xec]],
  ["no text at all is still a code, all filler", 0, [0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11]],
  ["filler after the longer length field of version 10 also starts with EC", 209, [0xec, 0x11, 0xec, 0x11]],
] as const)
  test(what, () => {
    const got = read(qr(counted(length)), `${length} bytes`);
    assert.deepEqual([got.text, got.filler], [counted(length), [...filler]]);
  });

/** For each mask, a text for which it alone scores best, found by trying many. */
const PICKS: [number, string][] = [
  [0, "https://speed.example/#115"], [1, "speed test 48"], [2, "https://speed.example/#0"], [3, "speed test 16"],
  [4, "https://speed.example/#6"], [5, "https://speed.example/#31"], [6, "https://speed.example/#5"], [7, "speed test 128"],
];
for (const [mask, text] of PICKS)
  test(`mask ${mask} is laid over a text that reads best with it`, () => {
    const grid = qr(text)!;
    const got = read(grid, text);
    assert.equal(got.text, text);
    const scores = FORMATS.map((_, m) => score(under(grid, got.mask, m)));
    assert.equal(scores.indexOf(Math.min(...scores)), mask, `${text}: the scores are ${scores}`);
    assert.equal(got.mask, mask, `${text}: the scores are ${scores}`);
  });

// ---- Text whose order or halves matter

for (const [what, text] of [
  ["an accent sent after its letter is not merged with it", "Cafe\u0301 / Caf\u00e9"],
  ["right-to-left text keeps the order in which it was typed", "\u202bמהירות 940 Mbps\u202c ← עכשיו"],
  ["a byte order mark and zero bytes at both ends survive", "\ufeff\0speed\0\0"],
  ["line ends stay as they were, in order", "\r\n940\n\r12\r\r\n"],
] as const)
  test(what, () => assert.equal(read(qr(text), JSON.stringify(text)).text, text));

test("text cut in the middle of an emoji still gives a code, and the whole one after it is intact", () => {
  const whole = "Line 📶";
  assert.equal(read(qr(whole.slice(0, -1)), "cut").text, "Line \ufffd");
  assert.equal(read(qr(whole), "whole").text, whole);
  assert.equal(read(qr(whole.slice(-1) + " end"), "tail").text, "\ufffd end");
});

// ---- Twice, out of order, at once

test("the same text gives the same code after codes of every other size", () => {
  const order = [10, 1, 7, 2, 9, 4, 3, 8, 6, 5];
  const first = order.map((v) => show(qr(counted(MOST[v]!))));
  const again = [...order].reverse().map((v) => show(qr(counted(MOST[v]!)))).reverse();
  order.forEach((v, i) => assert.equal(again[i], first[i], `version ${v} the second time`));
});

test("two texts of one length in turn never show each other's code", () => {
  const [a, b] = ["speed.example/#k=AAAA1111", "speed.example/#k=BBBB2222"];
  for (const [i, text] of [a, b, b, a, b, a].entries()) assert.equal(read(qr(text), `call ${i}`).text, text, `call ${i}`);
});

test("painting over a code that was handed out does not spoil the next one", () => {
  const text = "https://speed.example/#again";
  const first = qr(text)!;
  const before = show(first);
  for (const row of first) row.fill(true);
  first.length = 3;
  assert.equal(show(qr(text)), before);
});

test("a code already on the page stays as it is while others are drawn", () => {
  const kept = qr(counted(100))!;
  const before = show(kept);
  for (const n of [100, 99, 101, 213, 214, 0]) qr("z".repeat(n));
  assert.equal(show(kept), before);
});

test("each row can be changed alone", () => {
  const grid = qr("rows")!;
  const before = grid.map((row) => [...row]);
  grid[0]!.fill(false);
  grid.slice(1).forEach((row, i) => assert.deepEqual(row, before[i + 1], `row ${i + 1} changed with row 0`));
});

test("text that is too long, tried again and again, does not stop the shorter one after it", () => {
  for (const n of [214, 5000, 214]) assert.equal(qr("x".repeat(n)), null, `${n} bytes`);
  const got = read(qr(counted(213)), "213 bytes after too many");
  assert.deepEqual([got.version, got.text], [10, counted(213)]);
});

test("typing a link and deleting it again shows the right code at every letter", () => {
  const link = "https://speed.example/#r=42.7,18.3&t=2026-10-25T02:30";
  const typed: (string | null)[] = [];
  let version = 1;
  for (let n = 0; n <= link.length; n++) {
    const grid = qr(link.slice(0, n));
    const got = read(grid, `${n} letters`);
    assert.equal(got.text, link.slice(0, n), `${n} letters`);
    assert.ok(got.version >= version, `${n} letters: the code shrank from version ${version} to ${got.version}`);
    version = got.version;
    typed.push(show(grid));
  }
  for (let n = link.length; n >= 0; n--) assert.equal(show(qr(link.slice(0, n))), typed[n], `back at ${n} letters`);
});

// ---- Reload, clocks and failure

test("a page that has just loaded draws the same code as one that has drawn many", async () => {
  const text = counted(190);
  const warm = show(qr(text));
  const url = new URL("../../web/qr.ts?reloaded", import.meta.url).href;
  const fresh = ((await import(url)) as { qr: typeof qr }).qr;
  assert.notEqual(fresh, qr, "the module was not loaded again");
  assert.equal(show(fresh(text)), warm);
});

test("the code depends on no clock and no chance", (t: TestContext) => {
  const text = "https://speed.example/#noon";
  const before = show(qr(text));
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 2, 29, 0, 59, 59, 999) });
  let ticks = 0;
  t.mock.method(performance, "now", () => (ticks -= 3_600_000));
  t.mock.method(Math, "random", () => 0.999);
  assert.equal(show(qr(text)), before, "just before the clocks change");
  t.mock.timers.setTime(0);
  t.mock.method(Math, "random", () => 0);
  assert.equal(show(qr(text)), before, "with the clock back in 1970");
});

test("a code asked for while another is being drawn spoils neither", (t: TestContext) => {
  const [outer, inner] = [counted(150), "inner ".repeat(25)];
  const alone = [show(qr(outer)), show(qr(inner))];
  // Halfway through choosing the outer code's mask, the inner one is drawn from start to end.
  const real = String.prototype.matchAll;
  let calls = 0;
  let nested: string | null = null;
  const stub = t.mock.method(String.prototype, "matchAll", function (this: string, by: RegExp) {
    if (++calls === 200) {
      stub.mock.restore();
      nested = show(qr(inner));
    }
    return real.call(this, by);
  });
  const drawn = show(qr(outer));
  assert.ok(nested, "the inner code was never asked for");
  assert.deepEqual([drawn, nested], alone);
});

test("a drawing that breaks off at any stage leaves nothing behind for the next", (t: TestContext) => {
  const text = counted(60);
  const before = show(qr(text));
  const real = String.prototype.matchAll;
  for (const stage of [1, 2, 133, 500, 1000]) {
    let calls = 0;
    const stub = t.mock.method(String.prototype, "matchAll", function (this: string, by: RegExp) {
      if (++calls === stage) throw new Error("out of memory");
      return real.call(this, by);
    });
    try {
      assert.throws(() => qr(text), { message: "out of memory" }, `stage ${stage}`);
    } finally {
      stub.mock.restore();
    }
    assert.equal(show(qr(text)), before, `after breaking off at stage ${stage}`);
  }
});
