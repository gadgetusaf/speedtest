// Backups that are damaged, forged, oversized or from older pages.
import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, MAX_FILE, restore, type Restored, restoredText, type Saved, takeBack, toBackup } from "../../web/backup.ts";
import type { Drop, Watch } from "../../web/drops.ts";
import type { Found, Hour } from "../../web/finder.ts";
import { NO_PLAN } from "../../web/plan.ts";
import { encode, type Entry, MAX_ENTRIES } from "../../web/record.ts";

const DAMAGED = "That file isn't a backup from this site, or it's damaged. Nothing was changed.";
const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const entry = (at: number, name?: string): Entry => ({ at, result: { ping, download: 90, upload: 9, downloadPing: null, uploadPing: null }, ...(name && { name }) });
const line = (at: number, name?: string) => encode(entry(at, name), true);
const watch = (start: number, drops: Drop[] = []): Watch => ({ start, end: start + 100, pings: 5, usual: 9, paused: 0, drops });
const hour = (at: number, lost = 1): Hour => ({ at, watched: 1000, rounds: 10, lost, router: 10, provider: 9, vpn: 0, routerPing: 2, internetPing: 12 });
const found = (id: string, made: number, more: Partial<Found> = {}): Found => ({ id, made, outages: [], hours: [hour(made)], ...more });
const empty: Saved = { entries: [], plan: NO_PLAN, crowded: new Set(), watches: [], found: null };
const saved = (more: Partial<Saved>): Saved => ({ ...empty, ...more });

/** A file with anything in it. Pieces of raw JSON can hold what JSON.stringify can't, such as 1e999. */
const file = (more: Record<string, unknown> = {}) => JSON.stringify({ app: "speedtest", version: 1, tests: [], ...more });
const rawFile = (key: string, json: string) => `{"app":"speedtest","version":1,"tests":[],"${key}":${json}}`;
const open = (text: string, mine: Entry[] = []): Restored => {
  const r = restore(text, mine);
  assert.ok(r, `should open: ${text.slice(0, 200)}`);
  return r;
};
const ats = (es: Entry[]) => es.map((e) => e.at);
const range = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));

