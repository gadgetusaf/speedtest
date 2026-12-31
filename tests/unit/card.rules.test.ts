import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Latency, Result } from "../../engine/index.ts";
import { download, drawCard } from "../../web/card.ts";
import type { Entry } from "../../web/record.ts";
import { site } from "../../web/site.ts";

type Point = [number, number];
interface Text { s: string; x: number; y: number; size: number; weight: number; color: string; align: string; left: number; right: number }
interface Rect { x: number; y: number; w: number; h: number; color: string }
interface Disc { x: number; y: number; r: number; color: string }
interface Box { x: number; y: number; w: number; h: number; color: string }
interface Mark { lines: Point[][]; color: string; width: number; cap: string; join: string }
interface Card {
  width: number;
  height: number;
  texts: Text[];
  rects: Rect[];
  discs: Disc[];
  boxes: Box[];
  marks: Mark[];
  /** What was drawn, in order. */
  order: string[];
  /** Image types asked for, each with the number of things drawn by then. */
  saved: { type: string | undefined; after: number }[];
  blob: Blob;
}

const AT = Date.UTC(2026, 2, 4, 12, 34);
const BLOB = new Blob(["png"]);
const ping = (median: number, over: Partial<Latency> = {}): Latency => ({ median, min: median, max: median, jitter: 1, spikes: 0, count: 20, ...over });
const link = (over: Partial<Result> = {}): Result => ({ ping: ping(20), download: 200, upload: 40, downloadPing: ping(23), uploadPing: ping(24), ...over });

/** Semibold widths as a share of the text size, unless a test brings its own. */
const plainWidth = (s: string, size: number) => s.length * size * 0.5;

interface Setup { host?: string; name?: string; busyPing?: boolean; blob?: Blob | null; widthOf?: (s: string, size: number) => number }

/** Draws on a pretend canvas that keeps its state as a real one does. */
async function draw(result: Result, { host = "speed.example.com", name = "Speed test", busyPing = true, blob = BLOB, widthOf = plainWidth }: Setup = {}, extra: Partial<Entry> = {}): Promise<Card> {
  const card: Card = { width: 0, height: 0, texts: [], rects: [], discs: [], boxes: [], marks: [], order: [], saved: [], blob: BLOB };
  let lines: Point[][] = [];
  let arcs: { x: number; y: number; r: number }[] = [];
  let rounds: Omit<Box, "color">[] = [];
  const fontOf = (font: string) => {
    const m = /^(\d+) (\d+)px /.exec(font);
    assert.ok(m, `font "${font}" has a weight and size`);
    return { weight: +m[1]!, size: +m[2]! };
  };
  const c = {
    font: "400 10px sans-serif", fillStyle: "#000000", strokeStyle: "#000000", textAlign: "left", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
    fillRect(x: number, y: number, w: number, h: number) {
      card.rects.push({ x, y, w, h, color: c.fillStyle });
      card.order.push("rect");
    },
    fillText(s: string, x: number, y: number, maxWidth = Infinity) {
      const { weight, size } = fontOf(c.font);
      const width = Math.min(widthOf(s, size), maxWidth);
      const left = c.textAlign === "right" ? x - width : x;
      card.texts.push({ s, x, y, size, weight, color: c.fillStyle, align: c.textAlign, left, right: left + width });
      card.order.push("text");
    },
    measureText: (s: string) => ({ width: widthOf(s, fontOf(c.font).size) }),
    beginPath() {
      lines = [];
      arcs = [];
      rounds = [];
    },
    roundRect: (x: number, y: number, w: number, h: number) => void rounds.push({ x, y, w, h }),
    arc(x: number, y: number, r: number, from: number, to: number) {
      assert.ok(Math.abs(to - from) >= Math.PI * 2 - 1e-9, "dots are full circles");
      arcs.push({ x, y, r });
    },
    moveTo: (x: number, y: number) => void lines.push([[x, y]]),
    lineTo: (x: number, y: number) => void lines.at(-1)!.push([x, y]),
    fill() {
      card.discs.push(...arcs.map((a) => ({ ...a, color: c.fillStyle })));
      card.boxes.push(...rounds.map((r) => ({ ...r, color: c.fillStyle })));
      card.order.push(rounds.length ? "box" : "disc");
    },
    stroke() {
      card.marks.push({ lines: lines.map((l) => [...l]), color: c.strokeStyle, width: c.lineWidth, cap: c.lineCap, join: c.lineJoin });
      card.order.push("mark");
    },
  };
  const canvas = {
    width: 300, height: 150,
    getContext: (kind: string) => (kind === "2d" ? c : null),
    toBlob(done: (b: Blob | null) => void, type?: string) {
      card.saved.push({ type, after: card.order.length });
      done(blob);
    },
  };
  const before = { ...site };
  const put = replaceGlobals({
    document: { createElement: (tag: string) => (assert.equal(tag, "canvas"), canvas) },
    location: { host, hostname: host.replace(/:\d+$/, "") },
  });
  Object.assign(site, { name, busyPing });
  try {
    card.blob = await drawCard({ at: AT, result, ...extra });
  } finally {
    put();
    Object.assign(site, before);
  }
  return Object.assign(card, { width: canvas.width, height: canvas.height });
}

