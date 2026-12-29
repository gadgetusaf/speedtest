/** Hostile and broken input for the QR drawer: odd Unicode, injection, texts of the
 * wrong size, damaged codes, and rules that must hold for any text at all.
 *
 * The reader below shares nothing with web/qr.ts. Its tables are copied from the
 * standard (ISO/IEC 18004), not calculated, so that a mistake isn't made twice. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fromLink, toLink } from "../../web/move.ts";
import { qr } from "../../web/qr.ts";

type Dots = boolean[][];
type Spec = { holds: number; blocks: number[]; ecc: number; repairs: number; spare: number; marks: number[] };

/** Level M. Bytes of text it holds, data bytes of each block, error correction bytes per
 * block, wrong bytes a block survives, bits left over, and lines of alignment marks. */
const SPECS: Record<number, Spec> = {
  1: { holds: 14, blocks: [16], ecc: 10, repairs: 4, spare: 0, marks: [] },
  2: { holds: 26, blocks: [28], ecc: 16, repairs: 8, spare: 7, marks: [6, 18] },
  3: { holds: 42, blocks: [44], ecc: 26, repairs: 13, spare: 7, marks: [6, 22] },
  4: { holds: 62, blocks: [32, 32], ecc: 18, repairs: 9, spare: 7, marks: [6, 26] },
  5: { holds: 84, blocks: [43, 43], ecc: 24, repairs: 12, spare: 7, marks: [6, 30] },
  6: { holds: 106, blocks: [27, 27, 27, 27], ecc: 16, repairs: 8, spare: 7, marks: [6, 34] },
  7: { holds: 122, blocks: [31, 31, 31, 31], ecc: 18, repairs: 9, spare: 0, marks: [6, 22, 38] },
  8: { holds: 152, blocks: [38, 38, 39, 39], ecc: 22, repairs: 11, spare: 0, marks: [6, 24, 42] },
  9: { holds: 180, blocks: [36, 36, 36, 37, 37], ecc: 22, repairs: 11, spare: 0, marks: [6, 26, 46] },
  10: { holds: 213, blocks: [43, 43, 43, 43, 44], ecc: 26, repairs: 13, spare: 0, marks: [6, 28, 50] },
};
const VERSIONS = Object.keys(SPECS).map(Number);
/** What the format says for level M with patterns 0 to 7, highest bit first. */
const FORMATS = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
const VERSION_INFO: Record<number, string> = { 7: "000111110010010100", 8: "001000010110111100", 9: "001001101010011001", 10: "001010010011010011" };

/** Whether a pattern flips the dot in this row and column. */
function flips(mask: number, row: number, col: number): boolean {
  const product = row * col;
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return ((row >> 1) + Math.trunc(col / 3)) % 2 === 0;
    case 5: return product % 6 === 0;
    case 6: return product % 6 < 3;
    default: return ((row + col + (product % 3)) & 1) === 0;
  }
}

const versionOf = (dots: Dots) => (dots.length - 17) / 4;
const string = (bits: boolean[]) => bits.map((b) => (b ? "1" : "0")).join("");

/** Places [row, column] of the two copies of the format, highest bit first. */
function formatPlaces(size: number): [number, number][][] {
  return [
    [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]],
    [...[1, 2, 3, 4, 5, 6, 7].map((i): [number, number] => [size - i, 8]), ...[8, 7, 6, 5, 4, 3, 2, 1].map((i): [number, number] => [8, size - i])],
  ];
}
function markCentres(version: number): [number, number][] {
  const { marks } = SPECS[version]!;
  const last = marks.at(-1);
  return marks.flatMap((r) => marks.map((c): [number, number] => [r, c])).filter(([r, c]) => !(r === 6 && c === 6) && !(r === 6 && c === last) && !(r === last && c === 6));
}
/** Whether the dot belongs to the frame of the code and not to its data. */
function reserved(version: number, r: number, c: number): boolean {
  const size = version * 4 + 17;
  if (r === 6 || c === 6) return true;
  if ((r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9)) return true;
  if (version >= 7 && ((r < 6 && c >= size - 11) || (c < 6 && r >= size - 11))) return true;
  return markCentres(version).some(([mr, mc]) => Math.abs(mr - r) < 3 && Math.abs(mc - c) < 3);
}
/** The data's dots in reading order. */
function path(version: number): [number, number][] {
  const size = version * 4 + 17;
  const out: [number, number][] = [];
  const columns: number[] = [];
  for (let c = size - 1; c > 6; c -= 2) columns.push(c);
  columns.push(5, 3, 1);
  columns.forEach((c, turn) => {
    for (let step = 0; step < size; step++) {
      const r = turn % 2 ? step : size - 1 - step;
      for (const col of [c, c - 1]) if (!reserved(version, r, col)) out.push([r, col]);
    }
  });
  return out;
}
/** For each byte in the order drawn: its block, and its place in that block. */
function order(version: number): [number, number][] {
  const { blocks, ecc } = SPECS[version]!;
  const out: [number, number][] = [];
  for (let i = 0; i < Math.max(...blocks); i++) blocks.forEach((n, b) => i < n && out.push([b, i]));
  for (let i = 0; i < ecc; i++) blocks.forEach((n, b) => out.push([b, n + i]));
  return out;
}

