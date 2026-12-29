/** Draws a QR code (ISO/IEC 18004) for short text: bytes, error correction level M,
 * versions 1 to 10. Returns rows of dark and light, or null if the text is too long. */
export function qr(text: string): boolean[][] | null {
  const data = new TextEncoder().encode(text);
  const version = SIZES.findIndex(([ecc, blocks], v) => v > 0 && data.length + (v < 10 ? 2 : 3) <= Math.floor(modules(v) / 8) - ecc * blocks);
  if (version < 1) return null;
  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    dark[y]![x] = on;
    fixed[y]![x] = true;
  };

  // Timing lines, then the squares by which a camera finds the code.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const)
    for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) {
      const ring = Math.max(Math.abs(x), Math.abs(y));
      set(cx + x, cy + y, ring !== 2 && ring !== 4);
    }
  const marks = alignment(version);
  for (const cy of marks) for (const cx of marks) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }
  if (version >= 7) {
    const bits = (version << 12) | rest(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, ((bits >> i) & 1) === 1);
      set(b, a, ((bits >> i) & 1) === 1);
    }
  }
  const format = (mask: number) => {
    const bits = ((mask << 10) | rest(mask, 0x537, 10)) ^ 0x5412; // level M is 0
    const bit = (i: number) => ((bits >> i) & 1) === 1;
    for (let i = 0; i < 6; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0); // reserves the place

  // The data goes up and down in columns of two, from the right.
  const words = codewords(data, version);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) for (const x of [right, right - 1]) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
      if (fixed[y]![x]) continue;
      dark[y]![x] = i < words.length * 8 && ((words[i >> 3]! >> (7 - (i & 7))) & 1) === 1;
      i++;
    }
  }

  // A pattern is laid over it; the one that is easiest to read wins.
  const flip = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) dark[y]![x] = !dark[y]![x];
  };
  let best = 0;
  let least = Infinity;
  for (let m = 0; m < 8; m++) {
    flip(m);
    format(m);
    const p = penalty(dark);
    if (p < least) [least, best] = [p, m];
    flip(m);
  }
  flip(best);
  format(best);
  return dark;
}

/** Error correction bytes per block, and blocks, by version. */
const SIZES = [[0, 0], [10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5]] as const;

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Bits left for data and its error correction. */
function modules(v: number): number {
  const marks = v < 2 ? 0 : Math.floor(v / 7) + 2;
  return (16 * v + 128) * v + 64 - (v < 2 ? 0 : (25 * marks - 10) * marks - 55) - (v < 7 ? 0 : 36);
}
function alignment(v: number): number[] {
  if (v === 1) return [];
  const last = v * 4 + 10;
  return v < 7 ? [6, last] : [6, (last + 6) / 2, last];
}
/** The remainder that protects the format and version numbers. */
function rest(value: number, by: number, bits: number): number {
  let r = value;
  for (let i = 0; i < bits; i++) r = (r << 1) ^ ((r >> (bits - 1)) * by);
  return r;
}

/** Multiplies in the field that Reed-Solomon works in. */
function times(a: number, b: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = (z << 1) ^ ((z >> 7) * 0x11d) ^ (((b >> i) & 1) * a);
  return z;
}

function codewords(data: Uint8Array, version: number): number[] {
  const [ecc, blocks] = SIZES[version]!;
  const all = Math.floor(modules(version) / 8);
  const room = all - ecc * blocks;
  const n = data.length;
  // Mode "bytes" (4 bits), the length, the data, then filler.
  const nibbles = [4, ...(version < 10 ? [] : [n >> 12, (n >> 8) & 15]), (n >> 4) & 15, n & 15, ...[...data].flatMap((b) => [b >> 4, b & 15]), 0];
  const bytes = Array.from({ length: nibbles.length / 2 }, (_, i) => nibbles[2 * i]! * 16 + nibbles[2 * i + 1]!);
  for (let fill = 0xec; bytes.length < room; fill ^= 0xec ^ 0x11) bytes.push(fill);

  let divisor = [...Array<number>(ecc - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < ecc; i++) {
    divisor = divisor.map((d, j) => times(d, root) ^ (divisor[j + 1] ?? 0));
    root = times(root, 2);
  }
  const small = Math.floor(room / blocks);
  const parts: { data: number[]; ecc: number[] }[] = [];
  for (let b = 0, at = 0; b < blocks; b++) {
    const part = bytes.slice(at, (at += small + (b < blocks - (room % blocks) ? 0 : 1)));
    let r = Array<number>(ecc).fill(0);
    for (const byte of part) {
      const f = byte ^ r[0]!;
      r = divisor.map((d, j) => (r[j + 1] ?? 0) ^ times(d, f));
    }
    parts.push({ data: part, ecc: r });
  }
  const mixed: number[] = [];
  for (let i = 0; i <= small; i++) for (const p of parts) if (i < p.data.length) mixed.push(p.data[i]!);
  for (let i = 0; i < ecc; i++) for (const p of parts) mixed.push(p.ecc[i]!);
  return mixed;
}

function penalty(dark: boolean[][]): number {
  const size = dark.length;
  let total = 0;
  let count = 0;
  for (let y = 0; y < size; y++) {
    for (const line of [dark[y]!, dark.map((row) => row[y]!)]) {
      const s = line.map((d) => (d ? 1 : 0)).join("");
      for (const [run] of s.matchAll(/0{5,}|1{5,}/g)) total += run.length - 2;
      total += 40 * [...s.matchAll(/(?=10111010000|00001011101)/g)].length;
    }
    for (let x = 0; x < size; x++) {
      if (dark[y]![x]) count++;
      if (y && x && dark[y]![x] === dark[y - 1]![x] && dark[y]![x] === dark[y]![x - 1] && dark[y]![x] === dark[y - 1]![x - 1]) total += 3;
    }
  }
  return total + 10 * Math.floor(Math.abs((count * 20) / (size * size) - 10));
}
