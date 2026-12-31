// The share image and file saving, fed with whatever a tampered link, a full
// disk or a strange browser can produce.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import { download, drawCard } from "../../web/card.ts";
import { decode, encode, type Entry, settle } from "../../web/record.ts";
import { site } from "../../web/site.ts";

const W = 1200;
const H = 630;

// ---------- A canvas that writes down what it is told ----------

interface Drawn { s: string; left: number; right: number; y: number; size: number; color: string }
interface Shape { kind: "dot" | "line" | "rect" | "box"; color: string; x: number; y: number; box?: number[]; points?: number[][] }

/** Widths as shares of the font size, measured from macOS's system font. */
const charWidth = (ch: string) =>
  ch === "1" ? 0.46 : /\d/.test(ch) ? 0.631 : /[,. ]/.test(ch) ? 0.24 : /[\u3000-\u9fff\uac00-\ud7af]/.test(ch) ? 1 : /[MWmw]/.test(ch) ? 0.87 : 0.53;
const widthOf = (s: string, size: number) => [...s].reduce((sum, ch) => sum + charWidth(ch) * size, 0);

type ToBlob = (done: (b: Blob | null) => void, type?: string) => void;
class Canvas {
  width = 300;
  height = 150;
  texts: Drawn[] = [];
  shapes: Shape[] = [];
  /** Everything, in order, for comparing two cards. */
  log: string[] = [];
  readonly toBlob: ToBlob;
  readonly hasContext: boolean;
  constructor(toBlob: ToBlob, hasContext: boolean) {
    this.toBlob = toBlob;
    this.hasContext = hasContext;
  }
  getContext() {
    if (!this.hasContext) return null;
    const { texts, shapes, log } = this;
    let path: number[][] = [];
    let round = false;
    const size = () => +/(\d+)px/.exec(c.font)![1]!;
    const c = {
      font: "10px sans-serif", fillStyle: "#000000", strokeStyle: "#000000", textAlign: "left", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
      measureText: (s: string) => ({ width: widthOf(s, size()) }),
      fillText(s: string, x: number, y: number, maxWidth = Infinity) {
        const width = Math.min(widthOf(s, size()), maxWidth);
        const left = c.textAlign === "right" ? x - width : x;
        texts.push({ s, left, right: left + width, y, size: size(), color: c.fillStyle });
        log.push(`text ${s} ${x} ${y} ${c.font} ${c.fillStyle} ${c.textAlign}`);
      },
      fillRect(...box: number[]) {
        shapes.push({ kind: "rect", color: c.fillStyle, x: box[0]!, y: box[1]!, box });
        log.push(`rect ${box} ${c.fillStyle}`);
      },
      beginPath: () => { path = []; round = false; },
      roundRect: (...box: number[]) => { path.push(box); round = true; },
      arc: (x: number, y: number) => void path.push([x, y]),
      moveTo: (x: number, y: number) => void path.push([x, y]),
      lineTo: (x: number, y: number) => void path.push([x, y]),
      fill() {
        shapes.push({ kind: round ? "box" : "dot", color: c.fillStyle, x: path[0]![0]!, y: path[0]![1]! });
        log.push(`${round ? "box" : "dot"} ${path} ${c.fillStyle}`);
      },
      stroke() {
        shapes.push({ kind: "line", color: c.strokeStyle, x: path[0]![0]!, y: path[0]![1]!, points: path });
        log.push(`line ${path} ${c.strokeStyle}`);
      },
    };
    return c;
  }
}

interface Anchor { href: string; download: string; click(): void }
let canvases: Canvas[] = [];
let anchors: Anchor[] = [];
let clicks: { href: string; download: string }[] = [];
let onClick = () => {};
let hasContext = true;
let toBlob: ToBlob;
const PNG = new Blob(["png"], { type: "image/png" });

const globals = ["document", "location"] as const;
const before = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
const zone = process.env.TZ;
const brand = { ...site };

const visit = (url: string) => Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(url) });

