import assert from "node:assert/strict";
import { test } from "node:test";
import { showCode, readCode, toLink } from "../../web/move.ts";
import { qr } from "../../web/qr.ts";

/* A small reader, written from the tables of ISO/IEC 18004 and not from web/qr.ts.
 * It corrects nothing: any wrong module makes it throw. */

type Grid = boolean[][];

/** For level M, by version: bytes a text may have, error correction bytes per block, data bytes of each block. */
const LEVEL_M: { holds: number; ecc: number; blocks: number[]; marks: number[]; spare: number }[] = [
  { holds: 14, ecc: 10, blocks: [16], marks: [], spare: 0 },
  { holds: 26, ecc: 16, blocks: [28], marks: [6, 18], spare: 7 },
  { holds: 42, ecc: 26, blocks: [44], marks: [6, 22], spare: 7 },
  { holds: 62, ecc: 18, blocks: [32, 32], marks: [6, 26], spare: 7 },
  { holds: 84, ecc: 24, blocks: [43, 43], marks: [6, 30], spare: 7 },
  { holds: 106, ecc: 16, blocks: [27, 27, 27, 27], marks: [6, 34], spare: 7 },
  { holds: 122, ecc: 18, blocks: [31, 31, 31, 31], marks: [6, 22, 38], spare: 0 },
  { holds: 152, ecc: 22, blocks: [38, 38, 39, 39], marks: [6, 24, 42], spare: 0 },
  { holds: 180, ecc: 22, blocks: [36, 36, 36, 37, 37], marks: [6, 26, 46], spare: 0 },
  { holds: 213, ecc: 26, blocks: [43, 43, 43, 43, 44], marks: [6, 28, 50], spare: 0 },
];
/** The published format strings for level M, most significant bit first. */
const FORMATS = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
/** The published version strings. */
const VERSIONS: Record<number, string> = { 7: "000111110010010100", 8: "001000010110111100", 9: "001001101010011001", 10: "001010010011010011" };
const VERSION_NUMBERS = LEVEL_M.map((_, i) => i + 1);

function covers(mask: number, row: number, col: number): boolean {
  const product = row * col;
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return ((row >> 1) + Math.floor(col / 3)) % 2 === 0;
    case 5: return product % 6 === 0;
    case 6: return ((product % 2) + (product % 3)) % 2 === 0;
    default: return (((row + col) % 2) + (product % 3)) % 2 === 0;
  }
}

/** Middles of the small squares: every crossing but the three under the big squares. */
function smallSquares(version: number): [number, number][] {
  const { marks } = LEVEL_M[version - 1]!;
  const last = marks.at(-1);
  return marks.flatMap((row) => marks.map((col): [number, number] => [row, col])).filter(([row, col]) => !((row === 6 && (col === 6 || col === last)) || (row === last && col === 6)));
}

/** Whether a module belongs to a pattern rather than to the data. */
function reserved(version: number): Grid {
  const size = 17 + 4 * version;
  const small = smallSquares(version);
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) =>
    row === 6 || col === 6 ||
    (row <= 8 && (col <= 8 || col >= size - 8)) || (row >= size - 8 && col <= 8) ||
    small.some(([r, c]) => Math.abs(r - row) <= 2 && Math.abs(c - col) <= 2) ||
    (version >= 7 && ((row < 6 && col >= size - 11) || (col < 6 && row >= size - 11)))));
}

/** Both copies of the format string, most significant bit first. */
function formats(grid: Grid): [string, string] {
  const n = grid.length;
  const first: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const second: [number, number][] = [1, 2, 3, 4, 5, 6, 7].map((k): [number, number] => [n - k, 8]);
  for (let k = 8; k >= 1; k--) second.push([8, n - k]);
  const read = (places: [number, number][]) => places.map(([row, col]) => (grid[row]![col] ? "1" : "0")).join("");
  return [read(first), read(second)];
}

const POWERS = [1];
while (POWERS.length < 255) {
  const next = POWERS.at(-1)! * 2;
  POWERS.push(next > 255 ? next ^ 0x11d : next);
}
const product = (a: number, b: number) => (a && b ? POWERS[(POWERS.indexOf(a) + POWERS.indexOf(b)) % 255]! : 0);

