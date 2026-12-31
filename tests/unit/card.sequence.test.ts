// Cards and downloads that happen twice, at once, out of order, or fail halfway.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import { download, drawCard } from "../../web/card.ts";
import { type Entry, fromHash, load, save, settle, toHash } from "../../web/record.ts";
import { site } from "../../web/site.ts";

const ping = (median: number): Latency => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20 });
const entry = (over: Partial<Entry["result"]> = {}, at = Date.UTC(2026, 5, 15, 9, 30)): Entry => ({
  at,
  result: { download: 94.2, upload: 18.1, ping: ping(20), downloadPing: ping(40), uploadPing: ping(35), ...over },
});

type Op =
  | { op: "rect"; x: number; y: number; w: number; h: number; color: string }
  | { op: "text"; s: string; x: number; y: number; size: number; color: string; align: string }
  | { op: "fill" | "stroke"; path: (string | number)[][]; color: string }
  | { op: "export"; type: string | undefined };

/** Behaves like a canvas where it matters: settings persist, paths build up, and a new size wipes it. */
class FakeCanvas {
  ops: Op[] = [];
  finish: (b: Blob | null) => void = () => assert.fail("toBlob was not called");
  #size = { width: 300, height: 150 };
  get width() { return this.#size.width; }
  set width(v: number) { this.#size.width = v; this.ops = []; }
  get height() { return this.#size.height; }
  set height(v: number) { this.#size.height = v; this.ops = []; }
  getContext(kind: string) {
    assert.equal(kind, "2d");
    if (breaks === "getContext") return null;
    const ops = () => this.ops;
    let path: (string | number)[][] = [];
    const size = () => Number(/(\d+)px/.exec(c.font)![1]);
    const c = {
      font: "10px sans-serif", fillStyle: "#000000", strokeStyle: "#000000", textAlign: "start", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
      fillRect: (x: number, y: number, w: number, h: number) => void ops().push({ op: "rect", x, y, w, h, color: c.fillStyle }),
      fillText(s: string, x: number, y: number) {
        if (breaks && breaks === s) throw new Error(`cannot draw ${s}`);
        ops().push({ op: "text", s, x, y, size: size(), color: c.fillStyle, align: c.textAlign });
      },
      measureText: (s: string) => ({ width: s.length * size() * 0.5 }),
      beginPath: () => { path = []; },
      arc: (x: number, y: number, r: number) => void path.push(["arc", x, y, r]),
      roundRect: (x: number, y: number, w: number, h: number) => void path.push(["round", x, y, w, h]),
      moveTo: (x: number, y: number) => void path.push(["move", x, y]),
      lineTo: (x: number, y: number) => void path.push(["line", x, y]),
      fill: () => void ops().push({ op: "fill", path: [...path], color: c.fillStyle }),
      stroke: () => void ops().push({ op: "stroke", path: [...path], color: c.strokeStyle }),
    };
    return c;
  }
  toBlob(done: (b: Blob | null) => void, type?: string) {
    if (breaks === "toBlob") throw new Error("The canvas is tainted");
    this.ops.push({ op: "export", type });
    this.finish = done;
  }
}

let breaks = "";
let canvases: FakeCanvas[] = [];
let clicks: { href: string; name: string; freed: string[] }[] = [];
let made: { url: string; data: Blob }[] = [];
let freed: string[] = [];
let undo: (() => void)[] = [];

function stub(target: object, key: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  undo.push(() => { before ? Object.defineProperty(target, key, before) : Reflect.deleteProperty(target, key); });
}
const at = (host: string) => stub(globalThis, "location", { host, hostname: host.replace(/:\d+$/, "") });
function zone(name: string) {
  const before = process.env.TZ;
  process.env.TZ = name;
  undo.push(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
}

beforeEach(() => {
  [breaks, canvases, clicks, made, freed, undo] = ["", [], [], [], [], []];
  at("speed.example.com");
  zone("UTC");
  stub(site, "name", "Speed test");
  stub(site, "busyPing", true);
  stub(globalThis, "document", {
    createElement(tag: string) {
      if (tag === "canvas") return canvases[canvases.push(new FakeCanvas()) - 1];
      assert.equal(tag, "a");
      const a = { href: "", download: "", click: () => void clicks.push({ href: a.href, name: a.download, freed: [...freed] }) };
      return a;
    },
  });
  stub(URL, "createObjectURL", (data: Blob) => {
    if (breaks === "createObjectURL") throw new Error("out of memory");
    const url = `blob:test/${made.length + 1}`;
    made.push({ url, data });
    return url;
  });
  stub(URL, "revokeObjectURL", (url: string) => void freed.push(url));
  // The visitor's own language decides the wording of dates; fix it here.
  const original = Date.prototype.toLocaleString;
  stub(Date.prototype, "toLocaleString", function (this: Date, locale?: string, options?: Intl.DateTimeFormatOptions) {
    return original.call(this, locale ?? "en-US", options).replace(/\s/g, " ");
  });
});
afterEach(() => {
  mock.timers.reset();
  for (const f of undo.reverse()) f();
});

const png = (text = "png") => new Blob([text], { type: "image/png" });
/** Draws a card to the end and returns what is on it. */
async function drawn(e: Entry): Promise<Op[]> {
  const card = drawCard(e);
  const canvas = canvases.at(-1)!;
  canvas.finish(png());
  await card;
  return canvas.ops;
}
const texts = (ops: Op[]) => ops.filter((o) => o.op === "text");
const words = (ops: Op[]) => texts(ops).map((o) => o.s);
const find = (ops: Op[], s: string) => texts(ops).find((o) => o.s === s) ?? assert.fail(`"${s}" is not on the card: ${words(ops).join(" | ")}`);
const pingLine = (ops: Op[]) => words(ops).filter((s) => s.startsWith("Ping "));
const dateOn = (ops: Op[]) => texts(ops).filter((o) => o.align === "right").map((o) => o.s);

// --- Order of drawing

test("the canvas gets its size before anything is drawn, as resizing wipes it", async () => {
  const ops = await drawn(entry());
  assert.deepEqual([canvases[0]!.width, canvases[0]!.height], [1200, 630]);
  assert.deepEqual(ops[0], { op: "rect", x: 0, y: 0, w: 1200, h: 630, color: "#121212" });
});

test("no box is painted over words that are already there", async () => {
  const ops = await drawn(entry());
  ops.forEach((box, i) => {
    if (box.op !== "rect") return;
    const hidden = texts(ops.slice(0, i)).filter((t) => t.y > box.y && t.y - t.size < box.y + box.h);
    assert.deepEqual(hidden.map((t) => t.s), [], `box at y ${box.y} covers words`);
  });
});

test("the image is exported once, as PNG, after the last stroke", async () => {
  const ops = await drawn(entry());
  assert.deepEqual(ops.filter((o) => o.op === "export"), [{ op: "export", type: "image/png" }]);
  assert.equal(ops.at(-1)!.op, "export");
});

test("only the date is right-aligned: the words after it go back to the left", async () => {
  const right = texts(await drawn(entry())).filter((o) => o.align !== "left");
  assert.deepEqual(right.map(({ s, x }) => [s, x]), [["Jun 15, 2026, 9:30 AM", 1128]]);
});

test("a colored dot doesn't color the label after it", async () => {
  const ops = await drawn(entry());
  for (const [label, dot] of [["Download", "#338ced"], ["Upload", "#e76624"]] as const) {
    const i = ops.indexOf(find(ops, label));
    const before = ops[i - 1]!;
    assert.deepEqual([before.op, "color" in before && before.color], ["fill", dot], `${label} dot`);
    assert.equal(find(ops, label).color, "#a6a6a6", `${label} label`);
  }
});

test("a unit starts after its number, measured at the number's own size", async () => {
  const ops = await drawn(entry({ download: 1435, upload: 9.4 }));
  const units = texts(ops).filter((o) => o.s === "Mbps");
  assert.equal(units.length, 2);
  ["1,435", "9.4"].forEach((s, i) => {
    const n = find(ops, s);
    const gap = units[i]!.x - (n.x + s.length * n.size * 0.5);
    assert.ok(gap > 0 && gap <= 20, `${s}: the unit is ${gap} px after the number`);
  });
});

// --- Marks: each level after a different one, on the same canvas

const COLOR = { Good: "#0aac23", Fair: "#fbb315", Poor: "#dc3c3d" };
const LEVELS: [string, Partial<Entry["result"]>, (keyof typeof COLOR)[]][] = [
  ["a fair rating between two good ones", { download: 100, upload: 2 }, ["Good", "Fair", "Good"]],
  ["two poor ratings after a good one", { download: 100, upload: 0.5 }, ["Good", "Poor", "Poor"]],
  ["a poor rating after two fair ones", { download: 10, upload: 10, ping: ping(200), downloadPing: null, uploadPing: null }, ["Fair", "Fair", "Poor"]],
  ["a good rating between a poor and a fair one", { download: 4.5, upload: 4.5, ping: ping(80), downloadPing: null, uploadPing: null }, ["Poor", "Good", "Fair"]],
];
for (const [name, result, levels] of LEVELS)
  test(`${name}: each has its own word, color and mark`, async () => {
    const ops = await drawn(entry(result));
    const shown = texts(ops).filter((o) => o.s in COLOR);
    assert.deepEqual(shown.map((o) => o.s), levels);
    const dots = ops.filter((o) => o.op === "fill").slice(-3);
    assert.deepEqual(dots.map((o) => o.color), levels.map((l) => COLOR[l]));
    // White on green and red, near-black on yellow. A cross takes two strokes.
    const strokes = ops.filter((o) => o.op === "stroke");
    assert.deepEqual(strokes.map((o) => o.color), levels.flatMap((l) => (l === "Fair" ? ["#0b0b0b"] : l === "Poor" ? ["#ffffff", "#ffffff"] : ["#ffffff"])));
  });

test("each stroke of a mark holds only its own points, inside the dot painted before it", async () => {
  const ops = await drawn(entry({ download: 100, upload: 0.5 }));
  let dot: Op | undefined;
  let strokes = 0;
  for (const o of ops) {
    if (o.op === "fill") {
      assert.equal(o.path.length, 1, "a dot is one circle");
      dot = o;
    }
    if (o.op !== "stroke") continue;
    strokes++;
    assert.deepEqual(o.path.map((p) => p[0]), strokes === 1 ? ["move", "line", "line"] : ["move", "line"], `stroke ${strokes}`);
    assert.ok(dot?.op === "fill", `stroke ${strokes} has a dot under it`);
    const [, cx, cy, r] = dot.path[0] as [string, number, number, number];
    for (const [, x, y] of o.path as [string, number, number][]) assert.ok(Math.hypot(x - cx, y - cy) < r, `stroke ${strokes}: ${x},${y} is outside the dot`);
  }
  assert.equal(strokes, 5);
});

// --- Twice, at once, out of order

test("the same result drawn twice gives the same card, on a new canvas", async () => {
  const e = entry();
  const first = await drawn(e);
  assert.deepEqual(await drawn(e), first);
  assert.equal(canvases.length, 2);
});

test("drawing doesn't change the result it is given", async () => {
  const e = entry();
  const before = structuredClone(e);
  Object.values(e.result).forEach((v) => Object.freeze(v));
  Object.freeze(e.result);
  await drawn(Object.freeze(e));
  assert.deepEqual(e, before);
});

test("a result that changes while the image is being made doesn't reach the card", async () => {
  const e = entry();
  const card = drawCard(e);
  e.result.download = 1;
  e.at = 0;
  canvases[0]!.finish(png());
  await card;
  assert.ok(words(canvases[0]!.ops).includes("94.2"));
  assert.deepEqual(dateOn(canvases[0]!.ops), ["Jun 15, 2026, 9:30 AM"]);
});

test("the card isn't ready until the browser has made the image, and is that very image", async () => {
  const card = drawCard(entry());
  let state = "waiting";
  void card.then(() => { state = "ready"; });
  await new Promise(setImmediate);
  assert.equal(state, "waiting");
  const image = png();
  canvases[0]!.finish(image);
  assert.equal(await card, image);
});

test("two cards at once that finish in reverse each get their own image", async () => {
  const [a, b] = [drawCard(entry({ download: 11.1 })), drawCard(entry({ download: 22.2 }))];
  const [imageA, imageB] = [png("a"), png("b")];
  canvases[1]!.finish(imageB);
  assert.equal(await b, imageB);
  canvases[0]!.finish(imageA);
  assert.equal(await a, imageA);
  assert.deepEqual(canvases.map((c) => words(c.ops).filter((s) => /^(11\.1|22\.2)$/.test(s))), [["11.1"], ["22.2"]]);
});

test("a card that fails doesn't take down the one being made beside it", async () => {
  const [bad, good] = [drawCard(entry()), drawCard(entry())];
  canvases[0]!.finish(null);
  await assert.rejects(bad, { message: "The image couldn't be created" });
  const image = png();
  canvases[1]!.finish(image);
  assert.equal(await good, image);
});

test("a card without busy ping between two with it takes nothing from them", async () => {
  const full = await drawn(entry());
  const idle = await drawn(entry({ downloadPing: null, uploadPing: null }));
  assert.deepEqual(pingLine(idle), ["Ping 20 ms"]);
  assert.equal(find(idle, "–").x, find(full, "A").x);
  assert.deepEqual(await drawn(entry()), full);
});

test("hiding busy ping takes the grade and the busy figure off the next card", async () => {
  assert.deepEqual(pingLine(await drawn(entry())), ["Ping 20 ms idle, 40 ms when busy"]);
  site.busyPing = false;
  const ops = await drawn(entry());
  assert.deepEqual(pingLine(ops), ["Ping 20 ms"]);
  assert.deepEqual(words(ops).filter((s) => /grade|^–$|^A$/.test(s)), []);
});

test("the address is the one the page has when the card is drawn", async () => {
  const seen: string[][] = [];
  for (const host of ["localhost:8080", "speed.example.com:8443", "192.168.1.5:8080", "other.example.org"]) {
    at(host);
    seen.push(texts(await drawn(entry())).filter((o) => o.y > 560).map((o) => o.s));
  }
  assert.deepEqual(seen, [[], ["speed.example.com:8443"], [], ["other.example.org"]]);
});

// --- A test that was cut short

for (const [name, result, line, grade] of [
  ["only the upload phase", { downloadPing: null, uploadPing: ping(95) }, "Ping 20 ms idle, 95 ms when busy", "C"],
  ["only the download phase", { downloadPing: ping(75), uploadPing: null }, "Ping 20 ms idle, 75 ms when busy", "B"],
] as const)
  test(`pings from ${name} still give a busy figure and grade`, async () => {
    const ops = await drawn(entry(result));
    assert.deepEqual(pingLine(ops), [line]);
    assert.equal(find(ops, grade).size, 104);
  });

test("a connection that carried nothing shows zeros, not blanks", async () => {
  const ops = await drawn(entry({ download: 0, upload: 0 }));
  assert.deepEqual(texts(ops).filter((o) => o.size === 104).map((o) => o.s), ["0.00", "0.00", "A"]);
  assert.deepEqual(words(ops).filter((s) => s in COLOR), ["Poor", "Poor", "Poor"]);
});

// --- Failure and trying again

test("an export that throws comes back as a rejection, not a crash at the call", async () => {
  breaks = "toBlob";
  let card: Promise<Blob> | undefined;
  assert.doesNotThrow(() => { card = drawCard(entry()); });
  await assert.rejects(card!, { message: "The canvas is tainted" });
});

// getContext gives null when a phone has no canvas memory left. Share.svelte shows e.message as it is.
test("no drawing surface gives the same readable error", async () => {
  breaks = "getContext";
  await assert.rejects(async () => drawCard(entry()), { message: "The image couldn't be created" });
});

test("a card that breaks halfway is never exported, and the next one is whole", async () => {
  const whole = await drawn(entry());
  breaks = "Upload";
  await assert.rejects(async () => drawCard(entry()), { message: "cannot draw Upload" });
  assert.deepEqual(canvases[1]!.ops.filter((o) => o.op === "export"), []);
  breaks = "";
  assert.deepEqual(await drawn(entry()), whole);
});

test("saving again after a failed image works", async () => {
  const first = drawCard(entry());
  canvases[0]!.finish(null);
  await assert.rejects(first, (e) => e instanceof Error && e.message === "The image couldn't be created");
  const second = drawCard(entry());
  const image = png();
  canvases[1]!.finish(image);
  assert.equal(await second, image);
});

// --- Reload

test("a result opened again from its link gives the same card", async () => {
  const live = settle({ ...entry({ download: 94.237, upload: 18.054, ping: ping(9.949) }), name: "Kitchen" });
  const reopened = fromHash(toHash(live));
  assert.ok(reopened);
  assert.equal(reopened.name, undefined);
  assert.deepEqual(await drawn(reopened), await drawn(live));
});

test("a named result reloaded from history gives the same card, without the name", async () => {
  const live = settle({ ...entry({ upload: 0.946 }), name: "Kitchen" });
  let saved: string | null = null;
  const store = { getItem: () => saved, setItem: (_: string, v: string) => { saved = v; } };
  assert.equal(save(store, [live]), true);
  const [reloaded] = load(store);
  assert.equal(reloaded?.name, "Kitchen");
  const ops = await drawn(reloaded!);
  assert.deepEqual(ops, await drawn(live));
  assert.deepEqual(words(ops).filter((s) => s.includes("Kitchen")), []);
});

// --- Clocks

test("the card shows when the test ran, wherever the clock has jumped since", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2031, 0, 1) });
  assert.deepEqual(dateOn(await drawn(entry())), ["Jun 15, 2026, 9:30 AM"]);
  mock.timers.setTime(Date.UTC(2001, 0, 1));
  assert.deepEqual(dateOn(await drawn(entry())), ["Jun 15, 2026, 9:30 AM"]);
});

test("a device whose clock was reset to 1970 gets that date, not today's", async () => {
  assert.deepEqual(dateOn(await drawn(entry({}, 0))), ["Jan 1, 1970, 12:00 AM"]);
});

const TIMES: [string, string, [string, string][]][] = [
  ["the hour skipped in spring", "America/New_York", [["2026-03-08T06:59Z", "Mar 8, 2026, 1:59 AM"], ["2026-03-08T07:00Z", "Mar 8, 2026, 3:00 AM"]]],
  ["the hour repeated in autumn", "America/New_York", [["2026-11-01T05:30Z", "Nov 1, 2026, 1:30 AM"], ["2026-11-01T06:30Z", "Nov 1, 2026, 1:30 AM"], ["2026-11-01T07:30Z", "Nov 1, 2026, 2:30 AM"]]],
  ["a new year that starts before UTC's", "Pacific/Auckland", [["2026-12-31T10:59Z", "Dec 31, 2026, 11:59 PM"], ["2026-12-31T11:00Z", "Jan 1, 2027, 12:00 AM"]]],
];
for (const [name, tz, times] of TIMES)
  test(`local time is right across ${name}`, async () => {
    zone(tz);
    const shown: string[][] = [];
    for (const [utc] of times) shown.push(dateOn(await drawn(entry({}, Date.parse(utc)))));
    assert.deepEqual(shown, times.map(([, local]) => [local]));
  });

test("a visitor who travels gets the time where they are now", async () => {
  await drawn(entry());
  zone("Asia/Tokyo");
  assert.deepEqual(dateOn(await drawn(entry())), ["Jun 15, 2026, 6:30 PM"]);
});

// --- Downloads

const MINUTE = 60_000;

test("the link has its address and file name before it is clicked, and is clicked once", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const data = png();
  download(data, "speed-test-2026-06-15-0930.png");
  assert.deepEqual(clicks, [{ href: "blob:test/1", name: "speed-test-2026-06-15-0930.png", freed: [] }]);
  assert.equal(made.length, 1);
  assert.equal(made[0]!.data, data);
});