const toLocaleString = Date.prototype.toLocaleString;
beforeEach(() => {
  process.env.TZ = "UTC";
  // The same dates on every computer, whatever its language.
  mock.method(Date.prototype, "toLocaleString", function (this: Date, _: unknown, options: Intl.DateTimeFormatOptions) {
    return toLocaleString.call(this, "en-US", options);
  });
  canvases = [];
  anchors = [];
  clicks = [];
  onClick = () => {};
  hasContext = true;
  toBlob = (done) => done(PNG);
  visit("https://speed.example.com/");
  const createElement = (tag: string) => {
    if (tag === "canvas") {
      const canvas = new Canvas((done, type) => toBlob(done, type), hasContext);
      canvases.push(canvas);
      return canvas;
    }
    assert.equal(tag, "a", "an element the card has no use for");
    const a: Anchor = { href: "", download: "", click() { clicks.push({ href: a.href, download: a.download }); onClick(); } };
    anchors.push(a);
    return a;
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement } });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  Object.assign(site, brand);
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  globals.forEach((key, i) => {
    if (before[i]) Object.defineProperty(globalThis, key, before[i]);
    else Reflect.deleteProperty(globalThis, key);
  });
});

// ---------- Reading a card back ----------

async function draw(entry: Entry): Promise<Canvas> {
  await drawCard(entry);
  return canvases.at(-1)!;
}
/** Opens a link's text the way the page does. */
function open(text: string): Entry {
  const entry = decode(text);
  assert.ok(entry, `the page itself refuses ${text}`);
  return entry;
}
const strings = (c: Canvas) => c.texts.map((t) => t.s);
/** What is written right after a label. */
const after = (c: Canvas, label: string) => {
  const i = strings(c).indexOf(label);
  assert.notEqual(i, -1, `no “${label}” on the card: ${strings(c).join(" | ")}`);
  return c.texts[i + 1]!.s;
};
const pingLine = (c: Canvas) => strings(c).find((s) => s.startsWith("Ping "));
const RATINGS = ["Streaming", "Video calls", "Online games"];
const levels = (c: Canvas) => RATINGS.map((name) => after(c, name)).join(" ");

const ping = (median: number, over: Partial<Latency> = {}): Latency => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20, ...over });
const AT = Date.UTC(2026, 11, 28, 9, 30);
const entry = (over: Partial<Entry["result"]> = {}): Entry => ({
  at: AT, result: { ping: ping(20), download: 200, upload: 20, downloadPing: ping(25), uploadPing: ping(28), ...over },
});

/** The same "random" numbers every run. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** Entries a link could hold, from dead slow to absurd, up to `top` Mbps. */
function* anyEntries(seed: number, count: number, top = 1_000_000): Generator<Entry> {
  const random = seeded(seed);
  const upTo = (max: number) => +(max ** random() * random()).toFixed(2);
  const latency = (): Latency => {
    const [min, median, max] = [upTo(100_000), upTo(100_000), upTo(100_000)].sort((a, b) => a - b) as [number, number, number];
    const n = 1 + Math.floor(random() * 100);
    return { min, median, max, jitter: upTo(1000), spikes: Math.floor(random() * (n + 1)), count: n };
  };
  for (let i = 0; i < count; i++) {
    yield {
      at: Math.floor(random() * 36 ** 9),
      result: {
        ping: latency(), download: upTo(top), upload: upTo(top),
        downloadPing: random() < 0.25 ? null : latency(), uploadPing: random() < 0.25 ? null : latency(),
      },
    };
  }
}

// ---------- Tampered and extreme links ----------

test("a link where everything is zero still gives an honest card", async () => {
  const c = await draw(open("1_0_0_0_0,0,0,0,0,1_n_n"));
  assert.equal(after(c, "Download"), "0.00");
  assert.equal(after(c, "Upload"), "0.00");
  assert.equal(after(c, "Busy-ping grade"), "–");
  assert.equal(pingLine(c), "Ping 0.0 ms");
  assert.equal(levels(c), "Poor Poor Poor");
});

test("a link with every number at its limit is written out in full", async () => {
  const most = "100000,100000,100000,100000,1,1";
  const c = await draw(open(`1_zzzzzzzzz_1000000_1000000_${most}_${most}_${most}`));
  assert.equal(after(c, "Download"), "1,000,000");
  assert.equal(after(c, "Upload"), "1,000,000");
  assert.equal(pingLine(c), "Ping 100,000 ms idle, 100,000 ms when busy");
  assert.equal(levels(c), "Good Poor Poor");
});