/** Returns a function that puts the old ones back. */
function replaceGlobals(values: Record<string, unknown>): () => void {
  const old = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return () => {
    for (const [key, was] of old) {
      if (was) Object.defineProperty(globalThis, key, was);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

const words = (card: Card) => card.texts.map((t) => t.s);
function find(card: Card, s: string): Text {
  const found = card.texts.filter((t) => t.s === s);
  assert.equal(found.length, 1, `"${s}" is drawn once; the card says ${JSON.stringify(words(card))}`);
  return found[0]!;
}
/** The big value under a label: the first text below it that starts in its column. */
function under(card: Card, label: string): Text {
  const { x, y } = find(card, label);
  const value = card.texts.filter((t) => t.y > y && Math.abs(t.x - x) < 60).sort((a, b) => a.y - b.y)[0];
  assert.ok(value, `something is drawn under "${label}"`);
  return value;
}
const pingLine = (card: Card) => words(card).filter((s) => s.startsWith("Ping"));
const levels = (card: Card) => ["Streaming", "Video calls", "Online games"].map((name) => under(card, name).s).join(" ");
/** The disc and mark beside a rating. */
function badge(card: Card, name: string) {
  const { x, y } = find(card, name);
  const disc = card.discs.filter((d) => d.y > y && Math.abs(d.x - x) < 60);
  assert.equal(disc.length, 1, `one dot under "${name}"`);
  const marks = card.marks.filter((m) => m.lines.flat().every(([px]) => Math.abs(px - disc[0]!.x) < 60));
  return { disc: disc[0]!, marks };
}
function contrast(a: string, b: string): number {
  const light = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** Pairs of texts on one line that run into each other. */
const collisions = (card: Card) =>
  card.texts.flatMap((a, i) => card.texts.slice(i + 1).filter((b) => a.y === b.y && a.left < b.right && b.left < a.right).map((b) => `"${a.s}" and "${b.s}"`));

// One rating of each level: 200 down is Good for video, 2 up is Fair for calls, 200 ms idle is Poor for games.
const MIXED = link({ upload: 2, ping: ping(200), downloadPing: ping(200), uploadPing: ping(200) });

// The picture itself

test("the picture is 1200 x 630, with a dark background under everything", async () => {
  const card = await draw(link());
  assert.deepEqual([card.width, card.height], [1200, 630]);
  assert.equal(card.order[0], "rect");
  assert.deepEqual(card.rects[0], { x: 0, y: 0, w: 1200, h: 630, color: "#121212" });
});

test("it is saved as a PNG once, after everything is drawn", async () => {
  const card = await draw(link());
  assert.deepEqual(card.saved, [{ type: "image/png", after: card.order.length }]);
  assert.equal(card.blob, BLOB);
});

test("a picture the browser can't make is an error, in words that fit the page's message", async () => {
  await assert.rejects(draw(link(), { blob: null }), { name: "Error", message: "The image couldn't be created" });
});

test("the site's name is top left and the test's own time top right, on one line", async () => {
  const card = await draw(link(), { name: "Joe's <b>&co" });
  const name = find(card, "Joe's <b>&co");
  const date = find(card, new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(AT));
  assert.deepEqual([name.left, date.right, date.y], [72, 1200 - 72, name.y]);
  assert.ok(!words(card).includes("Speed test"), "the default name is not drawn as well");
  assert.deepEqual(card.texts.filter((t) => t.align !== "left"), [date], "nothing after it is right-aligned");
});

test("what a person called the test stays off the picture", async () => {
  const card = await draw(link(), {}, { name: "Kitchen" });
  assert.deepEqual(words(card).filter((s) => /kitchen/i.test(s)), []);
});

test("all text on the card is easy to read against the background", async () => {
  for (const t of (await draw(MIXED)).texts) assert.ok(contrast(t.color, "#121212") >= 4.5 && contrast(t.color, "#191919") >= 4.5, `"${t.s}" in ${t.color}`);
});

test("every figure and rating is inside a card, clear of its edges, and cards don't overlap", async () => {
  for (const busyPing of [true, false]) {
    const card = await draw(link({ download: 9400, upload: 1_000_000 }), { busyPing, widthOf: realWidth });
    const outer = card.boxes.filter((b) => b.color === "#303030");
    assert.equal(outer.length, busyPing ? 4 : 3);
    assert.ok(card.order.lastIndexOf("box") < card.order.indexOf("text"), "cards are under the words");
    for (const t of card.texts.filter((t) => t.y > 124 && t.y < 580))
      assert.ok(outer.some((b) => t.left >= b.x + 8 && t.right <= b.x + b.w - 8 && t.y - t.size >= b.y && t.y < b.y + b.h - 8), `"${t.s}" at ${t.left} to ${t.right}, ${t.y}`);
    outer.forEach((a, i) => outer.slice(i + 1).forEach((b) => assert.ok(a.x + a.w <= b.x || a.y + a.h <= b.y, "apart")));
    assert.deepEqual([Math.min(...outer.map((b) => b.x)), Math.max(...outer.map((b) => b.x + b.w))], [40, 1160]);
  }
});

test("the dividing line runs from margin to margin, between the ping and the ratings", async () => {
  const card = await draw(link());
  assert.equal(card.rects.length, 2);
  const line = card.rects[1]!;
  assert.deepEqual([line.x, line.x + line.w], [72, 1128]);
  assert.ok(line.y > card.texts.find((t) => t.s.startsWith("Ping"))!.y && line.y + line.h < find(card, "Streaming").y - 28, `line at ${line.y}`);
});

// Speeds

test("speeds keep the precision of the page: two decimals, one, none, then a comma", async () => {
  for (const [download, upload, want] of [[0.94, 1, "0.94 1.0"], [99.94, 99.95, "99.9 100"], [999.4, 1434.6, "999 1,435"], [0, 0.004, "0.00 0.00"]] as const) {
    const card = await draw(link({ download, upload }));
    assert.equal(`${under(card, "Download").s} ${under(card, "Upload").s}`, want, `${download} down, ${upload} up`);
  }
});

test("both units follow their number, however wide it is", async () => {
  for (const [download, upload] of [[9.4, 1435], [1435, 9.4]] as const) {
    const card = await draw(link({ download, upload }));
    const units = card.texts.filter((t) => t.s === "Mbps");
    assert.equal(units.length, 2, "two units");
    ["Download", "Upload"].forEach((label, i) => {
      const value = under(card, label);
      const gap = units[i]!.left - value.right;
      assert.ok(gap > 0 && gap <= 16, `${label} ${value.s}: the unit is ${gap} px after it`);
      assert.equal(units[i]!.y, value.y, `${label}: same baseline`);
    });
  }
});

test("download and upload have different dots, clear of their labels", async () => {
  const card = await draw(link());
  const [down, up] = ["Download", "Upload"].map((label) => {
    const { left, y } = find(card, label);
    const dot = card.discs.find((d) => d.y < y && d.x < left && left - d.x < 40);
    assert.ok(dot, `${label} has a dot before it`);
    assert.ok(dot.x + dot.r < left, `${label}: the dot ends at ${dot.x + dot.r}, the label starts at ${left}`);
    return dot;
  });
  assert.deepEqual([down!.color, up!.color], ["#338ced", "#e76624"]);
  assert.deepEqual([down!.x - down!.r, up!.x - up!.r], [72, 500], "the dots start their columns");
});

test("the grade's label has no dot, so it starts its column", async () => {
  const card = await draw(link());
  assert.equal(find(card, "Busy-ping grade").left, find(card, "Online games").left);
  assert.equal(card.discs.length, 2 + 3, "two for speeds, three for ratings");
});

// Ping and its grade

for (const [limit, below, from] of [[5, "A+", "A"], [30, "A", "B"], [60, "B", "C"], [200, "C", "D"], [400, "D", "F"]] as const) {
  test(`the grade drawn turns from ${below} to ${from} at ${limit} ms of added ping`, async () => {
    for (const [added, want] of [[limit - 0.5, below], [limit, from]] as const) {
      const card = await draw(link({ uploadPing: ping(20 + added) }));
      assert.equal(under(card, "Busy-ping grade").s, want, `${added} ms added`);
    }
  });
}

test("the ping line gives idle ping, then the worse of the two directions", async () => {
  for (const [down, up] of [[80, 45], [45, 80]] as const)
    assert.deepEqual(pingLine(await draw(link({ downloadPing: ping(down), uploadPing: ping(up) }))), ["Ping 20 ms idle, 80 ms when busy"], `${down} down, ${up} up`);
});

test("one busy direction is enough for a grade", async () => {
  for (const [name, result] of [["download", link({ downloadPing: ping(90), uploadPing: null })], ["upload", link({ downloadPing: null, uploadPing: ping(90) })]] as const) {
    const card = await draw(result);
    assert.equal(under(card, "Busy-ping grade").s, "C", `only ${name}`);
    assert.deepEqual(pingLine(card), ["Ping 20 ms idle, 90 ms when busy"], `only ${name}`);
  }
});

test("with no ping while busy, the grade is a dash and the ping line says nothing about busy", async () => {
  const card = await draw(link({ downloadPing: null, uploadPing: null }));
  assert.equal(under(card, "Busy-ping grade").s, "–");
  assert.deepEqual(pingLine(card), ["Ping 20 ms"]);
});

test("ping that drops when busy is shown as measured, with the best grade", async () => {
  const card = await draw(link({ ping: ping(30), downloadPing: ping(22), uploadPing: ping(25) }));
  assert.deepEqual(pingLine(card), ["Ping 30 ms idle, 25 ms when busy"]);
  assert.equal(under(card, "Busy-ping grade").s, "A+");
});

test("a busy ping of 0 ms is a measurement, not a missing one", async () => {
  const card = await draw(link({ ping: ping(0), downloadPing: ping(0), uploadPing: null }));
  assert.deepEqual(pingLine(card), ["Ping 0.0 ms idle, 0.0 ms when busy"]);
  assert.equal(under(card, "Busy-ping grade").s, "A+");
});

test("pings have a decimal below 10 ms and a comma from 1,000", async () => {
  for (const [idle, busy, want] of [[9.94, 9.95, "Ping 9.9 ms idle, 10 ms when busy"], [999.4, 999.5, "Ping 999 ms idle, 1,000 ms when busy"]] as const)
    assert.deepEqual(pingLine(await draw(link({ ping: ping(idle), downloadPing: ping(busy), uploadPing: null }))), [want]);
});

test("the ping shown is the median, not the lowest or highest", async () => {
  const wide = { min: 3, max: 900 };
  const card = await draw(link({ ping: ping(20, wide), downloadPing: ping(41, wide), uploadPing: ping(33, wide) }));
  assert.deepEqual(pingLine(card), ["Ping 20 ms idle, 41 ms when busy"]);
});

// -hide-busy-ping "leaves out ping under load, its grade and the advice based on it"

const BLOATED = link({ downloadPing: ping(900), uploadPing: ping(900) });

test("a site that hides busy ping draws no grade, label or dash, and only idle ping", async () => {
  const card = await draw(BLOATED, { busyPing: false });
  assert.deepEqual(words(card).filter((s) => /grade|busy|^–$|^[A-DF]\+?$/i.test(s)), []);
  assert.deepEqual(pingLine(card), ["Ping 20 ms"]);
});

test("a site that hides busy ping doesn't blame the visitor for it in the ratings", async () => {
  assert.equal(levels(await draw(BLOATED)), "Good Poor Poor", "when shown");
  assert.equal(levels(await draw(BLOATED, { busyPing: false })), "Good Good Good", "when hidden");
});

test("hiding busy ping leaves the rest of the card where it was", async () => {
  const [shown, hidden] = [await draw(link()), await draw(link(), { busyPing: false })];
  const rest = (card: Card) => card.texts.filter((t) => !t.s.startsWith("Ping") && t.s !== "Busy-ping grade" && t.s !== "A+" && t.s !== "").map((t) => `${t.s} ${t.x},${t.y}`);
  assert.deepEqual(rest(hidden), rest(shown));
});

// Ratings

test("three ratings line up under the three figures", async () => {
  const card = await draw(link());
  const at = ["Streaming", "Video calls", "Online games"].map((name) => find(card, name));
  assert.deepEqual(at.map((t) => t.left), [72, 500, 900]);
  assert.equal(new Set(at.map((t) => t.y)).size, 1, "on one line");
});

test("each rating has its own level, in words and in color", async () => {
  const card = await draw(MIXED);
  assert.equal(levels(card), "Good Fair Poor");
  assert.deepEqual(["Streaming", "Video calls", "Online games"].map((name) => badge(card, name).disc.color), ["#0aac23", "#fbb315", "#dc3c3d"]);
});

test("Good is marked with a tick: down, then further up to the right", async () => {
  const { disc, marks } = badge(await draw(MIXED), "Streaming");
  assert.equal(marks.length, 1);
  assert.equal(marks[0]!.lines.length, 1, "one unbroken line");
  const [a, b, c, ...more] = marks[0]!.lines[0]!;
  assert.equal(more.length, 0);
  assert.ok(a![0] < b![0] && b![0] < c![0], "goes left to right");
  assert.ok(b![1] > a![1] && c![1] < a![1], `heights ${a![1]}, ${b![1]}, ${c![1]} (larger is lower)`);
  assert.ok(Math.abs((a![0] + c![0]) / 2 - disc.x) < 0.01, "centered on its dot");
});

test("Fair is marked with a level bar through the middle of its dot", async () => {
  const { disc, marks } = badge(await draw(MIXED), "Video calls");
  assert.equal(marks.length, 1);
  const [[from, to]] = marks[0]!.lines as [[Point, Point]];
  assert.deepEqual([from[1], to[1]], [disc.y, disc.y]);
  assert.ok(from[0] < disc.x && Math.abs(from[0] + to[0] - 2 * disc.x) < 0.01, `from ${from[0]} to ${to[0]} around ${disc.x}`);
});

test("Poor is marked with a cross: two separate lines that meet mid-dot", async () => {
  const { disc, marks } = badge(await draw(MIXED), "Online games");
  const strokes = marks.flatMap((m) => m.lines);
  assert.equal(strokes.length, 2);
  const slopes = strokes.map((line) => {
    assert.equal(line.length, 2);
    const [p, q] = line as [Point, Point];
    assert.ok(Math.abs((p[0] + q[0]) / 2 - disc.x) < 0.01 && Math.abs((p[1] + q[1]) / 2 - disc.y) < 0.01, "crosses the center");
    return Math.sign((q[1] - p[1]) / (q[0] - p[0]));
  });
  assert.deepEqual(slopes.sort(), [-1, 1]);
});

test("marks stay inside their dots, stand out from them, and have round ends", async () => {
  const card = await draw(MIXED);
  for (const name of ["Streaming", "Video calls", "Online games"]) {
    const { disc, marks } = badge(card, name);
    for (const m of marks) {
      for (const [x, y] of m.lines.flat()) assert.ok(Math.hypot(x - disc.x, y - disc.y) + m.width / 2 < disc.r, `${name}: ${x},${y} is in the dot`);
      assert.ok(contrast(m.color, disc.color) >= 3, `${name}: ${m.color} on ${disc.color} is ${contrast(m.color, disc.color).toFixed(2)}:1`);
      assert.deepEqual([m.cap, m.join], ["round", "round"], name);
    }
  }
});

test("a dot is drawn before its mark, so the mark isn't covered", async () => {
  const card = await draw(MIXED);
  // Two dots for speeds; then a dot and its strokes for each rating. A cross takes two.
  assert.deepEqual(card.order.filter((o) => o === "disc" || o === "mark").join(" "), "disc disc disc mark disc mark disc mark mark");
});

test("the level is written beside its dot, not on it", async () => {
  const card = await draw(MIXED);
  for (const name of ["Streaming", "Video calls", "Online games"]) {
    const { disc } = badge(card, name);
    const gap = under(card, name).left - (disc.x + disc.r);
    assert.ok(gap > 0 && gap < 30, `${name}: ${gap} px`);
  }
});

const LEVEL_EDGES: [string, Partial<Result>, string][] = [
  ["15 Mbps is enough for 4K", { download: 15 }, "Good Good Good"],
  ["just under 15 Mbps is HD only", { download: 14.99 }, "Fair Good Good"],
  ["just under 5 Mbps is too slow for HD", { download: 4.99 }, "Poor Good Good"],
  ["just under 4 Mbps up is tight for calls", { upload: 3.99 }, "Good Fair Good"],
  ["just under 1.5 Mbps up is too slow for calls, not games", { upload: 1.49 }, "Good Poor Good"],
  ["51 ms when busy holds up games, not calls", { uploadPing: ping(51) }, "Good Good Fair"],
  ["151 ms when busy holds up both", { uploadPing: ping(151) }, "Good Fair Poor"],
];
test("the ratings drawn follow the limits the site gives", async () => {
  for (const [why, over, want] of LEVEL_EDGES) assert.equal(levels(await draw(link(over))), want, why);
});

// The address. "A local address means nothing to anyone else."

for (const [host, why] of [
  ["speed.example.com", "a public name"],
  ["speed.example.com:8443", "a port, which visitors need"],
] as const) {
  test(`the address is on the card: ${host} (${why})`, async () => {
    const card = await draw(link(), { host });
    const t = find(card, host);
    assert.equal(t.left, 72);
    assert.ok(t.y > under(card, "Streaming").y && t.y < 630, `at the bottom, not ${t.y}`);
  });
}

test("a public name that only looks local is on the card", async () => {
  // Starting or ending like localhost, starting like an IP address, or having digits.
  for (const host of ["localhost.example.com", "notlocalhost", "10.0.0.5.nip.io", "1und1.de"]) find(await draw(link(), { host }), host);
});

test("a local address is left off the card, with or without a port", async () => {
  for (const host of ["localhost", "localhost:5173", "127.0.0.1:8080", "192.168.1.20", "[::1]:8080", "[fe80::1]"]) {
    const card = await draw(link(), { host });
    assert.deepEqual(card.texts.filter((t) => t.y > 530).map((t) => t.s), [], host);
  }
});

// Room for everything. Widths measured with macOS's system font, semibold for names and numbers.

const DIGIT = 0.59; // of the text size: "10,000" at 104 px is 335 px wide
const realWidth = (s: string, size: number) =>
  size * [...s].reduce((sum, ch) => sum + (/[,. :]/.test(ch) ? 0.27 : /[\u3000-\u9fff]/.test(ch) ? 0.95 : size > 100 ? DIGIT : 0.55), 0);

test("a gigabit each way fits, with nothing running together or off the card", async () => {
  const card = await draw(link({ download: 1435, upload: 1435 }), { widthOf: realWidth });
  assert.deepEqual(collisions(card), []);
  for (const t of card.texts) assert.ok(t.left >= 60 && t.right <= 1140, `"${t.s}" spans ${t.left} to ${t.right}`);
});

test("10 gigabit up doesn't run into the grade", async () => {
  assert.deepEqual(collisions(await draw(link({ download: 9400, upload: 10_000 }), { widthOf: realWidth })), []);
});

test("the longest site name the server allows doesn't run into the date", async () => {
  const name = "速度測試社區網絡".repeat(5); // 40 characters, as maxSiteName in server/brand.go
  const card = await draw(link(), { name, widthOf: realWidth });
  assert.deepEqual(collisions(card), []);
});

// Saving a file

/** Stands in for the page's links and object URLs, with a clock that only moves when told. */
function withDownloads(run: (log: string[], tick: (ms: number) => void) => void): void {
  const log: string[] = [];
  let made = 0;
  const { createObjectURL, revokeObjectURL } = URL;
  const put = replaceGlobals({
    document: {
      createElement: (tag: string) => {
        const a = { href: "", download: "", click: () => void log.push(`click ${tag} ${a.href} as ${a.download}`) };
        return a;
      },
    },
  });
  URL.createObjectURL = (data) => `blob:${++made}-${(data as Blob).size}-${(data as Blob).type}`;
  URL.revokeObjectURL = (url) => void log.push(`revoke ${url}`);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    run(log, (ms) => mock.timers.tick(ms));
  } finally {
    mock.timers.reset();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    put();
  }
}

test("saving clicks one link that already has the data and the file name", () => {
  withDownloads((log) => {
    download(new Blob(["a,b"], { type: "text/csv" }), "speed-tests-2026-03-04-1234.csv");
    assert.deepEqual(log, ["click a blob:1-3-text/csv as speed-tests-2026-03-04-1234.csv"]);
  });
});

test("the data is kept for ten minutes, as Safari asks first, then let go once", () => {
  withDownloads((log, tick) => {
    download(new Blob(["x"], { type: "image/png" }), "a.png");
    log.length = 0;
    tick(10 * 60_000 - 1);
    assert.deepEqual(log, [], "just before ten minutes");
    tick(1);
    assert.deepEqual(log, ["revoke blob:1-1-image/png"], "at ten minutes");
    tick(60 * 60_000);
    assert.equal(log.length, 1, "an hour later");
  });
});

test("two files saved a minute apart are each let go in their own time", () => {
  withDownloads((log, tick) => {
    download(new Blob(["1"], { type: "image/png" }), "one.png");
    tick(60_000);
    download(new Blob(["22"], { type: "image/png" }), "two.png");
    log.length = 0;
    tick(9 * 60_000);
    assert.deepEqual(log, ["revoke blob:1-1-image/png"], "ten minutes after the first");
    tick(60_000);
    assert.deepEqual(log, ["revoke blob:1-1-image/png", "revoke blob:2-2-image/png"], "ten minutes after the second");
  });
});