test("the data is still there just before 10 minutes, for a visitor slow to answer Safari", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  download(png(), "a.png");
  mock.timers.tick(10 * MINUTE - 1);
  assert.deepEqual(freed, []);
});

test("the data is freed at 10 minutes, once", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  download(png(), "a.png");
  mock.timers.tick(10 * MINUTE);
  assert.deepEqual(freed, ["blob:test/1"]);
  mock.timers.tick(60 * MINUTE);
  assert.deepEqual(freed, ["blob:test/1"]);
});

test("a second download neither shortens nor extends the first one's time", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  download(png(), "a.png");
  mock.timers.tick(6 * MINUTE);
  download(png(), "b.csv");
  assert.deepEqual(clicks.map((c) => [c.href, c.name]), [["blob:test/1", "a.png"], ["blob:test/2", "b.csv"]]);
  mock.timers.tick(4 * MINUTE);
  assert.deepEqual(freed, ["blob:test/1"]);
  mock.timers.tick(6 * MINUTE - 1);
  assert.deepEqual(freed, ["blob:test/1"]);
  mock.timers.tick(1);
  assert.deepEqual(freed, ["blob:test/1", "blob:test/2"]);
});

test("a double click on the same file saves it twice and frees both copies", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const data = png();
  download(data, "a.png");
  download(data, "a.png");
  assert.deepEqual(clicks.map((c) => c.href), ["blob:test/1", "blob:test/2"]);
  mock.timers.tick(10 * MINUTE);
  assert.deepEqual(freed, ["blob:test/1", "blob:test/2"]);
});

test("data the browser can't hold is an error, with no empty file and nothing to free; the next one works", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  breaks = "createObjectURL";
  assert.throws(() => download(png(), "a.png"), { message: "out of memory" });
  mock.timers.tick(10 * MINUTE);
  assert.deepEqual([clicks, freed], [[], []]);
  breaks = "";
  download(png(), "b.png");
  assert.deepEqual(clicks.map((c) => [c.href, c.name]), [["blob:test/1", "b.png"]]);
});