for (const [what, at, year] of [["first", "0", "1970"], ["last", "zzzzzzzzz", "5188"]] as const) {
  test(`the ${what} moment a link can hold is dated ${year}`, async () => {
    const c = await draw(open(`1_${at}_50_50_20,20,20,0,0,20_n_n`));
    const date = c.texts[0]!;
    assert.match(date.s, new RegExp(year));
    assert.equal(Math.round(date.right), W - 72, "the date ends at the right margin");
  });
}

test("numbers padded with zeros are drawn without them", async () => {
  const c = await draw(open("1_mjq2k1c0_000000094.20_000000005_000000022,21,30,1,0,20_n_n"));
  assert.equal(after(c, "Download"), "94.2");
  assert.equal(after(c, "Upload"), "5.0");
  assert.equal(pingLine(c), "Ping 22 ms");
});

test("speeds next to a rounding step are never drawn with the wrong digits", async () => {
  const cases: [string, string][] = [["0.01", "0.01"], ["0.99", "0.99"], ["1", "1.0"], ["99.94", "99.9"], ["99.95", "100"], ["999.99", "1,000"], ["9999.5", "10,000"]];
  for (const [sent, shown] of cases) {
    const c = await draw(open(`1_0_${sent}_${sent}_20,20,20,0,0,20_n_n`));
    assert.deepEqual([after(c, "Download"), after(c, "Upload")], [shown, shown], `${sent} Mbps`);
  }
});

test("pings next to a rounding step are drawn right, idle and busy", async () => {
  const cases: [string, string][] = [["0.01", "0.0"], ["9.94", "9.9"], ["9.95", "10"], ["999.5", "1,000"]];
  for (const [sent, shown] of cases) {
    const p = `${sent},${sent},${sent},0,0,20`;
    const c = await draw(open(`1_0_50_50_${p}_${p}_n`));
    assert.equal(pingLine(c), `Ping ${shown} ms idle, ${shown} ms when busy`, `${sent} ms`);
  }
});

test("a busy ping far below the idle one is shown as it is, and isn't a bad grade", async () => {
  const c = await draw(entry({ ping: ping(90_000), downloadPing: ping(1), uploadPing: ping(2) }));
  assert.equal(pingLine(c), "Ping 90,000 ms idle, 2.0 ms when busy");
  assert.equal(after(c, "Busy-ping grade"), "A+");
});

test("the grade on the card changes exactly at each limit, and stops at F", async () => {
  const cases: [number, string][] = [
    [4.99, "A+"], [5, "A"], [29.99, "A"], [30, "B"], [59.99, "B"], [60, "C"], [199.99, "C"], [200, "D"], [399.99, "D"], [400, "F"], [100_000, "F"],
  ];
  for (const [added, grade] of cases) {
    const c = await draw(entry({ ping: ping(0), downloadPing: null, uploadPing: ping(added) }));
    assert.equal(after(c, "Busy-ping grade"), grade, `${added} ms added`);
  }
});

for (const only of ["downloadPing", "uploadPing"] as const) {
  test(`with ${only} alone, the card still has a grade and a busy ping`, async () => {
    const c = await draw(entry({ downloadPing: null, uploadPing: null, [only]: ping(320) }));
    assert.equal(after(c, "Busy-ping grade"), "D");
    assert.equal(pingLine(c), "Ping 20 ms idle, 320 ms when busy");
  });
}

test("a busy ping of zero is a measurement, not a missing one", async () => {
  const c = await draw(entry({ ping: ping(0), downloadPing: ping(0), uploadPing: null }));
  assert.equal(after(c, "Busy-ping grade"), "A+");
  assert.equal(pingLine(c), "Ping 0.0 ms idle, 0.0 ms when busy");
});

test("where every ping spiked, the card doesn't call calls and games good", async () => {
  const c = await draw(open("1_0_500_500_20,20,100000,0,1,1_n_n"));
  assert.equal(levels(c), "Good Fair Fair");
});