/** The same numbers in every run. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, some: <T>(xs: T[], share = 0.5) => xs.filter(() => next() < share), pick: <T>(xs: T[]) => xs[int(xs.length)]! };
}
const full: Saved = {
  entries: [entry(30, "Küche_1 🏠"), entry(20), entry(10, "a,b\"c")], plan: { download: 100, upload: 10 }, crowded: new Set([20]),
  watches: [watch(9, [{ kind: "spike", start: 9, end: 11, worst: 300 }]), watch(5, [{ kind: "dropout", start: 6, end: 8, offline: true }])],
  found: found("home-1", 7, { outages: [{ start: 7, end: 12, fault: "outside", vpn: true }] }),
};
function freeze<T>(x: T): T {
  if (typeof x === "object" && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    Object.values(x).forEach(freeze);
  }
  return x;
}

// ---- Is it a backup at all?

test("a backup cut off anywhere is refused whole, never half restored", () => {
  const text = toBackup(full);
  for (let n = 0; n < text.length; n++) assert.equal(restore(text.slice(0, n), []), null, `first ${n} of ${text.length} characters`);
});

test("only the number 1 is a version this page can read", () => {
  for (const version of ["1", true, [1], 0, -1, 1.5, 2, null]) assert.equal(restore(file({ version }), []), null, JSON.stringify(version));
  assert.equal(restore('{"app":"speedtest","tests":[]}', []), null, "no version");
});

test("only this site's exact name is accepted, not the problem finder's or a look-alike", () => {
  for (const app of ["speedtest-finder", "Speedtest", " speedtest", "speedtest\u0000", "ѕpeedtest", ["speedtest"], { app: "speedtest" }, null])
    assert.equal(restore(file({ app }), []), null, JSON.stringify(app));
});

test("tests must be a real list, not something that looks like one", () => {
  for (const tests of [{ length: 1, 0: line(1) }, line(1), 1, true, null]) assert.equal(restore(file({ tests }), []), null, JSON.stringify(tests));
});

test("a file can't pass as a backup through __proto__", () => {
  assert.equal(restore(`{"__proto__":${file({ tests: [line(1)] })}}`, []), null);
  assert.equal(restore(`[${file()}]`, []), null, "a backup inside a list");
});

test("a refused file gets one clear message, whatever else is claimed", () => {
  assert.equal(restoredText(null, []), DAMAGED);
  assert.equal(restoredText(null, ["5 tests"], false), DAMAGED);
});

// ---- Tests in the file

const BROKEN_TESTS: [string, unknown][] = [
  ["a good test wrapped in a list", [line(1)]],
  ["an object", { at: 1, result: entry(1).result }],
  ["an empty text", ""],
  ["a future format", line(1).replace(/^1_/, "2_")],
  ["a missing field", "1_1_90_9_n_n"],
  ["a field too many", `${line(1, "A")}_B`],
  ["a negative speed", "1_1_-90_9_12,10,15,1,0,20_n_n"],
  ["a speed of NaN", "1_1_NaN_9_12,10,15,1,0,20_n_n"],
  ["a speed over a million", "1_1_1000000.01_9_12,10,15,1,0,20_n_n"],
  ["a speed in scientific notation", "1_1_1e5_9_12,10,15,1,0,20_n_n"],
  ["Arabic digits", "1_1_٩٠_9_12,10,15,1,0,20_n_n"],
  ["a line break after a speed", "1_1_90\n_9_12,10,15,1,0,20_n_n"],
  ["a negative time", "1_-1_90_9_12,10,15,1,0,20_n_n"],
  ["a time beyond any calendar", "1_zzzzzzzzzz_90_9_12,10,15,1,0,20_n_n"],
  ["no idle ping", "1_1_90_9_n_n_n"],
  ["a lowest ping above the highest", "1_1_90_9_12,16,15,1,0,20_n_n"],
  ["more spikes than pings", "1_1_90_9_12,10,15,1,21,20_n_n"],
  ["a ping list cut short", "1_1_90_9_12,10,15,1,0_n_n"],
];
test("each kind of broken test is counted and left out, and the good ones around it stay", () => {
  for (const [what, bad] of BROKEN_TESTS) {
    const r = open(file({ tests: [line(3), bad, line(2)] }));
    assert.deepEqual([ats(r.entries), r.added, r.unreadable, r.known, r.dropped], [[3, 2], 2, 1, 0, 0], what);
  }
});

test("the largest speeds and the very first moment of 1970 are still good", () => {
  const e: Entry = { at: 0, result: { ...entry(0).result, download: 1_000_000, upload: 0 } };
  const r = open(file({ tests: [encode(e)], crowded: [0] }));
  assert.deepEqual(r.entries, [e]);
  assert.deepEqual([...combine(empty, r).next.crowded], [0]);
});

test("a test whose name is damaged is kept without the name", () => {
  for (const bad of ["%", "%FF", "%E0%A4", "%ED%A0%BD", "%20%0A%09"]) {
    const r = open(file({ tests: [`${line(1)}_${bad}`] }));
    assert.deepEqual([r.entries, r.unreadable], [[entry(1)], 0], bad);
  }
});

test("a huge name is cut to 30 characters without splitting an emoji", () => {
  const r = open(file({ tests: [`${line(1)}_${encodeURIComponent("🏠".repeat(50_000))}`] }));
  assert.equal(r.entries[0]!.name, "🏠".repeat(30));
});

test("half an emoji in a name doesn't stop the next backup from being made", () => {
  const name = "Wi-Fi \ud83c";
  const r = open(file({ tests: [`${line(1)}_${name}`] }));
  assert.equal(r.entries[0]!.name, "Wi-Fi \ufffd");
  assert.deepEqual(open(toBackup(combine(empty, r).next)).entries, r.entries);
});

test("names made to break out of the file come back letter for letter", () => {
  const names = ['","tests":[],"x":"', "</script><b>x", "_1_2_n_n", "\\u0022\\", "%5F%00%", "=1+1", "\u202Egnp.exe", "a\u0000b", "👩‍👩‍👧 é", "__proto__", "null"];
  const all = names.map((n, i) => entry(100 - i, n));
  const r = open(toBackup(saved({ entries: all })));
  assert.deepEqual(r.entries.map((e) => e.name), names);
  assert.equal(r.unreadable, 0);
});

test("the same moment twice in a file gives one test, however it is spelled", () => {
  const r = open(file({ tests: [line(1), line(1).replace("1_1_", "1_0001_"), line(1, "Again")] }));
  assert.deepEqual([r.entries, r.added], [[entry(1)], 1]);
});

test("a forged copy of a test that is here can't change its speeds, name or object", () => {
  const mine = [entry(5, "Kitchen")];
  const forged: Entry = { at: 5, name: "Hacked", result: { ...entry(5).result, download: 1, upload: 1 } };
  const r = open(file({ tests: [encode(forged, true)] }), mine);
  assert.equal(r.entries[0], mine[0]);
  assert.deepEqual([r.entries.length, r.added, r.known], [1, 0, 1]);
});

test("a hundred thousand junk tests are counted, and the one good one is found", () => {
  const r = open(file({ tests: [...Array(100_000).fill("<b>"), line(7)] }));
  assert.deepEqual(ats(r.entries), [7]);
  assert.equal(restoredText(r, combine(empty, r).news), "Added 1 test. 100,000 tests couldn't be read.");
});

// ---- Limits

test("of too many tests the newest stay, even if the file lists the oldest first", () => {
  const r = open(file({ tests: range(MAX_ENTRIES + 1234, (i) => line(i)) }));
  assert.deepEqual([r.entries.length, r.entries[0]!.at, r.entries.at(-1)!.at], [MAX_ENTRIES, MAX_ENTRIES + 1233, 1234]);
  assert.equal(restoredText(r, combine(empty, r).news), "Added 5,000 tests. 1,234 tests didn't fit: this page keeps up to 5,000.");
});

test("a history already over the limit loses nothing and takes nothing", () => {
  const mine = range(MAX_ENTRIES + 1, (i) => entry(10_000 - i));
  const r = open(file({ tests: [line(20_000), line(20_001), line(10_000)] }), mine);
  assert.deepEqual(r.entries, mine);
  assert.deepEqual([r.added, r.dropped, r.known], [0, 2, 1]);
});

test("a test that didn't fit isn't marked as slowed by others", () => {
  const mine = range(MAX_ENTRIES - 1, (i) => entry(10_000 - i));
  const r = open(file({ tests: [line(20_001), line(20_000)], crowded: [20_001, 20_000, 99] }), mine);
  assert.deepEqual([...combine(saved({ entries: mine }), r).next.crowded], [20_001]);
});

test("the fullest backup this page can make is small enough for it to take back", () => {
  const T = 1_780_000_000_000;
  const slow = { median: 99999.55, min: 99999.44, max: 99999.66, jitter: 99999.77, spikes: 99998, count: 99999 };
  const all: Saved = {
    entries: range(MAX_ENTRIES, (i) => ({ at: T - i * 1_800_000, name: "🏠".repeat(30), result: { download: 999999.99, upload: 999999.99, ping: slow, downloadPing: slow, uploadPing: slow } })),
    plan: { download: 1_000_000, upload: 1_000_000 }, crowded: new Set(range(MAX_ENTRIES, (i) => T - i * 1_800_000)),
    watches: range(20, (i) => ({ ...watch(T - i * 1e8), pings: 99999, usual: 9999, paused: 99999, drops: range(300, (j) => ({ kind: "dropout" as const, start: T + j * 9999, end: T + j * 9999 + 5000, offline: true })) })),
    found: found("x".repeat(64), T, {
      outages: range(2000, (i) => ({ start: T + i * 9999, end: T + i * 9999 + 5000, fault: "outside" as const, offline: true, vpn: true })),
      hours: range(24 * 91, (i) => ({ at: T + i * 3_600_000, watched: 3_600_000, rounds: 1800, lost: 1800, router: 1800, provider: 1800, vpn: 1800, routerPing: 9999.99, internetPing: 9999.99, providerPing: 9999.99, steps: range(3, () => [99999, 49999, 49999]) })),
    }),
  };
  const marks = [...all.crowded];
  const text = toBackup({ ...all, unsure: { hidden: all.crowded, shared: all.crowded } });
  const size = Buffer.byteLength(text);
  assert.ok(size <= MAX_FILE, `${size} bytes, but only ${MAX_FILE} are allowed`);
  assert.deepEqual(open(text), { ...all, crowded: marks, hidden: marks, shared: marks, added: MAX_ENTRIES, known: 0, unreadable: 0, dropped: 0 });
});

test("a flood of drop monitor sessions is cut to the newest 20, and that is what the message says", () => {
  const r = open(file({ watches: range(3000, (i) => watch((i * 7) % 3000)) }));
  const { next, news } = combine(empty, r);
  assert.deepEqual(next.watches.map((w) => w.start), range(20, (i) => 2999 - i));
  assert.deepEqual(news, ["20 drop monitor sessions"]);
});

test("when the drop monitor's list is full, newer sessions in a file don't push any out", () => {
  const mine = range(20, (i) => watch(50 - i));
  const { next, news } = combine(saved({ watches: mine }), open(file({ watches: [watch(900), watch(901)] })));
  assert.deepEqual([next.watches, news], [mine, []]);
});

test("a session with thousands of drops keeps the last 300", () => {
  const r = open(file({ watches: [watch(1, range(5000, (i) => ({ kind: "dropout", start: i, end: i + 1 })))] }));
  assert.deepEqual(r.watches[0]!.drops.map((d) => d.start), range(300, (i) => 4700 + i));
});

// ---- Plan, crowded, drop monitor, problem finder

test("each plan speed is checked on its own, and only a sensible number counts", () => {
  for (const bad of ['"100"', "true", "[100]", "{}", "null", "-1", "-0", "1e999", "1000000.5"]) {
    assert.deepEqual(open(rawFile("plan", `{"download":${bad},"upload":0.5}`)).plan, { download: 0, upload: 0.5 }, `download ${bad}`);
    assert.deepEqual(open(rawFile("plan", `{"download":1000000,"upload":${bad}}`)).plan, { download: 1_000_000, upload: 0 }, `upload ${bad}`);
  }
});

test("a plan that is no plan at all leaves the one here alone and isn't announced", () => {
  const have = saved({ plan: { download: 50, upload: 5 } });
  for (const plan of [null, "x", 5, [100, 10], { Download: 100 }]) {
    const r = open(file({ plan }));
    assert.deepEqual(r.plan, NO_PLAN, JSON.stringify(plan));
    assert.deepEqual(combine(empty, r).news, [], JSON.stringify(plan));
    assert.deepEqual(combine(have, r).next.plan, have.plan, JSON.stringify(plan));
  }
});

test("a file can't fill in the missing half of a plan entered here", () => {
  const r = open(file({ plan: { download: 100, upload: 10 } }));
  for (const plan of [{ download: 50, upload: 0 }, { download: 0, upload: 5 }]) {
    const { next, news } = combine(saved({ plan }), r);
    assert.deepEqual([next.plan, news], [plan, []]);
  }
});

test("crowded marks must be whole, positive, exact times", () => {
  assert.deepEqual(open(rawFile("crowded", '[3,"3",3.5,-3,1e999,9007199254740992,null,[3],{"at":3},true,9007199254740991]')).crowded, [3, 9007199254740991]);
});

test("drop monitor sessions with impossible times or counts are left out", () => {
  const good = { start: 10, end: 20, pings: 1, usual: 0, paused: 0, drops: [] };
  const bad = ['"end":9', '"start":-1', '"end":1e999', '"end":8640000000000001', '"pings":"5"', '"pings":-1', '"usual":null', '"paused":[]', '"drops":{}', '"drops":null'];
  for (const b of bad) {
    // A later key replaces an earlier one, as in any JSON.
    const json = `[${JSON.stringify(good).slice(0, -1)},${b}},${JSON.stringify({ ...good, start: 11 })}]`;
    assert.deepEqual(open(rawFile("watches", json)).watches, [{ ...good, start: 11 }], b);
  }
});

test("drops that end before they start, or spikes without a ping, don't take their session down", () => {
  const drops = [{ kind: "dropout", start: 5, end: 4 }, { kind: "spike", start: 1, end: 2 }, { kind: "spike", start: 1, end: 2, worst: "300" }, { kind: "constructor", start: 1, end: 2 }, { kind: "spike", start: 3, end: 4, worst: 0 }];
  assert.deepEqual(open(file({ watches: [{ ...watch(1), drops }] })).watches, [watch(1, [{ kind: "spike", start: 3, end: 4, worst: 0 }])]);
});

test("nothing extra gets in: unknown keys, an open dropout, or a truthy 'offline'", () => {
  const dirty = `[{"start":1,"end":101,"pings":5,"usual":9,"paused":0,"since":50,"html":"<b>","__proto__":{"evil":1},"drops":[{"kind":"dropout","start":1,"end":2,"offline":"yes","worst":9,"__proto__":{"evil":1}}]}]`;
  assert.deepEqual(open(rawFile("watches", dirty)).watches, [watch(1, [{ kind: "dropout", start: 1, end: 2 }])]);
  assert.equal(({} as { evil?: number }).evil, undefined);
});

test("finder results without a proper id or date are refused, and the tests still come in", () => {
  for (const f of [{ id: "" }, { id: "x".repeat(65) }, { id: "a b" }, { id: "../a" }, { id: "a\n" }, { id: 5 }, { made: -1 }, { made: "7" }, { made: 8.64e15 + 1 }, { outages: {} }]) {
    const r = open(file({ tests: [line(1)], finder: { id: "a", made: 7, outages: [], hours: [[1, 1000, 10, 1, 10, 9, 0, 2, 12]], ...f } }));
    assert.deepEqual([r.found, r.added], [null, 1], JSON.stringify(f));
  }
});

test("outages must blame something this page has words for", () => {
  const outages = ["constructor", "toString", "__proto__", "", "HOME", null, "dns"].map((fault, i) => ({ start: i, end: i + 1, fault, offline: 1, vpn: "true" }));
  const r = open(file({ finder: { id: "a", made: 7, outages: [...outages, { start: 9, end: 8, fault: "home" }], hours: [[1, 1000, 10, 1, 10, 9, 0, 2, 12]] } }));
  assert.deepEqual(r.found!.outages, [{ start: 6, end: 7, fault: "dns" }]);
});

test("finder hours with more lost than sent, no rounds, or over two hours long are left out", () => {
  const good = [1, 1000, 10, 1, 10, 9, 0, 2, 12];
  const bad: [number, unknown][] = [[1, 7_200_001], [2, 0], [2, 100_001], [3, 11], [4, 11], [5, 11], [6, 11], [7, -1], [8, 100_001], [8, "12"], [0, null]];
  for (const [i, v] of bad) {
    const r = open(file({ finder: { id: "a", made: 7, outages: [], hours: [good.with(i, v as number).with(0, i ? 2 : (v as number)), good] } }));
    assert.deepEqual(r.found!.hours, [hour(1)], `field ${i} = ${v}`);
  }
});

test("hours from older finders, or with damaged steps, are kept without the steps", () => {
  const old = [1, 1000, 10, 1, 10, 9, 0, 2, 12];
  const steps = [100, 1, 2, 100, 3, 4, 100, 5, 6];
  const read = (h: unknown[]) => open(file({ finder: { id: "a", made: 7, outages: [], hours: [h] } })).found!.hours;
  assert.deepEqual(read(old), [hour(1)]);
  assert.deepEqual(read([...old, 8, ...steps]), [{ ...hour(1), providerPing: 8, steps: [[100, 1, 2], [100, 3, 4], [100, 5, 6]] }]);
  for (const s of [steps.slice(0, 8), [...steps, 0], steps.with(1, 99), steps.with(4, 0.5), steps.with(8, -1)])
    assert.deepEqual(read([...old, 8, ...s]), [{ ...hour(1), providerPing: 8 }], s.join());
});

test("an older file from the same finder adds its hours but can't rewrite the ones here", () => {
  const have = saved({ found: found("a", 50, { hours: [hour(50, 0)], outages: [{ start: 1, end: 2, fault: "line" }] }) });
  const r = open(toBackup(saved({ found: found("a", 40, { hours: [hour(40, 3), hour(50, 9)], outages: [{ start: 1, end: 99, fault: "home" }] }) })));
  assert.deepEqual(combine(have, r).next.found, { id: "a", made: 50, outages: [{ start: 1, end: 2, fault: "line" }], hours: [hour(40, 3), hour(50, 0)] });
});

// ---- Messages

test("nothing written in a hostile file reaches the message", () => {
  const bad = "<img src=x onerror=alert(1)>";
  const r = open(file({ [bad]: bad, plan: { download: bad, upload: 5 }, crowded: [bad], watches: [{ ...watch(1), name: bad }], finder: { ...found("a", 7), id: bad, hours: [] }, tests: [bad, line(2, bad)] }));
  assert.equal(restoredText(r, combine(empty, r).news), "Added 1 test, 1 drop monitor session and plan speeds. 1 test couldn't be read.");
});

test("a file with every trouble at once says each of them, in full", () => {
  const mine = range(MAX_ENTRIES, (i) => entry(10_000 - i));
  const r = open(file({ tests: [...mine.map((e) => line(e.at)), line(1), line(2), null] }), mine);
  assert.equal(restoredText(r, combine(saved({ entries: mine }), r).news, false), "Nothing new to add. 5,000 tests are already here. 1 test couldn't be read. 2 tests didn't fit: this page keeps up to 5,000.");
});

// ---- Rules that hold for any input

const KEYS = ["added", "crowded", "dropped", "entries", "found", "hidden", "known", "plan", "shared", "unreadable", "watches"];
test("whatever single characters are damaged, a file is refused or read safely", () => {
  const text = toBackup(full);
  const mine = freeze([entry(25, "Mine"), entry(20, "Mine too")]);
  const { int, pick } = random(1);
  let opened = 0;
  for (let i = 0; i < 4000; i++) {
    const at = int(text.length);
    const bad = text.slice(0, at) + pick([..."0123456789-_.,e%\"{}[]: ", "\u0000", "\ud800", "🏠", ""]) + text.slice(at + 1);
    const why = `character ${at}: ${JSON.stringify(bad.slice(Math.max(0, at - 20), at + 20))}`;
    const r = restore(bad, mine);
    if (!r) continue;
    opened++;
    assert.deepEqual(Object.keys(r).sort(), KEYS, why);
    assert.ok(mine.every((e) => r.entries.includes(e)), why);
    assert.equal(r.added + r.known + r.unreadable + r.dropped, (JSON.parse(bad) as { tests: unknown[] }).tests.length, why);
    // What was let in can be saved and read again without losing anything.
    const next = combine(saved({ entries: mine }), r).next;
    const again = open(toBackup(next));
    assert.deepEqual([again.entries, again.plan, again.watches, again.found, again.unreadable], [next.entries, next.plan, next.watches, next.found, 0], why);
  }
  assert.ok(opened > 500, `only ${opened} files could be opened, so this shows little`);
});

const shape = (r: ReturnType<typeof random>): Saved => {
  const times = range(12, (i) => 12 - i);
  const entries = r.some(times).map((t) => entry(t, r.pick(["", "A", "Ü_🏠"])));
  return {
    entries, crowded: new Set(r.some(ats(entries), 0.3)), watches: r.some(times).map((t) => watch(t, [{ kind: "dropout", start: t, end: t + r.int(9) }])),
    plan: r.pick([NO_PLAN, { download: 10, upload: 0 }, { download: 0, upload: 3 }]),
    found: r.pick([null, "a", "b"].map((id) => id && found(id, 1 + r.int(5), { hours: r.some(times).reverse().map((t) => hour(t, r.int(9))) })) as (Found | null)[]),
  };
};
/** The file's marks on tests that are already here are looked at on their own below. */
const marksOf = (theirs: Saved, have: Saved) => ({ ...theirs, crowded: new Set([...theirs.crowded].filter((t) => !ats(have.entries).includes(t))) });