// Reed-Solomon, by tables of powers of 2.
const POWER: number[] = [];
const LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  POWER[i] = x;
  LOG[x] = i;
  x = x * 2 > 255 ? (x * 2) ^ 285 : x * 2;
}
const mul = (a: number, b: number) => (a && b ? POWER[(LOG[a]! + LOG[b]!) % 255]! : 0);
const div = (a: number, b: number) => (a ? POWER[(LOG[a]! + 255 - LOG[b]!) % 255]! : 0);
/** Lowest power first. */
const at = (poly: number[], x: number) => poly.reduceRight((sum, k) => mul(sum, x) ^ k, 0);
const syndromes = (block: number[], ecc: number) => Array.from({ length: ecc }, (_, i) => at(block.toReversed(), POWER[i]!));

/** Berlekamp-Massey and Forney. Throws if there is too much damage. */
function repair(block: number[], ecc: number): number[] {
  const s = syndromes(block, ecc);
  if (s.every((v) => v === 0)) return block;
  let [now, before, errors, gap, last] = [[1], [1], 0, 1, 1];
  for (let n = 0; n < ecc; n++) {
    let d = s[n]!;
    for (let i = 1; i <= errors; i++) d ^= mul(now[i] ?? 0, s[n - i]!);
    if (d === 0) {
      gap++;
      continue;
    }
    const shifted = [...Array<number>(gap).fill(0), ...before.map((k) => mul(k, div(d, last)))];
    const next = Array.from({ length: Math.max(now.length, shifted.length) }, (_, i) => (now[i] ?? 0) ^ (shifted[i] ?? 0));
    if (2 * errors <= n) [before, errors, last, gap] = [now, n + 1 - errors, d, 1];
    else gap++;
    now = next;
  }
  const omega = Array.from({ length: ecc }, (_, i) => now.reduce((sum, k, j) => (j <= i ? sum ^ mul(k, s[i - j]!) : sum), 0));
  const slope = now.slice(1).map((k, i) => (i % 2 ? 0 : k));
  const fixed = [...block];
  let found = 0;
  for (let i = 0; i < block.length; i++) {
    const x = POWER[block.length - 1 - i]!;
    const inverse = div(1, x);
    if (at(now, inverse) !== 0) continue;
    found++;
    fixed[i]! ^= mul(x, div(at(omega, inverse), at(slope, inverse)));
  }
  if (found !== errors || syndromes(fixed, ecc).some((v) => v !== 0)) throw new Error("too damaged to read");
  return fixed;
}