test("a site that hides busy ping leaves no trace of it, however bad the link says it is", async () => {
  site.busyPing = false;
  const c = await draw(entry({ downloadPing: ping(100_000, { spikes: 20 }), uploadPing: ping(100_000, { spikes: 20 }) }));
  assert.equal(pingLine(c), "Ping 20 ms");
  assert.doesNotMatch(strings(c).join("\n"), /busy|grade|100,000|–/i);
  assert.equal(levels(c), "Good Good Good");
});

// ---------- Names and addresses ----------

test("the private name of a test is never drawn", async () => {
  const text = encode(entry());
  const plain = (await draw(open(text))).log;
  for (const name of ["Mum's bedroom", "<img src=x onerror=alert(1)>", "\u202egnp.exe", "🏠".repeat(30), "%F0%9F", "\ud800"]) {
    assert.deepEqual((await draw({ ...entry(), name })).log, plain, JSON.stringify(name));
  }
});

test("a site name full of markup is drawn as plain text, once and whole", async () => {
  site.name = `</title><script>"&amp;'\u202e`;
  const c = await draw(entry());
  assert.equal(strings(c).filter((s) => s === site.name).length, 1);
  assert.equal(c.texts[1]!.s, site.name);
});

for (const host of ["localhost", "127.0.0.1", "192.168.1.20", "[::1]", "[fd00::1234]"]) {
  test(`the local address ${host} is left out, port and all`, async () => {
    visit(`http://${host}:8080/`);
    const c = await draw(entry());
    assert.equal(c.texts.at(-1)!.s, "Good", "the last thing written is a rating");
    assert.ok(!strings(c).some((s) => s.includes("8080") || s.includes(host)), strings(c).join(" | "));
  });
}

for (const [host, why] of [
  ["localhost.example.com", "only starts like a local one"],
  ["my-localhost", "only ends like a local one"],
  ["10.0.0.1.nip.io", "starts with an IP address"],
  ["xn--bcher-kva.example", "is an international name"],
] as const) {
  test(`${host} is shown, as it ${why}`, async () => {
    visit(`https://${host}:8443/`);
    const last = (await draw(entry())).texts.at(-1)!;
    assert.deepEqual([last.s, last.left, last.y], [`${host}:8443`, 72, 592]);
  });
}