type Read = { version: number; mask: number; text: string; bytes: number[]; data: number[]; spare: string; bare: Grid };

function read(grid: Grid | null, what: string): Read {
  assert.ok(grid, `${what}: no code was drawn`);
  const size = grid.length;
  const version = (size - 17) / 4;
  const rules = LEVEL_M[version - 1];
  assert.ok(rules, `${what}: ${size} is no size of a QR code up to version 10`);
  assert.deepEqual(grid.map((row) => row.length), Array(size).fill(size), `${what}: not square`);
  const [format, copy] = formats(grid);
  assert.equal(copy, format, `${what}: the two format strings differ`);
  const mask = FORMATS.indexOf(format);
  assert.ok(mask >= 0, `${what}: ${format} is no format of level M`);

  const taken = reserved(version);
  const bare = grid.map((row, y) => row.map((on, x) => (taken[y]![x] ? on : on !== covers(mask, y, x))));
  let bits = "";
  let up = true;
  for (const right of Array.from({ length: (size - 1) / 2 }, (_, k) => size - 1 - 2 * k).map((c) => (c <= 6 ? c - 1 : c))) {
    for (let k = 0; k < size; k++) {
      const row = up ? size - 1 - k : k;
      for (const col of [right, right - 1]) if (!taken[row]![col]) bits += bare[row]![col] ? "1" : "0";
    }
    up = !up;
  }
  const words = (bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2));
  const total = rules.blocks.reduce((sum, n) => sum + n + rules.ecc, 0);
  assert.equal(words.length, total, `${what}: bytes in the symbol`);

  // Undo the mixing, then every block has to divide without a remainder.
  const blocks = rules.blocks.map((): number[] => []);
  let at = 0;
  for (let i = 0; i < Math.max(...rules.blocks); i++) rules.blocks.forEach((n, b) => { if (i < n) blocks[b]!.push(words[at++]!); });
  const data = blocks.flat();
  for (let i = 0; i < rules.ecc; i++) for (const block of blocks) block.push(words[at++]!);
  blocks.forEach((block, b) => {
    for (let i = 0; i < rules.ecc; i++) {
      const left = block.reduce((sum, word) => product(sum, POWERS[i]!) ^ word, 0);
      assert.equal(left, 0, `${what}: block ${b + 1} fails error correction check ${i}`);
    }
  });

  const stream = data.map((b) => b.toString(2).padStart(8, "0")).join("");
  assert.equal(stream.slice(0, 4), "0100", `${what}: the mode is not bytes`);
  const start = version < 10 ? 12 : 20;
  const count = parseInt(stream.slice(4, start), 2);
  assert.ok(count <= rules.holds, `${what}: says it has ${count} bytes, but only ${rules.holds} fit`);
  const end = start + 8 * count;
  assert.equal(stream.slice(end, end + 4), "0000", `${what}: the end is not marked`);
  const bytes = (stream.slice(start, end).match(/.{8}/g) ?? []).map((b) => parseInt(b, 2));
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
  return { version, mask, text, bytes, data, spare: bits.slice(8 * total), bare };
}

/** The penalty of section 7.8.3, counted one module at a time. */
function score(grid: Grid): number {
  const size = grid.length;
  let total = 0;
  let darks = 0;
  for (const turned of [false, true]) {
    const at = (a: number, b: number) => (turned ? grid[b]![a]! : grid[a]![b]!);
    for (let a = 0; a < size; a++) {
      let run = 0;
      let last = 0; // the last eleven modules, as bits
      for (let b = 0; b < size; b++) {
        run = b > 0 && at(a, b) === at(a, b - 1) ? run + 1 : 1;
        if (run === 5) total += 3;
        else if (run > 5) total += 1;
        last = ((last << 1) | (at(a, b) ? 1 : 0)) & 0x7ff;
        if (b >= 10 && (last === 0b10111010000 || last === 0b00001011101)) total += 40;
      }
    }
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (grid[y]![x]) darks++;
    if (y + 1 < size && x + 1 < size && grid[y]![x] === grid[y]![x + 1] && grid[y]![x] === grid[y + 1]![x] && grid[y]![x] === grid[y + 1]![x + 1]) total += 3;
  }
  // 10 for each full 5% away from half dark, in whole numbers.
  const all = size * size;
  return total + 10 * Math.floor((20 * Math.abs(2 * darks - all)) / (2 * all));
}