/** Both copies of the format as they are drawn. */
const formats = (dots: Dots) => formatPlaces(dots.length).map((places) => string(places.map(([r, c]) => dots[r]![c]!)));
/** The pattern named by whichever copy of the format is closest to a real one. */
function maskOf(dots: Dots): number {
  const tries = formats(dots).flatMap((seen) => FORMATS.map((real, mask) => ({ mask, off: [...real].filter((b, i) => b !== seen[i]).length })));
  const best = tries.reduce((a, b) => (b.off < a.off ? b : a));
  if (best.off > 3) throw new Error("no readable format");
  return best.mask;
}
/** The data's bits without the pattern. */
function rawBits(dots: Dots): boolean[] {
  const mask = maskOf(dots);
  return path(versionOf(dots)).map(([r, c]) => dots[r]![c]! !== flips(mask, r, c));
}
function rawBlocks(dots: Dots): number[][] {
  const version = versionOf(dots);
  const bits = rawBits(dots);
  const blocks: number[][] = SPECS[version]!.blocks.map(() => []);
  order(version).forEach(([b, i], n) => (blocks[b]![i] = parseInt(string(bits.slice(n * 8, n * 8 + 8)), 2)));
  return blocks;
}
type Read = { version: number; text: string; bytes: number[]; after: string };
/** Reads a code as a camera would, repairing damage. */
function read(dots: Dots | null): Read {
  assert.ok(dots, "there is no code");
  const version = versionOf(dots);
  const { blocks, ecc } = SPECS[version]!;
  const bits = rawBlocks(dots).flatMap((block, b) => repair(block, ecc).slice(0, blocks[b])).map((byte) => byte.toString(2).padStart(8, "0")).join("");
  assert.equal(bits.slice(0, 4), "0100", "the mode is bytes");
  const start = version < 10 ? 12 : 20;
  const length = parseInt(bits.slice(4, start), 2);
  const bytes = Array.from({ length }, (_, i) => parseInt(bits.slice(start + i * 8, start + i * 8 + 8), 2));
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
  return { version, text, bytes, after: bits.slice(start + length * 8) };
}

/** Always the same numbers for the same seed. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return (below: number) => Math.floor(next() * below);
}
const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");
const show = (text: string) => `text ${JSON.stringify(text)}`;

/** Any UTF-16 at all, halves of pairs included, of up to `most` bytes. */
function mess(rnd: (below: number) => number, most: number): string {
  let text = "";
  for (;;) {
    const kind = rnd(6);
    const next = kind === 0 ? String.fromCharCode(rnd(32)) : kind === 1 ? String.fromCharCode(0xd800 + rnd(0x800)) : kind === 2 ? String.fromCodePoint(0x10000 + rnd(0x100000)) : kind === 3 ? String.fromCharCode(rnd(0x10000)) : String.fromCharCode(32 + rnd(95));
    if (bytesOf(text + next) > most) return text;
    text += next;
  }
}
let made: { text: string; dots: Dots }[] | undefined;
/** Five messy texts for every size of code, drawn once. */
function samples() {
  if (made) return made;
  const rnd = random(18004);
  made = VERSIONS.flatMap((v) => {
    const least = v === 1 ? 0 : SPECS[v - 1]!.holds + 4;
    return Array.from({ length: 5 }, () => {
      const text = mess(rnd, least + rnd(SPECS[v]!.holds - least + 1));
      const dots = qr(text);
      assert.ok(dots, `no code for ${show(text)}`);
      return { text, dots };
    });
  });
  return made;
}

// ---- Text that is easily changed on the way ----

const KEPT: [string, string][] = [
  ["zero bytes in the middle and at the end don't cut the text short", "a\0b\0"],
  ["spaces, tabs and line ends around the text are kept", " \t link \n "],
  ["Windows line ends stay as they are", "a\r\nb\rc\n"],
  ["every control character is kept", String.fromCharCode(...Array.from({ length: 31 }, (_, i) => i + 1), 127, 0x85, 0x9b)],
  ["a byte order mark at the start is kept", "\ufeffhttps://a.example/"],
  ["é as one character and as two are not made the same", "\u00e9 e\u0301 \u212b"],
  ["a family joined by invisible characters stays joined", "👨‍👩‍👧‍👦🏳️‍🌈"],
  ["characters that turn the direction of text are kept", "https://a.example/\u202egpj.exe\u202c\u200b\u2066"],
  ["the highest code points and those that are no characters are kept", "\u{10ffff}\uffff\ufffe\u{1fffe}\u07ff\u0800"],
  ["markup is neither escaped nor removed", `"><script>alert('1')</script>&amp;<!--`],
  ["percent signs are not decoded, even broken ones", "https://a.example/%41%2F%00%E0%A4%A?a=b+c%"],
  ["backslashes and placeholders are not worked out", "\\u0041\\n\\0${1+1}$&{{x}}"],
  ["zeros in front of a number are kept", "000000000123"],
  ["the text's own end may look like the filler", "ab\u0011\uc000\u0011"],
  ["capitals and small letters are both kept", "HTTPS://A.EXAMPLE/ $%*+-./: https://a.example/"],
];
for (const [name, text] of KEPT) test(name, () => assert.equal(read(qr(text)).text, text));

