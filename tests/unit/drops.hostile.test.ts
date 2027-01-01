import assert from "node:assert/strict";
import { test } from "node:test";
import { addWatches, cleanWatches, type Drop, DropLog, dropouts, lasted, loadWatches, packWatches, saveWatches, steady, type Watch, watchText } from "../../web/drops.ts";

const T = 1_800_000_000_000;
const MAX_DATE = 8.64e15; // the last moment a Date can hold
const HOUR = 3_600_000;

const drop = (start: number, more: object = {}): Drop => ({ kind: "dropout", start, end: start + 5, ...more });
const spike = (start: number, worst = 300): Drop => ({ kind: "spike", start, end: start + 5, worst });
const watch = (start: number, more: object = {}): Watch => ({ start, end: start + 1000, pings: 5, usual: 9, paused: 0, drops: [], ...more });
const reading = (text: string | null) => loadWatches({ getItem: () => text, setItem: () => assert.fail("reading must not write") });
const show = (v: unknown) => (typeof v === "bigint" ? `${v}n` : typeof v === "number" ? String(v) : (JSON.stringify(v) ?? String(v)));

function freeze<X>(x: X): X {
  if (x && typeof x === "object") Object.values(Object.freeze(x)).forEach(freeze);
  return x;
}
/** Seeded, so a failure can be repeated. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <X>(xs: readonly X[]): X => xs[int(xs.length)]! };
}

// ---- Damaged fields

const NOT_TIMES = [undefined, null, "", "5", true, [5], {}, 5n, -1, -Number.MIN_VALUE, NaN, Infinity, -Infinity, MAX_DATE + 1, Number.MAX_VALUE];

for (const field of ["start", "end", "pings", "usual", "paused"]) {
  test(`a session whose ${field} is no sensible number is left out, and its neighbours stay`, () => {
    for (const bad of NOT_TIMES) {
      const got = cleanWatches([watch(3000), { ...watch(2), [field]: bad }, watch(1000)]);
      assert.deepEqual(got.map((w) => w.start), [3000, 1000], `${field}: ${show(bad)}`);
    }
  });
}

for (const [field, make] of [["start", drop], ["end", drop], ["worst", spike]] as const) {
  test(`an event whose ${field} is no sensible number is left out, and the rest of the session stays`, () => {
    for (const bad of NOT_TIMES) {
      const got = cleanWatches([watch(0, { drops: [drop(10), { ...make(20), [field]: bad }, spike(30)] })]);
      assert.deepEqual(got, [watch(0, { drops: [drop(10), spike(30)] })], `${field}: ${show(bad)}`);
    }
  });
}

test("the smallest and largest possible values are still accepted", () => {
  const zero = { start: 0, end: 0, pings: 0, usual: 0, paused: 0, drops: [{ kind: "spike", start: 0, end: 0, worst: 0 }] };
  const huge = { start: MAX_DATE, end: MAX_DATE, pings: MAX_DATE, usual: MAX_DATE, paused: MAX_DATE, drops: [{ kind: "dropout", start: MAX_DATE, end: MAX_DATE }] };
  assert.deepEqual(cleanWatches([zero, huge]), [zero, huge]);
});

test("a session without a real list of events is left out", () => {
  for (const drops of [undefined, null, "", "dropout", 0, {}, { length: 1, 0: drop(1) }, new Set([drop(1)])]) {
    assert.deepEqual(cleanWatches([{ ...watch(5), drops }]), [], show(drops));
  }
});

test("anything but a list of sessions gives no sessions", () => {
  for (const from of [undefined, null, 0, NaN, true, "[]", watch(5), { length: 1, 0: watch(5) }, new Map([[0, watch(5)]]), () => [watch(5)]]) {
    assert.deepEqual(cleanWatches(from), [], show(from));
  }
});

test("only the two exact kinds of event are known", () => {
  for (const kind of ["Dropout", "dropout ", "dropout\0", "dr\u043epout", "spi\u200bke", "", "constructor", "__proto__", ["dropout"], ["spike"], { toString: "spike" }, 1, null, undefined]) {
    assert.deepEqual(cleanWatches([watch(0, { drops: [{ ...spike(1), kind }] })]), [watch(0)], show(kind));
  }
});

// ---- Injection

test("markup and unknown fields in a file are not copied anywhere", () => {
  const html = "<img src=x onerror=alert(1)>";
  const got = cleanWatches([{ ...watch(0), name: html, usualText: html, drops: [{ ...drop(1), title: html }, { ...spike(2), class: html }] }]);
  assert.deepEqual(got, [watch(0, { drops: [drop(1), spike(2)] })]);
});

test("a __proto__ in stored text changes neither the results nor other objects", () => {
  const evil = '"__proto__":{"offline":true,"since":1,"polluted":1}';
  const [w] = reading(`[{${evil},"start":1,"end":9,"pings":1,"usual":1,"paused":0,"drops":[{${evil},"kind":"dropout","start":2,"end":3}]}]`);
  assert.deepEqual(w, { start: 1, end: 9, pings: 1, usual: 1, paused: 0, drops: [{ kind: "dropout", start: 2, end: 3 }] });
  assert.equal(w!.since, undefined);
  assert.equal(w!.drops[0]!.offline, undefined);
  assert.equal(Object.getPrototypeOf(w), Object.prototype);
  assert.equal(({} as { polluted?: number }).polluted, undefined);
});

test("a dropout counts as offline only if the file says exactly true", () => {
  for (const offline of [false, 1, "true", "false", {}, [true], null]) {
    assert.deepEqual(cleanWatches([watch(0, { drops: [{ ...drop(1), offline }] })])[0]!.drops, [drop(1)], show(offline));
  }
  assert.deepEqual(cleanWatches([watch(0, { drops: [drop(1, { offline: true })] })])[0]!.drops, [drop(1, { offline: true })]);
});

// ---- Too much, or the same again

test("of far too many events the last 300 are kept, in order", () => {
  const drops = Array.from({ length: 50_000 }, (_, i) => drop(i));
  const got = cleanWatches([watch(0, { drops })])[0]!.drops;
  assert.deepEqual(got.map((d) => d.start), Array.from({ length: 300 }, (_, i) => 49_700 + i));
});

test("copies of one event don't push out real ones", () => {
  const drops = [drop(1), spike(2), ...Array.from({ length: 1000 }, () => drop(3))];
  assert.deepEqual(cleanWatches([watch(0, { drops })])[0]!.drops, [drop(1), spike(2), drop(3)]);
});

test("of two sessions with the same start only the first is kept, whatever the second says", () => {
  assert.deepEqual(cleanWatches([watch(5, { pings: 1 }), watch(5, { pings: 2, drops: [drop(6)] })]), [watch(5, { pings: 1 })]);
});

test("a broken session doesn't stand in the way of a good one with the same start", () => {
  assert.deepEqual(cleanWatches([watch(5, { usual: NaN }), watch(5, { pings: 7 })]), [watch(5, { pings: 7 })]);
});

test("cleaning leaves its input alone and shares nothing with it", () => {
  const input = freeze([watch(1, { since: 2, drops: [drop(1), drop(1), spike(2)] })]);
  const got = cleanWatches(input);
  got[0]!.drops[0]!.end = 999;
  got[0]!.drops.push(drop(7));
  assert.deepEqual(input, [watch(1, { since: 2, drops: [drop(1), drop(1), spike(2)] })]);
});

// ---- Storage

test("a save cut short at any character gives no sessions, not half of one", () => {
  let text = "";
  saveWatches({ getItem: () => null, setItem: (_, v) => void (text = v) }, [watch(T, { drops: [drop(T + 1, { offline: true }), spike(T + 9)] })]);
  assert.equal(reading(text).length, 1);
  for (let n = 0; n < text.length; n++) assert.deepEqual(reading(text.slice(0, n)), [], `cut after ${n}: ${text.slice(0, n)}`);
});

test("stored text that is something else entirely gives no sessions", () => {
  const good = JSON.stringify([watch(5)]);
  for (const text of [null, "null", '""', "true", "{}", "undefined", "[object Object]", "\0", "\ud800", `\ufeff${good}`, good + good, `${good};alert(1)`, `{"watches":${good}}`]) {
    assert.deepEqual(reading(text), [], show(text));
  }
});

test("numbers that overflow or were saved as null lose only their own session", () => {
  const text = JSON.stringify([watch(1), watch(2, { usual: NaN }), watch(3), watch(4)]).replace('"start":3,"end":1003', '"start":3,"end":1e999');
  assert.match(text, /1e999/);
  assert.deepEqual(reading(text), [watch(1), watch(4)]);
});

test("blocked storage reads as no sessions", () => {
  const blocked = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  assert.deepEqual(loadWatches({ getItem: blocked, setItem: blocked }), []);
});

test("when storage is full the caller is told, and what was saved before is intact", () => {
  const kept = new Map([["speedtest.watches", JSON.stringify([watch(1)])]]);
  const full = new DOMException("The quota has been exceeded.", "QuotaExceededError");
  const tried: string[] = [];
  const store = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string) => {
      tried.push(k);
      throw full;
    },
  };
  assert.throws(() => saveWatches(store, [watch(2)]), (e) => e === full);
  assert.deepEqual(tried, ["speedtest.watches"]);
  assert.deepEqual(loadWatches(store), [watch(1)]);
});

test("an oversized history is saved as its 20 newest sessions with 300 events each, and stays whole in memory", () => {
  const many = freeze(Array.from({ length: 25 }, (_, i) => watch(1000 - i, { since: 4000, end: 5000, drops: Array.from({ length: 400 }, (_, j) => drop(j)) })));
  const packed = packWatches(many);
  assert.deepEqual(packed.map((w) => w.start), Array.from({ length: 20 }, (_, i) => 1000 - i));
  for (const w of packed) {
    assert.deepEqual([w.drops.length, w.drops[0]!.start, w.drops.at(-1)!.start, "since" in w], [300, 101, 4000, false], `session ${w.start}`);
  }
  assert.deepEqual([many.length, many[0]!.drops.length, many[0]!.since], [25, 400, 4000]);
});

// ---- Adding a backup

test("a history already over the limit loses nothing to a backup, and gains nothing", () => {
  const mine = Array.from({ length: 23 }, (_, i) => watch(100 - i));
  assert.deepEqual(addWatches(mine, [watch(500), watch(1)]), mine);
});

test("a backup with too many sessions, in any order, fills up with its newest", () => {
  const mine = freeze([watch(50), watch(10)]);
  const more = freeze(Array.from({ length: 40 }, (_, i) => watch(101 + ((i * 7) % 40))));
  assert.deepEqual(addWatches(mine, more).map((w) => w.start), [...Array.from({ length: 18 }, (_, i) => 140 - i), 50, 10]);
});

test("invariant: adding never changes, loses or repeats a session, nor goes past 20", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = random(seed);
    const some = (pings: number) => cleanWatches(Array.from({ length: r.int(30) }, () => watch(r.int(40), { pings })));
    const mine = some(1);
    const more = some(2);
    const got = addWatches(mine, more);
    const starts = got.map((w) => w.start);
    const all = new Set([...mine, ...more].map((w) => w.start)).size;
    assert.deepEqual(starts, [...new Set(starts)].sort((a, b) => b - a), `seed ${seed}: order`);
    assert.equal(got.filter((w) => w.pings === 1).length, mine.length, `seed ${seed}: mine`);
    assert.equal(got.length, Math.max(mine.length, Math.min(20, all)), `seed ${seed}: size`);
  }
});

// ---- Words

test("no time, or less than none, reads as the shortest there is", () => {
  for (const ms of [0, -0, -1, -HOUR, -MAX_DATE, Number.MIN_VALUE, 1499]) assert.equal(lasted(ms), "1 s", `${ms} ms`);
});

test("times just short of a round one are carried over, never shown as 60 s or 60 min", () => {
  const cases: [number, string][] = [
    [59_499, "59 s"], [59_500, "1 min"], [119_499, "1 min 59 s"], [119_500, "2 min"], [HOUR - 501, "59 min 59 s"], [HOUR - 500, "1 h"],
    [2 * HOUR - 500, "2 h"], [48 * HOUR - 501, "47 h 59 min"], [48 * HOUR - 500, "2 days"], [72 * HOUR - 501, "2 days 23 h"], [72 * HOUR - 500, "3 days"], [MAX_DATE, "100000000 days"],
  ];
  for (const [ms, text] of cases) assert.equal(lasted(ms), text, `${ms} ms`);
});

test("invariant: a time in words is never more than the time itself, nor short by a whole smallest unit", () => {
  const unit: Record<string, number> = { s: 1, min: 60, h: 3600, days: 86_400 };
  const r = random(7);
  for (let i = 0; i < 5000; i++) {
    const ms = Math.round(10 ** (3 + r.next() * 12));
    const text = lasted(ms);
    assert.match(text, /^[1-9]\d* (s|min|h|days)( [1-9]\d* (s|min|h))?$/, `${ms} ms`);
    const parts = [...text.matchAll(/(\d+) (\w+)/g)].map((m) => Number(m[1]) * unit[m[2]!]!);
    const s = Math.round(ms / 1000);
    const step = s < 3600 ? 1 : s < 48 * 3600 ? 60 : 3600;
    const off = s - parts.reduce((a, b) => a + b);
    assert.ok(off >= 0 && off < step, `${ms} ms: "${text}" is off by ${off} s`);
  }
});

test("sums sessions at both ends of time", () => {
  const ws = cleanWatches([
    { start: 0, end: MAX_DATE, pings: 1, usual: 0, paused: 0, drops: [{ kind: "dropout", start: 0, end: MAX_DATE }] },
    { start: MAX_DATE, end: MAX_DATE, pings: 0, usual: 0, paused: 0, drops: [drop(MAX_DATE - 5), spike(0), spike(1)] },
  ]);
  assert.equal(watchText(ws), "Watched for 100000000 days: 2 dropouts (100000000 days in total) and 2 lag spikes.");
});

test("a session said to be paused for longer than it lasted doesn't hide the time of the others", () => {
  const ws = cleanWatches([watch(T, { end: T + 2 * HOUR }), watch(T - 9 * HOUR, { end: T - 8 * HOUR, paused: 5 * HOUR })]);
  assert.equal(watchText(ws), "Watched for 2 h: no dropouts and no lag spikes.");
});

// ---- Junk of every sort

function junk(r: ReturnType<typeof random>, depth = 0): unknown {
  const n = () => r.pick([0, 1, 5, 9, 9.5, 1000, T, MAX_DATE, MAX_DATE * 2, -1, NaN, Infinity, "7", null, undefined, "\ud83d\ude00", "<b>"]);
  const ok = () => (r.next() < 0.93 ? r.int(12) : n());
  const event = () => (r.next() < 0.1 ? n() : { kind: r.pick(["dropout", "spike", "spike", "x"]), start: ok(), end: r.next() < 0.8 ? 12 + r.int(9) : ok(), worst: ok(), offline: r.pick([true, false, "true"]), extra: n() });
  const session = () => (r.next() < 0.1 ? n() : { start: ok(), end: 12 + r.int(50), pings: ok(), usual: ok(), paused: ok(), since: n(), drops: r.next() < 0.05 ? n() : Array.from({ length: r.int(8) }, event) });
  return depth === 0 && r.next() < 0.03 ? n() : Array.from({ length: r.int(6) }, session);
}
const JUNK = Array.from({ length: 2000 }, (_, i) => ({ seed: i + 1, from: junk(random(i + 1)) }));

test("invariant: whatever comes in, only whole and sensible sessions come out", () => {
  let sessions = 0;
  const good = (v: unknown) => typeof v === "number" && v >= 0 && v <= MAX_DATE;
  for (const { seed, from } of JUNK) {
    for (const w of cleanWatches(from)) {
      sessions++;
      assert.deepEqual(Object.keys(w), ["start", "end", "pings", "usual", "paused", "drops"], `seed ${seed}`);
      assert.ok([w.start, w.end, w.pings, w.usual, w.paused].every(good) && w.end >= w.start, `seed ${seed}: ${show(w)}`);
      for (const d of w.drops) {
        const { kind, start, end, worst, offline, ...rest } = d;
        assert.ok(good(start) && good(end) && end >= start, `seed ${seed}: ${show(d)}`);
        assert.ok(kind === "spike" ? good(worst) && !("offline" in d) : kind === "dropout" && !("worst" in d) && (offline ?? true) === true, `seed ${seed}: ${show(d)}`);
        assert.deepEqual(rest, {}, `seed ${seed}`);
      }
      // The page uses these as keys, and a repeated key stops it from being drawn.
      assert.equal(new Set(w.drops.map((d) => d.start + d.kind)).size, w.drops.length, `seed ${seed}: repeated event`);
    }
  }
  assert.ok(sessions > 1000, `only ${sessions} sessions got through, so this checked little`);
});

test("invariant: what was cleaned once passes through storage unchanged", () => {
  for (const { seed, from } of JUNK) {
    const clean = cleanWatches(from);
    let text = "";
    saveWatches({ getItem: () => null, setItem: (_, v) => void (text = v) }, clean);
    assert.deepEqual(reading(text), clean, `seed ${seed}`);
  }
});

// ---- The log itself

test("answers to nothing change nothing", () => {
  const log = new DropLog(T);
  log.reply(T + 50, 50); // never asked
  assert.equal(log.watch.pings, 0);
  log.ping(T + 100);
  log.reply(T + 110, 10);
  for (const rtt of [900, NaN, -5]) log.reply(T + 5000, rtt); // the same answer again
  log.ping(T + 6000);
  log.stop(T + 6500);
  log.reply(T + 90_000, 84_000); // after the end
  assert.deepEqual(log.watch, { start: T, end: T + 6500, pings: 1, usual: 10, paused: 0, drops: [] });
});

test("a ping of 0 ms is a real one, against which lag is still seen", () => {
  const log = new DropLog(T);
  for (let i = 0; i < 6; i++) {
    log.tick(T + i * 2000, true);
    log.ping(T + i * 2000);
    log.reply(T + i * 2000 + (i === 5 ? 101 : 0), i === 5 ? 101 : 0);
  }
  assert.equal(log.watch.usual, 0);
  assert.deepEqual(log.watch.drops, [{ kind: "spike", start: T + 10_000, end: T + 10_101, worst: 101 }]);
});

/** A monitor's day in fast motion: pings, answers, silence, sleep and speed tests at random. */
function live(seed: number): Watch {
  const r = random(seed);
  const log = new DropLog(T);
  let now = T;
  let asked = 0;
  for (let i = 0; i < 400; i++) {
    now += r.pick([1, 40, 250, 250, 700, 3000, 10_000]);
    if (r.next() < 0.02) now += r.int(3 * HOUR); // sleep
    if (log.tick(now, r.next() < 0.9)) asked = 0;
    const what = r.next();
    if (what < 0.4) {
      log.ping(now);
      asked = now;
    } else if (what < 0.75 && asked) {
      now += r.int(400);
      log.reply(now, now - asked);
      asked = 0;
    } else if (what < 0.78) {
      log.tick(now, true);
      log.skip(0);
      now += r.int(60_000);
      log.resume(now);
      asked = 0;
    }
  }
  log.tick(now, true);
  log.stop(now);
  return log.watch;
}
const LIVES = Array.from({ length: 300 }, (_, i) => ({ seed: i + 1, w: live(i + 1) }));