/** What the same code scores with each of the eight masks. */
function scores(code: Read): number[] {
  const size = code.bare.length;
  const taken = reserved(code.version);
  return FORMATS.map((format, mask) => {
    const grid = code.bare.map((row, y) => row.map((on, x) => (taken[y]![x] ? on : on !== covers(mask, y, x))));
    const bits = [...format].map((b) => b === "1");
    const across = [0, 1, 2, 3, 4, 5, 7, 8];
    bits.forEach((on, i) => {
      if (i < 8) grid[8]![across[i]!] = on;
      else grid[[7, 5, 4, 3, 2, 1, 0][i - 8]!]![8] = on;
      if (i < 7) grid[size - 1 - i]![8] = on;
      else grid[8]![size - 15 + i] = on;
    });
    return score(grid);
  });
}

/** Text of so many bytes that isn't the same letter over and over. */
const letters = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 37 + n) % 94))).join("");
const draw = (text: string) => qr(text)!;
const picture = (grid: Grid, top: number, left: number, size: number) =>
  Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => (grid[top + y]?.[left + x] ? "#" : ".")).join(""));

for (const version of VERSION_NUMBERS) {
  const { holds } = LEVEL_M[version - 1]!;
  test(`version ${version} holds ${holds} bytes, and one more ${version < 10 ? "takes the next size" : "is too long"}`, () => {
    const full = letters(holds);
    const code = read(qr(full), `${holds} bytes`);
    assert.equal(code.version, version, `${holds} bytes: version`);
    assert.equal(code.text, full);
    const more = letters(holds + 1);
    if (version === 10) return assert.equal(qr(more), null, `${holds + 1} bytes`);
    const next = read(qr(more), `${holds + 1} bytes`);
    assert.equal(next.version, version + 1, `${holds + 1} bytes: version`);
    assert.equal(next.text, more);
  });
}

for (const [mask, format] of FORMATS.entries())
  test(`a code with mask ${mask} says so in both places, and reads back`, () => {
    for (let i = 0; i < 400; i++) {
      const text = `mask ${i}`;
      const grid = draw(text);
      if (formats(grid)[0] !== format) continue;
      const code = read(grid, text);
      assert.equal(code.mask, mask);
      assert.equal(code.text, text);
      return;
    }
    assert.fail(`none of 400 texts got the format ${format}`);
  });

for (const [name, bits] of Object.entries(VERSIONS))
  test(`version ${name} is written out beside two of the big squares`, () => {
    const grid = draw(letters(LEVEL_M[Number(name) - 1]!.holds));
    const n = grid.length;
    assert.equal(n, 17 + 4 * Number(name));
    let above = "";
    let below = "";
    for (let i = 17; i >= 0; i--) {
      above += grid[Math.floor(i / 3)]![n - 11 + (i % 3)] ? "1" : "0";
      below += grid[n - 11 + (i % 3)]![Math.floor(i / 3)] ? "1" : "0";
    }
    assert.deepEqual({ above, below }, { above: bits, below: bits });
  });

test("every size has a big square with a light edge in three corners, and none in the fourth", () => {
  const square = ["#######", "#.....#", "#.###.#", "#.###.#", "#.###.#", "#.....#", "#######"];
  const edged = (corner: "tl" | "tr" | "bl") => {
    const rows = square.map((row) => (corner === "tr" ? `.${row}` : `${row}.`));
    return corner === "bl" ? ["........", ...rows] : [...rows, "........"];
  };
  for (const version of VERSION_NUMBERS) {
    const grid = draw(letters(LEVEL_M[version - 1]!.holds));
    const far = grid.length - 8;
    assert.deepEqual(picture(grid, 0, 0, 8), edged("tl"), `version ${version}, top left`);
    assert.deepEqual(picture(grid, 0, far, 8), edged("tr"), `version ${version}, top right`);
    assert.deepEqual(picture(grid, far, 0, 8), edged("bl"), `version ${version}, bottom left`);
    assert.notDeepEqual(picture(grid, far + 1, far + 1, 7), square, `version ${version}, bottom right`);
  }
});