test("half of an emoji becomes one replacement character, and the rest survives", () => {
  assert.equal(read(qr("a\ud83db")).text, "a\ufffdb");
  assert.equal(read(qr("a\ud83d")).text, "a\ufffd");
});
test("the halves of an emoji in the wrong order become two replacement characters", () => {
  assert.equal(read(qr("\ude80\ud83d!")).text, "\ufffd\ufffd!");
});

// ---- Texts of the wrong size ----

test("an empty text is a code of the smallest size that says nothing", () => {
  const { version, bytes, after } = read(qr(""));
  assert.deepEqual([version, bytes], [1, []]);
  assert.equal(after, "0000" + "1110110000010001".repeat(7));
});
test("every size can be filled to its last byte with characters of three bytes", () => {
  for (const v of VERSIONS) {
    const { holds } = SPECS[v]!;
    const text = "€".repeat(Math.floor(holds / 3)) + "x".repeat(holds % 3);
    const got = read(qr(text));
    assert.deepEqual([got.version, got.text], [v, text], `version ${v}`);
  }
});
test("size goes by bytes, not by characters, when an accent is one byte too many", () => {
  for (const v of VERSIONS.slice(0, -1)) {
    const text = "x".repeat(SPECS[v]!.holds - 1) + "é";
    const got = read(qr(text));
    assert.deepEqual([got.version, got.text], [v + 1, text], `version ${v}`);
  }
});
test("half an emoji takes the room of its replacement", () => {
  const [fits, over] = ["x".repeat(11) + "\ud83d", "x".repeat(12) + "\ud83d"];
  assert.deepEqual([read(qr(fits)).version, read(qr(over)).version], [1, 2]);
  assert.equal(read(qr(over)).text, "x".repeat(12) + "\ufffd");
});
test("few characters of many bytes are too long", () => {
  assert.equal(read(qr("🚀".repeat(53))).text, "🚀".repeat(53)); // 212 bytes
  assert.equal(qr("🚀".repeat(53) + "é"), null); // 214 bytes in 107 units
  assert.equal(qr("€".repeat(72)), null); // 216 bytes in 72 units
});
test("lengths that would wrap around in the length field are too long", () => {
  for (const n of [255, 256, 257, 4096, 4101, 65535, 65536, 65541]) assert.equal(qr("x".repeat(n)), null, `${n} bytes`);
});
test("megabytes of text are too long, and don't crash it", () => {
  assert.equal(qr("🚀\0".repeat(600_000)), null);
});
test("213 zero bytes are still a full code and not an empty one", () => {
  const { version, bytes, after } = read(qr("\0".repeat(213)));
  assert.deepEqual([version, bytes, after], [10, Array(213).fill(0), "0000"]);
});

// ---- Links to move tests to another device ----

const CODE = "0123456789ABCDEF";
test("a code to move tests arrives whole from an address full of odd characters", () => {
  for (const page of ["https://a.example/%3Cscript%3E/", "http://[2001:db8::1]:8080/", "https://xn--bcher-kva.example/a%23b/", "https://a.example//..;/$&'()*+,=:@/"]) {
    const link = read(qr(toLink(page, CODE))).text;
    assert.equal(link, `${page}#move=${CODE}`, page);
    assert.equal(fromLink(new URL(link).hash), CODE, page);
  }
});
test("an address of 191 characters is the longest that still leaves room for a code", () => {
  const page = "https://a.example/".padEnd(191, "p");
  assert.equal(read(qr(toLink(page, CODE))).text, `${page}#move=${CODE}`);
  assert.equal(qr(toLink(page + "p", CODE)), null);
});

// ---- Damaged codes ----