test("passwords, paths and other tests in the address stay off the card", async () => {
  visit("https://chris:hunter2@speed.example.com/private/path?token=abc#r=1_0_7.77_7.77_7,7,7,0,0,7_n_n");
  const c = await draw(entry());
  assert.equal(c.texts.at(-1)!.s, "speed.example.com");
  assert.doesNotMatch(strings(c).join("\n"), /chris|hunter2|private|token|#|7\.77/);
});

// ---------- A browser that can't make the image ----------

test("an image the browser couldn't make is an error a visitor can read", async () => {
  toBlob = (done) => done(null);
  await assert.rejects(drawCard(entry()), (e) => e instanceof Error && e.message === "The image couldn't be created");
});

test("after a failed image, the next try starts afresh and works", async () => {
  toBlob = (done) => done(null);
  await assert.rejects(drawCard(entry()));
  toBlob = (done) => done(PNG);
  assert.equal(await drawCard(entry()), PNG);
  assert.equal(canvases.length, 2);
  assert.deepEqual(canvases[1]!.log, canvases[0]!.log);
});

test("a browser that blocks reading the canvas gives a rejection, not a crash", async () => {
  const blocked = new Error("The operation is insecure");
  toBlob = () => { throw blocked; };
  let result: Promise<Blob> | undefined;
  assert.doesNotThrow(() => void (result = drawCard(entry())), "it must fail through the promise");
  await assert.rejects(result!, blocked);
});

test("a browser out of canvas memory gives an error a visitor can read", async () => {
  hasContext = false;
  await assert.rejects(async () => drawCard(entry()), { message: "The image couldn't be created" });
});

test("two images made at once, finishing in the wrong order, aren't mixed up", async () => {
  const waiting: ((b: Blob | null) => void)[] = [];
  toBlob = (done) => void waiting.push(done);
  const both = [drawCard(entry({ download: 111 })), drawCard(entry({ download: 222 }))];
  const [first, second] = [new Blob(["1"]), new Blob(["2"])];
  waiting[1]!(second);
  waiting[0]!(first);
  assert.deepEqual((await Promise.all(both)).map((b) => (b === first ? 1 : b === second ? 2 : 0)), [1, 2]);
  assert.deepEqual(canvases.map((c) => after(c, "Download")), ["111", "222"]);
});

test("the picture is taken once, as a PNG, when everything is on it", async () => {
  const taken: [number, string | undefined][] = [];
  toBlob = (done, type) => {
    taken.push([canvases[0]!.log.length, type]);
    done(PNG);
  };
  const c = await draw(entry());
  assert.deepEqual(taken, [[c.log.length, "image/png"]]);
  assert.ok(c.log.length > 20, "a card has more on it than this");
});

// ---------- Always true, whatever the link says ----------

test("always: no NaN, undefined, null, Infinity or exponent is ever drawn", async () => {
  for (const e of anyEntries(1, 400)) {
    for (const s of strings(await draw(e))) assert.doesNotMatch(s, /NaN|undefined|null|Infinity|Invalid|\de[+-]?\d|-\d/, `“${s}” from ${encode(e)}`);
  }
});

test("always: the speeds drawn are the speeds measured, to the digits shown", async () => {
  for (const e of anyEntries(2, 400)) {
    const c = await draw(e);
    for (const [label, real] of [["Download", e.result.download], ["Upload", e.result.upload]] as const) {
      const shown = after(c, label);
      const digits = shown.split(".")[1]?.length ?? 0;
      assert.ok(Math.abs(+shown.replaceAll(",", "") - real) <= 0.5 / 10 ** digits + 1e-6, `${label} ${real} drawn as ${shown}`);
      assert.ok(real >= 99.95 || digits > 0, `${label} ${real} lost its decimals: ${shown}`);
    }
  }
});

test("always: the busy ping drawn is the worse of the two directions", async () => {
  const rounded = (n: number) => (n < 9.95 ? n.toFixed(1) : `${Math.round(n)}`);
  for (const e of anyEntries(3, 400)) {
    const { ping: idle, downloadPing: d, uploadPing: u } = e.result;
    const busy = [d, u].filter((p) => p !== null).map((p) => p.median);
    const expected = `Ping ${rounded(idle.median)} ms${busy.length ? ` idle, ${rounded(Math.max(...busy))} ms when busy` : ""}`;
    assert.equal(pingLine(await draw(e))?.replace(/(\d),(?=\d)/g, "$1"), expected, encode(e));
  }
});

test("always: a rating's word, color and mark agree", async () => {
  const looks = { Good: ["#0aac23", "#ffffff", 1, 3], Fair: ["#fbb315", "#0b0b0b", 1, 2], Poor: ["#dc3c3d", "#ffffff", 2, 4] } as const;
  const seen = new Set<string>();
  for (const e of anyEntries(4, 300)) {
    const c = await draw(e);
    for (const name of RATINGS) {
      const { left } = c.texts.find((t) => t.s === name)!;
      const level = after(c, name) as keyof typeof looks;
      const near = c.shapes.filter((s) => s.y > 490 && s.y < 550 && s.x >= left && s.x < left + 40);
      const dots = near.filter((s) => s.kind === "dot");
      const lines = near.filter((s) => s.kind === "line");
      assert.deepEqual(
        [dots.map((s) => s.color).join(), [...new Set(lines.map((s) => s.color))].join(), lines.length, lines.flatMap((s) => s.points!).length],
        [...looks[level]], `${name} is ${level} in ${encode(e)}`,
      );
      seen.add(level);
    }
  }
  assert.equal(seen.size, 3, "the inputs must cover every level");
});

test("always: a new test, and the same test from its link, give the same picture", async () => {
  const random = seeded(5);
  for (const e of anyEntries(5, 200)) {
    const live = settle({ ...e, at: e.at + random() * 0.4, result: { ...e.result, download: e.result.download * 0.987654321, upload: e.result.upload * 0.123456789 } });
    const shared = open(encode(live));
    assert.deepEqual((await draw(shared)).log, (await draw(live)).log, encode(e));
  }
});

test("always: drawing leaves the result untouched", async () => {
  const freeze = (o: object): void => {
    Object.values(o).forEach((v) => v && typeof v === "object" && freeze(v));
    Object.freeze(o);
  };
  for (const busyPing of [true, false]) {
    site.busyPing = busyPing;
    for (const e of anyEntries(6, 100)) {
      const copy = encode(e);
      freeze(e);
      await assert.doesNotReject(async () => drawCard(e), `it wrote to ${copy}`);
    }
  }
});

/** Pairs on the same line that run into each other. */
const collisions = (c: Canvas) =>
  c.texts.flatMap((a, i) => c.texts.slice(i + 1).filter((b) => a.y === b.y && a.left < b.right && b.left < a.right).map((b) => `“${a.s}” runs into “${b.s}”`));

test("always: below 10 Gbps, nothing overlaps and all of it is inside the picture", async () => {
  for (const e of [entry({ download: 9999, upload: 9999 }), ...anyEntries(7, 400, 9999)]) {
    const c = await draw(e);
    assert.deepEqual([c.width, c.height], [W, H]);
    assert.deepEqual(collisions(c), [], encode(e));
    const outside = c.texts.filter((t) => t.left < 0 || t.right > W || t.y - t.size < 0 || t.y > H).map((t) => t.s);
    assert.deepEqual(outside, [], encode(e));
  }
});

test("speeds of 10 Gbps and more don't run into the next column", async () => {
  const found: Record<string, string[]> = {};
  for (const mbps of [10_000, 100_000, 1_000_000]) found[mbps] = collisions(await draw(entry({ download: mbps, upload: mbps })));
  assert.deepEqual(found, { 10_000: [], 100_000: [], 1_000_000: [] });
});

test("the longest site name allowed doesn't run into the date", async () => {
  site.name = "网".repeat(40);
  assert.deepEqual(collisions(await draw(entry())), []);
});

// ---------- Saving files ----------

/** Hands out numbered addresses and notes which were given back. */
function urls() {
  const made: Blob[] = [];
  const revoked: string[] = [];
  mock.method(URL, "createObjectURL", (b: Blob) => `blob:test/${made.push(b)}`);
  mock.method(URL, "revokeObjectURL", (u: string) => void revoked.push(u));
  mock.timers.enable({ apis: ["setTimeout"] });
  return { made, revoked };
}
const TEN_MINUTES = 600_000;

test("a hostile file name is only ever a name, never the address", () => {
  const { made } = urls();
  const names = ["../../etc/passwd", "javascript:alert(1)", "a\u202egnp.exe", "\"><script>", "x".repeat(5000)];
  for (const name of names) download(PNG, name);
  assert.deepEqual(clicks, names.map((name, i) => ({ href: `blob:test/${i + 1}`, download: name })));
  assert.ok(made.every((b) => b === PNG));
});

test("the data stays for ten minutes while Safari asks, then is let go once", () => {
  const { revoked } = urls();
  download(PNG, "a.png");
  mock.timers.tick(TEN_MINUTES - 1);
  assert.deepEqual(revoked, [], "gone too early");
  mock.timers.tick(1);
  assert.deepEqual(revoked, ["blob:test/1"]);
  mock.timers.tick(TEN_MINUTES * 5);
  assert.deepEqual(revoked, ["blob:test/1"], "let go twice");
});

test("many files saved a minute apart each keep their own ten minutes", () => {
  const { revoked } = urls();
  for (let i = 1; i <= 30; i++) {
    download(PNG, `${i}.png`);
    mock.timers.tick(60_000);
    // File n was saved at minute n - 1, and it is now minute i.
    const due = Array.from({ length: Math.max(0, i - 9) }, (_, k) => `blob:test/${k + 1}`);
    assert.deepEqual(revoked, due, `after ${i} minutes`);
  }
});

test("if the browser has no room for the file, the caller hears it and nothing is clicked", () => {
  const { revoked } = urls();
  const full = new Error("QuotaExceededError");
  mock.method(URL, "createObjectURL", () => { throw full; });
  assert.throws(() => download(PNG, "a.png"), full);
  assert.deepEqual(clicks, []);
  mock.timers.tick(TEN_MINUTES);
  assert.deepEqual(revoked, [], "there is nothing to let go");
});