test("adding never changes its inputs, and everything here is still here after", () => {
  const r = random(2);
  for (let i = 0; i < 500; i++) {
    const [have, theirs] = [freeze(shape(r)), shape(r)];
    const { next } = combine(have, freeze(open(toBackup(theirs), have.entries)));
    const why = `round ${i}: ${toBackup(have)} + ${toBackup(theirs)}`;
    assert.deepEqual(ats(next.entries), [...new Set([...ats(have.entries), ...ats(theirs.entries)])].sort((a, b) => b - a), why);
    for (const e of have.entries) {
      const same = next.entries.find((x) => x.at === e.at)!;
      if (e.name) assert.equal(same, e, why);
      else assert.deepEqual({ ...same, name: undefined }, { ...e, name: undefined }, why); // it may have got a name
    }
    assert.ok(have.watches.every((w) => next.watches.includes(w)), why);
    assert.ok([...have.crowded].every((t) => next.crowded.has(t)), why);
    if (have.found) assert.ok(next.found!.id === have.found.id && have.found.hours.every((h) => next.found!.hours.some((n) => n.at === h.at)), why);
  }
});

test("adding the same file a second time finds nothing new", () => {
  const r = random(3);
  for (let i = 0; i < 500; i++) {
    const [have, text] = [shape(r), toBackup(shape(r))];
    const once = combine(have, open(text, have.entries)).next;
    const twice = combine(once, open(text, once.entries));
    assert.deepEqual([twice.next, twice.news], [once, []], `round ${i}: ${toBackup(have)} + ${text}`);
  }
});