test("every block of every size survives as many wrong bytes as the standard says", () => {
  const rnd = random(1);
  for (const { text, dots } of samples()) {
    const version = versionOf(dots);
    const { blocks, ecc, repairs } = SPECS[version]!;
    const [places, bytes] = [path(version), order(version)];
    const hurt = dots.map((row) => [...row]);
    blocks.forEach((n, b) => {
      const hit = new Set<number>();
      while (hit.size < repairs) hit.add(rnd(n + ecc));
      bytes.forEach(([block, i], at) => {
        if (block !== b || !hit.has(i)) return;
        const wrong = 1 + rnd(255);
        for (let k = 0; k < 8; k++) {
          const [r, c] = places[at * 8 + k]!;
          if ((wrong >> k) & 1) hurt[r]![c] = !hurt[r]![c];
        }
      });
    });
    assert.notDeepEqual(hurt, dots);
    assert.equal(read(hurt).text, text.toWellFormed(), `version ${version}, ${show(text)}`);
  }
});
test("a stain of five by five dots anywhere on a link's code does no harm", () => {
  const link = toLink("https://speed.example/", CODE);
  const dots = qr(link)!;
  for (let top = 0; top <= dots.length - 5; top += 2) for (let left = 0; left <= dots.length - 5; left += 2) {
    const hurt = dots.map((row, r) => row.map((d, c) => d || (r >= top && r < top + 5 && c >= left && c < left + 5)));
    assert.equal(read(hurt).text, link, `stain at row ${top}, column ${left}`);
  }
});

// ---- What holds for any text ----

test("any: the text comes back, with halves of pairs replaced", () => {
  for (const { text, dots } of samples()) assert.equal(read(dots).text, text.toWellFormed(), show(text));
});
test("any: the smallest size that holds the text is used", () => {
  for (const { text, dots } of samples()) assert.equal(versionOf(dots), VERSIONS.find((v) => bytesOf(text) <= SPECS[v]!.holds), show(text));
});
test("any: the code is a square of true and false only", () => {
  for (const { text, dots } of samples()) {
    assert.ok(VERSIONS.includes(versionOf(dots)), `${dots.length} rows for ${show(text)}`);
    dots.forEach((row, r) => {
      assert.equal(row.length, dots.length, `row ${r}, ${show(text)}`);
      assert.ok(Array.from(row).every((d) => d === true || d === false), `row ${r}, ${show(text)}`);
    });
  }
});
test("any: no block needs repair as drawn", () => {
  for (const { text, dots } of samples()) {
    const { ecc } = SPECS[versionOf(dots)]!;
    rawBlocks(dots).forEach((block, b) => assert.deepEqual(syndromes(block, ecc), Array(ecc).fill(0), `block ${b}, ${show(text)}`));
  }
});
test("any: after the text come four zeros and then the two filler bytes in turn", () => {
  for (const { text, dots } of samples()) {
    const { after } = read(dots);
    assert.equal(after, ("0000" + "1110110000010001".repeat(110)).slice(0, after.length), show(text));
  }
});
test("any: bits left over after the last byte are zero", () => {
  for (const { text, dots } of samples()) {
    const version = versionOf(dots);
    const left = rawBits(dots).slice(order(version).length * 8);
    assert.equal(string(left), "0".repeat(SPECS[version]!.spare), `version ${version}, ${show(text)}`);
  }
});
test("any: both copies of the format are the same and say level M", () => {
  for (const { text, dots } of samples()) {
    const [one, two] = formats(dots);
    assert.equal(one, two, show(text));
    assert.ok(FORMATS.includes(one!), `${one} for ${show(text)}`);
    assert.equal(dots[dots.length - 8]![8], true, `the dot that is always dark, ${show(text)}`);
  }
});
test("any: large codes name their version twice", () => {
  const large = samples().filter(({ dots }) => versionOf(dots) >= 7);
  assert.equal(large.length, 20);
  for (const { text, dots } of large) {
    const n = dots.length;
    const [right, below]: [boolean[], boolean[]] = [[], []];
    for (let i = 17; i >= 0; i--) {
      right.push(dots[Math.floor(i / 3)]![n - 11 + (i % 3)]!);
      below.push(dots[n - 11 + (i % 3)]![Math.floor(i / 3)]!);
    }
    const real = VERSION_INFO[versionOf(dots)];
    assert.deepEqual([string(right), string(below)], [real, real], show(text));
  }
});
test("any: three corners have a whole finder square with a light edge", () => {
  const finder = ["#######.", "#.....#.", "#.###.#.", "#.###.#.", "#.###.#.", "#.....#.", "#######.", "........"];
  for (const { text, dots } of samples()) {
    const n = dots.length - 1;
    const corner = (dot: (r: number, c: number) => boolean) => finder.map((_, r) => finder.map((_, c) => (dot(r, c) ? "#" : ".")).join(""));
    assert.deepEqual(corner((r, c) => dots[r]![c]!), finder, `top left, ${show(text)}`);
    assert.deepEqual(corner((r, c) => dots[r]![n - c]!), finder, `top right, ${show(text)}`);
    assert.deepEqual(corner((r, c) => dots[n - r]![c]!), finder, `bottom left, ${show(text)}`);
  }
});
test("any: the timing lines alternate all the way", () => {
  for (const { text, dots } of samples()) {
    const n = dots.length;
    const real = "10".repeat(n).slice(8, n - 8);
    assert.equal(string(dots[6]!.slice(8, n - 8)), real, `row, ${show(text)}`);
    assert.equal(string(dots.map((row) => row[6]!).slice(8, n - 8)), real, `column, ${show(text)}`);
  }
});
test("any: every alignment mark is whole", () => {
  for (const { text, dots } of samples())
    for (const [r, c] of markCentres(versionOf(dots))) {
      const seen = [-2, -1, 0, 1, 2].map((y) => string(dots[r + y]!.slice(c - 2, c + 3)));
      assert.deepEqual(seen, ["11111", "10001", "10101", "10001", "11111"], `mark at ${r}, ${c}, ${show(text)}`);
    }
});