test("the lines between the big squares alternate, and start and end dark", () => {
  for (const version of VERSION_NUMBERS) {
    const grid = draw(letters(LEVEL_M[version - 1]!.holds));
    const want = "#.".repeat(2 * version) + "#";
    const places = Array.from({ length: grid.length - 16 }, (_, i) => i + 8);
    assert.equal(places.map((i) => (grid[6]![i] ? "#" : ".")).join(""), want, `version ${version}, across`);
    assert.equal(places.map((i) => (grid[i]![6] ? "#" : ".")).join(""), want, `version ${version}, down`);
  }
});

test("the small squares are where the standard puts them", () => {
  for (const version of VERSION_NUMBERS) {
    const grid = draw(letters(LEVEL_M[version - 1]!.holds));
    const places = smallSquares(version);
    assert.equal(places.length, version === 1 ? 0 : version < 7 ? 1 : 6, `version ${version}: how many`);
    for (const [row, col] of places)
      assert.deepEqual(picture(grid, row - 2, col - 2, 5), ["#####", "#...#", "#.#.#", "#...#", "#####"], `version ${version}, row ${row}, column ${col}`);
  }
});

test("the module above the lower format string is always dark", () => {
  for (const version of VERSION_NUMBERS)
    for (const text of [letters(LEVEL_M[version - 1]!.holds), "a".repeat(LEVEL_M[version - 1]!.holds)]) {
      const grid = draw(text);
      assert.equal(grid[4 * version + 9]![8], true, `version ${version}, ${text.slice(0, 8)}`);
    }
});

test("places left over after the last byte count as zeros", () => {
  for (const version of VERSION_NUMBERS) {
    const { holds, spare } = LEVEL_M[version - 1]!;
    assert.equal(read(qr(letters(holds)), `version ${version}`).spare, "0".repeat(spare), `version ${version}`);
  }
});

test("empty text gives the smallest code, with nothing but filler in it", () => {
  const code = read(qr(""), "empty text");
  assert.equal(code.version, 1);
  assert.equal(code.text, "");
  assert.deepEqual(code.data, [0x40, 0x00, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11]);
});

for (const [missing, filler] of [[0, []], [1, [0xec]], [2, [0xec, 0x11]]] as const)
  test(`text ${missing} short of full leaves ${missing} of filler, at every size`, () => {
    for (const version of VERSION_NUMBERS) {
      const count = LEVEL_M[version - 1]!.holds - missing;
      const code = read(qr(letters(count)), `${count} bytes`);
      assert.equal(code.version, version, `${count} bytes: version`);
      assert.deepEqual(code.data.slice(count + (version < 10 ? 2 : 3)), [...filler], `version ${version}`);
    }
  });

test("digits are stored as bytes too, so 15 of them need the second size", () => {
  const fits = read(qr("12345678901234"), "14 digits");
  assert.equal(fits.version, 1);
  assert.deepEqual(fits.bytes, [49, 50, 51, 52, 53, 54, 55, 56, 57, 48, 49, 50, 51, 52]);
  assert.equal(read(qr("123456789012345"), "15 digits").version, 2);
});

test("room is counted in bytes, not letters: 7 umlauts fill the first size", () => {
  const fits = read(qr("ü".repeat(7)), "7 umlauts");
  assert.deepEqual([fits.version, fits.bytes.length, fits.text], [1, 14, "ü".repeat(7)]);
  const more = read(qr("ü".repeat(8)), "8 umlauts");
  assert.deepEqual([more.version, more.bytes.length, more.text], [2, 16, "ü".repeat(8)]);
});