test("invariant: events are in order, apart, and within the session", () => {
  assert.ok(dropouts(LIVES.map((l) => l.w)).length > 1000);
  assert.ok(LIVES.some(({ w }) => w.drops.some((d) => d.kind === "spike")));
  for (const { seed, w } of LIVES) {
    let last = w.start;
    for (const d of w.drops) {
      assert.ok(d.start >= last && d.end >= d.start, `seed ${seed}: ${show(d)} after ${last}`);
      last = d.end;
    }
    assert.ok(last <= w.end, `seed ${seed}: ends at ${last}, after ${w.end}`);
  }
});

test("invariant: no moment is both a dropout and not watched", () => {
  for (const { seed, w } of LIVES) {
    const down = dropouts([w]).reduce((t, d) => t + d.end - d.start, 0);
    assert.ok(w.paused >= 0 && w.paused + down <= w.end - w.start, `seed ${seed}: ${w.paused} paused + ${down} down > ${w.end - w.start}`);
  }
});

test("invariant: every session the monitor makes is one that loading accepts whole", () => {
  for (const { seed, w } of LIVES) assert.deepEqual(cleanWatches([w]), [{ ...w, drops: w.drops.slice(-300) }], `seed ${seed}`);
});

// ---- Clocks that jump

test("an answer that is read after sleep, before the next tick, isn't a dropout", () => {
  const log = new DropLog(T);
  log.ping(T);
  log.reply(T + 15, 15);
  log.tick(T + 2000, true);
  log.ping(T + 2000);
  log.reply(T + HOUR, HOUR - 2000); // the lid was closed just after the ping left
  log.tick(T + HOUR + 1, true);
  assert.deepEqual(log.watch.drops, []);
});