/** How hard a code is to read, by the four rules of the standard. */
function trouble(dots: Dots): number {
  const n = dots.length;
  let [points, dark] = [0, 0];
  const lines = [...dots, ...dots.map((_, c) => dots.map((row) => row[c]!))];
  for (const line of lines) {
    let run = 0;
    line.forEach((d, i) => {
      run = i && d === line[i - 1] ? run + 1 : 1;
      points += run === 5 ? 3 : run > 5 ? 1 : 0;
    });
    const s = string(line);
    for (let i = 0; i + 11 <= n; i++) if (["10111010000", "00001011101"].includes(s.slice(i, i + 11))) points += 40;
  }
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (dots[r]![c]) dark++;
    if (r && c && new Set([dots[r]![c], dots[r - 1]![c], dots[r]![c - 1], dots[r - 1]![c - 1]]).size === 1) points += 3;
  }
  return points + 10 * Math.floor(Math.abs((100 * dark) / (n * n) - 50) / 5);
}
test("any: of the eight patterns, one that is easiest to read is used", () => {
  for (const { text, dots } of samples()) {
    const [version, used] = [versionOf(dots), maskOf(dots)];
    const all = FORMATS.map((format, mask) => {
      const other = dots.map((row) => [...row]);
      for (const [r, c] of path(version)) if (flips(used, r, c) !== flips(mask, r, c)) other[r]![c] = !other[r]![c];
      for (const places of formatPlaces(dots.length)) places.forEach(([r, c], i) => (other[r]![c] = format[i] === "1"));
      return trouble(other);
    });
    assert.equal(all[used], Math.min(...all), `pattern ${used} of ${all}, ${show(text)}`);
  }
});
test("any: each of the eight patterns is used by some text, and can be read", () => {
  const used = new Set<number>();
  const rnd = random(8);
  for (let i = 0; i < 80; i++) {
    const text = mess(rnd, 40);
    const dots = qr(text)!;
    used.add(maskOf(dots));
    assert.equal(read(dots).text, text.toWellFormed(), `pattern ${maskOf(dots)}, ${show(text)}`);
  }
  assert.deepEqual([...used].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
});
test("a code is not changed by scribbling on an earlier one, or by a text that was too long", () => {
  for (const text of ["", "https://a.example/", "€".repeat(71)]) {
    const first = qr(text)!;
    const copy = structuredClone(first);
    for (const row of first) row.fill(true);
    assert.equal(qr("x".repeat(500)), null);
    assert.deepEqual(qr(text), copy, show(text));
  }
});