test("the upper limit is 213 bytes, not 213 letters", () => {
  const euros = read(qr("€".repeat(71)), "71 euro signs");
  assert.deepEqual([euros.version, euros.bytes.length, euros.text], [10, 213, "€".repeat(71)]);
  assert.equal(qr("€".repeat(72)), null, "72 euro signs are 216 bytes");
  assert.equal(qr("a".repeat(212) + "é"), null, "213 letters, but 214 bytes");
  assert.equal(read(qr("a".repeat(211) + "é"), "212 letters, 213 bytes").text, "a".repeat(211) + "é");
});

test("an emoji is four bytes and comes back whole", () => {
  const code = read(qr("Wi-Fi 📶"), "emoji");
  assert.deepEqual(code.bytes, [0x57, 0x69, 0x2d, 0x46, 0x69, 0x20, 0xf0, 0x9f, 0x93, 0xb6]);
  assert.equal(code.text, "Wi-Fi 📶");
});

test("half an emoji becomes a replacement character, not broken bytes", () => {
  assert.deepEqual(read(qr("a\ud83db"), "half an emoji").bytes, [0x61, 0xef, 0xbf, 0xbd, 0x62]);
});

test("zero bytes at the start and end are kept, not taken for the end of the text", () => {
  const code = read(qr("\0a\0\0"), "zero bytes");
  assert.deepEqual(code.bytes, [0, 0x61, 0, 0]);
  assert.deepEqual(code.data.slice(0, 8), [0x40, 0x40, 0x06, 0x10, 0x00, 0x00, 0xec, 0x11]);
});

test("the length is written with 8 bits up to version 9 and with 16 in version 10", () => {
  assert.deepEqual(read(qr("z".repeat(180)), "180 bytes").data.slice(0, 3), [0x4b, 0x47, 0xa7]);
  assert.deepEqual(read(qr("z".repeat(181)), "181 bytes").data.slice(0, 4), [0x40, 0x0b, 0x57, 0xa7]);
});

test("the mask with the lowest penalty wins, at every size", () => {
  for (const version of VERSION_NUMBERS) for (let i = 0; i < 6; i++) {
    const text = letters(LEVEL_M[version - 1]!.holds - i);
    const code = read(qr(text), `version ${version}, ${text.length} bytes`);
    const all = scores(code);
    assert.equal(code.mask, all.indexOf(Math.min(...all)), `version ${version}, ${text.length} bytes: penalties ${all}`);
  }
});

test("when two masks are equally good, the lower number wins", () => {
  let ties = 0;
  for (let i = 0; i < 300 && ties < 3; i++) {
    const code = read(qr(`tie ${i}`), `tie ${i}`);
    const all = scores(code);
    const least = Math.min(...all);
    if (all.indexOf(least) === all.lastIndexOf(least)) continue;
    ties++;
    assert.equal(code.mask, all.indexOf(least), `tie ${i}: penalties ${all}`);
  }
  assert.equal(ties, 3, "texts with a tie");
});

test("the link for moving tests reads back, and its code is the one shown beside it", () => {
  const link = toLink("https://speed.example.com/", "0123456789ABCDEF");
  const code = read(qr(link), link);
  assert.equal(code.text, "https://speed.example.com/#move=0123456789ABCDEF");
  assert.equal(code.version, 4, "48 bytes");
  assert.equal(readCode(showCode("0123456789ABCDEF")), code.text.split("#move=")[1]);
});

test("a page address of up to 191 bytes leaves room for the code to move tests", () => {
  const page = "https://speed.example.com/".padEnd(191, "x");
  const link = toLink(page, "ZYXWVTSRQPNMKJHG");
  assert.equal(read(qr(link), "191 bytes").text, link);
  assert.equal(qr(toLink(`${page}x`, "ZYXWVTSRQPNMKJHG")), null, "192 bytes");
});

test("each call draws afresh, so changing one picture leaves the next alone", () => {
  const first = draw("same text");
  const before = first.map((row) => [...row]);
  for (const row of first) row.fill(true);
  assert.deepEqual(draw("same text"), before);
  assert.equal(new Set(before.flat().map((on) => typeof on)).size, 1);
});