test("a clock set back while watching doesn't lose the session", (t) => {
  const log = new DropLog(T);
  let wall = T;
  t.mock.method(Date, "now", () => wall);
  const clock = steady();
  for (let t = 0; t < 60_000; t += 250) {
    wall = T + t - (t >= 30_000 ? HOUR : 0);
    const now = clock();
    log.tick(now, true);
    if (t % 2000 === 0) log.ping(now);
    if (t % 2000 === 250) log.reply(now, 250);
  }
  log.stop(clock());
  assert.equal(log.watch.end, T + 59_500); // all but the step in which it changed
  assert.equal(cleanWatches(packWatches([log.watch])).length, 1);
});

test("a clock set back during a speed test doesn't make the pause less than nothing", (t) => {
  const log = new DropLog(T);
  let wall = T;
  t.mock.method(Date, "now", () => wall);
  const clock = steady();
  for (let s = 0; s <= 600; s++, wall += 1000) log.tick(clock(), true);
  log.skip(0);
  wall += 20_000 - 60_000; // 20 s of testing, clock put back by a minute
  log.resume(clock());
  assert.equal(log.watch.paused, 0);
});

test("stopping during a speed test doesn't count the test as watched", () => {
  const log = new DropLog(T);
  for (let t = 0; t <= 60_000; t += 250) log.tick(T + t, true);
  log.skip(0); // paused
  log.resume(T + 90_000); // as the monitor does first
  log.stop(T + 90_000);
  assert.equal(watchText([log.watch]), "Watched for 1 min: no dropouts and no lag spikes.");
});