test("undo removes exactly what the file brought, whatever was added or deleted meanwhile", () => {
  const r = random(4);
  for (let i = 0; i < 500; i++) {
    const have = shape(r);
    const { next } = combine(have, open(toBackup(marksOf(shape(r), have)), have.entries));
    const [goneTests, goneWatches] = [new Set(r.some(ats(next.entries), 0.2)), new Set(r.some(next.watches.map((w) => w.start), 0.2))];
    const [newTest, newWatch] = [entry(100 + i), watch(100 + i)];
    const now: Saved = { ...next, entries: [newTest, ...next.entries.filter((e) => !goneTests.has(e.at))], watches: [newWatch, ...next.watches.filter((w) => !goneWatches.has(w.start))], crowded: new Set([...next.crowded, newTest.at]) };
    assert.deepEqual(takeBack(freeze(now), have, next), {
      ...have, entries: [newTest, ...have.entries.filter((e) => !goneTests.has(e.at))],
      watches: [newWatch, ...have.watches.filter((w) => !goneWatches.has(w.start))], crowded: new Set([...have.crowded, newTest.at]),
    }, `round ${i}: ${toBackup(have)}`);
  }
});

// ---- Found while writing these

test("a file with nothing new doesn't quietly mark tests that are here as slowed by others", () => {
  const have = saved({ entries: [entry(2), entry(1)] });
  const r = open(file({ tests: [line(2), line(1)], crowded: [1, 2] }), have.entries);
  const { next, news } = combine(have, r);
  assert.equal(restoredText(r, news), "Nothing new to add. 2 tests are already here.");
  assert.deepEqual([...next.crowded], []);
});

test("finder results in which nothing is readable aren't announced as added", () => {
  const r = open(file({ finder: { id: "a", made: 7, outages: [null], hours: ["damaged"] } }));
  const { next, news } = combine(empty, r);
  assert.equal(restoredText(r, news), "Nothing new to add.");
  assert.deepEqual(combine(next, open(toBackup(saved({ found: found("b", 9) })))).next.found, found("b", 9));
});
