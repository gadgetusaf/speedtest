import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, type Saved, toBackup } from "../../web/backup.ts";
import { detailText, type Found, foundText, type Hour, loadFound, MAX_FINDER_FILE, merge, type Outage, packFound, places, providerOutages, providerTroubles, readFinderFile, saveFound, sideOf, since, type Steps, troubles, troubleText, unpackFound } from "../../web/finder.ts";

const H = 3_600_000;
const T = 500_000 * H;
const LAST = 8.64e15; // the last moment a Date can hold
type Loose = Record<string, unknown>;

const hour = (n: number, more: Loose = {}) => ({ at: T + n * H, watched: H, rounds: 1800, lost: 9, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more }) as Hour;
const full = (n: number, more: Loose = {}) => hour(n, { providerPing: 8, steps: [[1800, 1, 2], [1800, 3, 4], [1800, 5, 6]], ...more });
const out = (start: number, end: number, fault: unknown = "line", more: Loose = {}) => ({ start: T + start, end: T + end, fault, ...more }) as Outage;
const raw = (more: Loose = {}) => ({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 9 * H, outages: [] as unknown[], hours: [hour(0)] as unknown[], ...more });
const read = (more: Loose = {}) => readFinderFile(JSON.stringify(raw(more)));
const found = (more: Partial<Found> = {}): Found => ({ id: "ABC", made: T + 9 * H, outages: [], hours: [hour(0)], ...more });
const show = (v: unknown) => JSON.stringify(v) ?? String(v);

/** A store that works, and shows what is in it. */
function box(text: string | null = null) {
  const s = { text, getItem: (_: string) => s.text, setItem: (_: string, v: string) => void (s.text = v), removeItem: (_: string) => void (s.text = null) };
  return s;
}
const reload = (f: Found) => {
  const s = box();
  saveFound(s, f);
  return loadFound(s);
};
function freeze<T>(x: T): T {
  if (x && typeof x === "object") Object.values(Object.freeze(x)).forEach(freeze);
  return x;
}
/** The same numbers in every run (mulberry32). */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (below: number) => Math.floor(next() * below);
  return { int, pick: <T>(xs: readonly T[]) => xs[int(xs.length)]! };
}
type Random = ReturnType<typeof seeded>;
const FAULTS = ["home", "line", "outside", "beyond", "unclear", "dns", "site"] as const;
function anySteps(r: Random): Steps {
  return [0, 1, 2].map(() => {
    const sent = r.pick([0, 1, 299, 300, 1800]);
    const lost = r.int(r.pick([1, sent + 1, Math.floor(sent / 20) + 1]));
    return [sent, lost, r.int(r.pick([1, sent - lost + 1]))];
  });
}
const anyFound = (r: Random, made: number): Found => freeze({
  id: "ABC", made,
  outages: [...new Set(Array.from({ length: r.int(8) }, () => r.int(20)))].sort((a, b) => a - b).map((n) => out(n * 1000, n * 1000 + r.int(90_000), r.pick(FAULTS), { ...(r.int(3) === 0 && { vpn: true }), ...(r.int(4) === 0 && { offline: true }) })),
  hours: [...new Set(Array.from({ length: 1 + r.int(8) }, () => r.int(12)))].sort((a, b) => a - b).map((n) => hour(n, { lost: r.int(1801), vpn: r.int(1801), ...(r.int(3) > 0 && { providerPing: 1 + r.int(50), steps: anySteps(r) }) })),
});

// ---- The file as a whole

test("a file cut short anywhere is refused", () => {
  const text = JSON.stringify(raw({ outages: [out(0, 5000)], hours: [full(0)] }));
  assert.equal(readFinderFile(text)?.hours.length, 1);
  for (let n = 0; n < text.length; n++) assert.equal(readFinderFile(text.slice(0, n)), null, `cut after ${n} characters`);
});

test("the app and version must match exactly, not just look alike", () => {
  for (const more of [{ app: ["speedtest-finder"] }, { app: "Speedtest-Finder" }, { app: "speedtest-finder\0" }, { app: null }, { version: "1" }, { version: true }, { version: [1] }, { version: 1.5 }, { version: null }])
    assert.equal(read(more), null, show(more));
});

test("an id is 1 to 64 plain characters", () => {
  for (const id of ["a", "_", "-", "Z9_-", "x".repeat(64)]) assert.equal(read({ id })?.id, id, id);
  for (const id of ["", "x".repeat(65), "ABC\n", "\nABC", "A B", "../ABC", "é", "\u0410BC", "ABC\u200b", "\ud83d\ude00", "\ud800", ["ABC"], { length: 3 }, null, true])
    assert.equal(read({ id }), null, show(id));
});

test("the time a file was made must be one that a date can hold", () => {
  for (const made of [0, LAST]) assert.equal(read({ made })?.made, made, `${made}`);
  for (const made of ["-1", `${LAST + 2}`, "1e999", "-1e999", '"5"', "[5]", "true", "{}"])
    assert.equal(readFinderFile(JSON.stringify(raw({ made: "HERE" })).replace('"HERE"', made)), null, made);
});

test("a file nested 200,000 deep is refused, not a crash", () => {
  const deep = "[".repeat(200_000) + "]".repeat(200_000);
  assert.equal(readFinderFile(deep), null);
  assert.deepEqual(readFinderFile(JSON.stringify(raw({ outages: ["HERE"] })).replace('"HERE"', deep))?.outages, []);
});

test("values hidden under __proto__ don't count and don't leak", () => {
  const { app, version, ...rest } = raw();
  const hidden = `{"app":"${app}","version":${version},"__proto__":${JSON.stringify(rest)}}`;
  assert.equal(readFinderFile(hidden), null);
  const list = JSON.stringify(raw({ hours: [hour(0), "HERE"] })).replace('"HERE"', `{"__proto__":${JSON.stringify(hour(1, { polluted: 1 }))}}`);
  assert.deepEqual(readFinderFile(list)?.hours, [hour(0)]);
  assert.equal(loadFound(box(`{"hours":[],"__proto__":{"id":"ABC","made":5,"outages":[]}}`)), null);
  assert.equal(({} as Loose).polluted, undefined);
});

test("nothing unknown is copied from the file or its hours", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const f = read({ html: evil, toString: evil, hours: [full(0, { html: evil, toJSON: evil })] })!;
  assert.deepEqual(f, { id: "ABC", made: T + 9 * H, outages: [], hours: [full(0)] });
});

test("a file whose hours are all damaged is refused, even with good outages", () => {
  assert.equal(read({ outages: [out(0, 5000)], hours: [hour(0, { rounds: 0 }), null, "x"] }), null);
});

test("90 days of busy results fit the limits, and all are read", () => {
  const hours = Array.from({ length: 90 * 24 }, (_, i) => full(i, { routerPing: 3.123456789012345, internetPing: 12.123456789012345, providerPing: 8.123456789012345 }));
  const outages = Array.from({ length: 2000 }, (_, i) => out(i * 9000, i * 9000 + 4321, "outside", { vpn: true }));
  const text = JSON.stringify(raw({ hours, outages }));
  assert.ok(text.length < 1_000_000 && MAX_FINDER_FILE >= 1_000_000, `${text.length} of ${MAX_FINDER_FILE}`);
  const f = readFinderFile(text)!;
  assert.deepEqual([f.hours.length, f.outages.length], [2160, 2000]);
});

// ---- Outages

test("an outage with an unknown fault is left out", () => {
  for (const fault of ["Home", "home ", "", "constructor", "hasOwnProperty", "h\u043eme", null, 0, true, {}, []])
    assert.deepEqual(read({ outages: [out(0, 5000, fault), out(9000, 9500)] })?.outages, [out(9000, 9500)], show(fault));
});

test("a fault inside a list is not a fault", () => {
  assert.deepEqual(read({ outages: [out(0, 5000, ["home"])] })?.outages, []);
});

test("only a true flag counts as VPN or offline", () => {
  for (const flag of [1, "true", "false", [], {}, null, false]) {
    const [o] = read({ outages: [out(0, 5000, "outside", { vpn: flag, offline: flag })] })!.outages;
    assert.deepEqual(o, out(0, 5000, "outside"), show(flag));
    assert.equal(sideOf(o!), "provider", show(flag));
  }
});

test("outage times reach from 1970 to the last date, and no further", () => {
  const kept = (start: number, end: number) => read({ outages: [{ start, end, fault: "line" }] })!.outages.length;
  assert.deepEqual([kept(0, 0), kept(0, LAST), kept(LAST, LAST)], [1, 1, 1]);
  assert.deepEqual([kept(-1, 5), kept(0, LAST + 2), kept(6, 5)], [0, 0, 0]);
});

test("a damaged copy doesn't replace a good outage or hour", () => {
  const f = read({ outages: [out(0, 5000), out(0, -1), out(0, 9000, "nope")], hours: [hour(0), hour(0, { lost: -1 }), hour(0, { watched: "x" })] })!;
  assert.deepEqual([f.outages, f.hours], [[out(0, 5000)], [hour(0)]]);
});

test("copies of one outage don't push others out", () => {
  const others = Array.from({ length: 1999 }, (_, i) => out(i * 1000, i * 1000 + 500));
  const copies = Array.from({ length: 3000 }, (_, i) => out(5e6, 5e6 + i));
  assert.deepEqual(read({ outages: [...others, ...copies] })!.outages, [...others, out(5e6, 5e6 + 2999)]);
});

test("of too many hours in any order, the newest 91 days stay, oldest first", () => {
  const n = 3000;
  const hours = Array.from({ length: n }, (_, i) => hour((i * 1009) % n)); // 1009 shares no factor with 3000
  assert.deepEqual(read({ hours })!.hours.map((h) => h.at), Array.from({ length: 2184 }, (_, i) => T + (n - 2184 + i) * H));
});

// ---- Hours

const keeps = (more: Loose) => read({ hours: [hour(5), hour(0, more)] })!.hours.length === 2;

test("an hour with any number missing or damaged is left out, from a file and from storage", () => {
  const good = [hour(5)];
  for (const key of ["at", "watched", "rounds", "lost", "router", "provider", "vpn", "routerPing", "internetPing"]) {
    for (const v of [undefined, null, "5", [5], true, -1]) {
      const damaged = [hour(0, { [key]: v }), ...good];
      assert.deepEqual(read({ hours: damaged })!.hours, good, `file, ${key}: ${show(v)}`);
      assert.deepEqual(loadFound(box(JSON.stringify(packFound(found({ hours: damaged })))))!.hours, good, `storage, ${key}: ${show(v)}`);
    }
    for (const v of [NaN, Infinity]) assert.deepEqual(unpackFound(packFound(found({ hours: [hour(0, { [key]: v }), ...good] })))!.hours, good, `${key}: ${v}`);
  }
});

test("no count of an hour can be higher than its rounds", () => {
  for (const key of ["lost", "router", "provider", "vpn"]) {
    assert.ok(keeps({ rounds: 7, lost: 0, router: 0, provider: 0, [key]: 7 }), `${key} equal`);
    assert.ok(!keeps({ rounds: 7, lost: 0, router: 0, provider: 0, [key]: 8 }), `${key} above`);
  }
});

test("rounds, watched time and pings have upper limits", () => {
  for (const [key, most] of [["rounds", 1e5], ["watched", 2 * H], ["routerPing", 1e5], ["internetPing", 1e5]] as const) {
    assert.ok(keeps({ [key]: most }), `${key} ${most}`);
    assert.ok(!keeps({ [key]: most + 1 }), `${key} ${most + 1}`);
  }
});

test("a bad ping to the provider costs only that ping", () => {
  const { providerPing: _, ...rest } = full(0);
  for (const providerPing of [-1, 1e5 + 1, "8", null, [8]]) assert.deepEqual(read({ hours: [full(0, { providerPing })] })!.hours, [rest], show(providerPing));
});

test("lost and slow pings can add up to all that were sent, but not to more", () => {
  const kept = (row: number[]) => read({ hours: [hour(0, { steps: [[0, 0, 0], row, [1800, 0, 0]] })] })!.hours[0]!.steps?.[1];
  for (const row of [[0, 0, 0], [10, 4, 6], [10, 10, 0], [1e5, 0, 1e5]]) assert.deepEqual(kept(row), row, show(row));
  for (const row of [[0, 0, 1], [10, 4, 7], [10, 11, 0], [1e5 + 1, 0, 0]]) assert.equal(kept(row), undefined, show(row));
});

test("steps of the wrong shape are left out, and the hour stays", () => {
  const ok = [9, 0, 0];
  for (const steps of [[ok, ok, ok, ok], [ok, ok], [ok, ok, [9, 0]], [ok, ok, [9, 0, 0, 0]], [ok, null, ok], [ok, ok, [9, null, 0]], [ok, ok, [9, [0], 0]], { 0: ok, 1: ok, 2: ok, length: 3 }, "999", null])
    assert.deepEqual(read({ hours: [hour(0, { steps })] })!.hours, [hour(0)], show(steps));
});

// ---- Storage

test("blocked storage reads as no results", () => {
  const blocked = { ...box(), getItem: () => { throw new DOMException("denied", "SecurityError"); } };
  assert.equal(loadFound(blocked), null);
});

test("a full storage is reported to the page, and what was saved stays", () => {
  const s = box();
  saveFound(s, found());
  const quota = new DOMException("full", "QuotaExceededError");
  const fullStore = { ...s, getItem: s.getItem, setItem: () => { throw quota; } };
  assert.throws(() => saveFound(fullStore, found({ made: T + 10 * H })), (e) => e === quota);
  assert.deepEqual(loadFound(fullStore), found());
});

test("results can be removed even when storage is too full to write", () => {
  const s = box("old");
  saveFound(Object.assign(s, { setItem: () => { throw new Error("full"); } }), null);
  assert.equal(s.text, null);
});

test("saved results cut short anywhere, or replaced by junk, read as none", () => {
  const text = JSON.stringify(packFound(found({ outages: [out(0, 5000)], hours: [full(0)] })));
  for (let n = 0; n < text.length; n++) assert.equal(loadFound(box(text.slice(0, n))), null, `cut after ${n} characters`);
  for (const junk of ["undefined", "NaN", "[object Object]", "true", '"hours"', "[]", "[[1]]", '{"hours":{"length":1}}', '{"hours":[]}', "\0"]) assert.equal(loadFound(box(junk)), null, show(junk));
});

test("a saved hour cut short loses only what is missing", () => {
  const h = full(0);
  const { steps: _s, ...noSteps } = h;
  const { providerPing: _p, ...basic } = noSteps;
  const { hours: [row], ...rest } = packFound(found({ hours: [h] }));
  assert.equal(row!.length, 19);
  for (let n = 0; n <= 20; n++) {
    const want = n < 9 ? [] : n === 9 ? [basic] : n === 19 ? [h] : [noSteps];
    assert.deepEqual(unpackFound({ ...rest, hours: [[...row!, 0].slice(0, n)] })!.hours, want, `${n} numbers`);
  }
});

test("restoring a backup of the very same results finds nothing new", () => {
  const { providerPing: _, ...h } = full(0, { provider: 0 });
  const have: Saved = { entries: [], plan: { download: 0, upload: 0 } as Saved["plan"], crowded: new Set() as Saved["crowded"], watches: [], found: read({ hours: [h] }) };
  assert.deepEqual(combine(have, restore(toBackup(have), [])!).news, []);
});

test("a ping to the provider outlasts a reload when the steps were damaged", () => {
  const f = read({ hours: [full(0, { steps: "damaged" })] })!;
  assert.match(detailText(f), / and 8\.0 ms to the provider, /);
  assert.equal(detailText(reload(f)!), detailText(f));
});

test("many random results are the same after a reload", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const f = anyFound(seeded(seed), T);
    assert.deepEqual(reload(f), f, `seed ${seed}`);
  }
});

// ---- Adding files and choosing a period

test("ids that differ only in case are different finders", () => {
  const theirs = found({ id: "abc", hours: [hour(3)] });
  assert.equal(merge(found(), theirs), theirs);
});

test("of two files made at the same moment, the one just opened wins", () => {
  const file = found({ outages: [out(0, 9000, "home")], hours: [hour(0, { lost: 2 })] });
  assert.deepEqual(merge(found({ outages: [out(0, 5000)] }), file), file);
});

test("adding files never goes over the limits, and drops the oldest", () => {
  const part = (from: number, made: number) => found({ made, outages: Array.from({ length: 1500 }, (_, i) => out((from + i) * 1000, (from + i) * 1000 + 1)), hours: Array.from({ length: 1500 }, (_, i) => hour(from + i)) });
  const m = merge(part(1500, 2), part(0, 1)); // an older file, opened later
  assert.deepEqual([m.outages.length, m.outages[0]!.start, m.outages.at(-1)!.start], [2000, T + 1000 * 1000, T + 2999 * 1000]);
  assert.deepEqual([m.hours.length, m.hours[0]!.at, m.hours.at(-1)!.at], [2184, T + 816 * H, T + 2999 * H]);
});

/** The pings, the lookups and the visits to the site can each find a fault at the same moment. */
const checkOf = (o: Outage) => (o.fault === "dns" || o.fault === "site" ? o.fault : "pings");
test("the order of random files doesn't matter, and adding one again changes nothing", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const r = seeded(seed);
    const [a, b] = [anyFound(r, 1), anyFound(r, 2)];
    const m = merge(a, b);
    assert.deepEqual(merge(b, a), m, `seed ${seed}, other order`);
    assert.deepEqual(merge(m, a), m, `seed ${seed}, older again`);
    assert.deepEqual(m.hours.map((h) => h.at), [...new Set([...a.hours, ...b.hours].map((h) => h.at))].sort((x, y) => x - y), `seed ${seed}, hours`);
    for (const o of b.outages) assert.deepEqual(m.outages.find((x) => x.start === o.start && checkOf(x) === checkOf(o)), o, `seed ${seed}, newer outage`);
  }
});

test("a period begins to the millisecond, and one before 1970 has everything", () => {
  const now = T + 24 * H;
  const f = freeze(found({ outages: [out(-9, 0), out(-9, 1, "home")], hours: [hour(-1), hour(-1, { at: T - H + 1 }), hour(0)] }));
  const day = since(f, 1, now);
  assert.deepEqual(day.outages, [out(-9, 1, "home")]);
  assert.deepEqual(day.hours.map((h) => h.at - T), [1 - H, 0]);
  assert.deepEqual(since(f, 30, 0), f);
  assert.equal(since(f, 0, NaN), f);
});

// ---- What the page says

test("an outage from 1970 to the end of time is still written in plain days", () => {
  assert.equal(foundText(found({ outages: [{ start: 0, end: LAST, fault: "beyond" }] })), "Watched for 1 h: 1 outage, 100000000 days in total. 1 from the line or provider.");
});

test("hours in which nothing was watched give no totals", () => {
  const f = found({ outages: [out(0, 5000)], hours: [hour(0, { watched: 0 }), hour(1, { watched: 0 })] });
  assert.equal(foundText(f), "Nothing was watched in this period.");
  assert.equal(providerOutages(f), null);
});

test("without a single answer there is no made-up ping", () => {
  const none = { lost: 1800, routerPing: 0, internetPing: 0, providerPing: 0 };
  assert.equal(detailText(found({ hours: [hour(0, { ...none, router: 0, provider: 0 })] })), "The router didn't answer reliably, so problems at home may be listed as unclear. The provider's first step didn't answer reliably, so problems there are listed as after your router.");
  assert.equal(detailText(found({ hours: [hour(0, none)] })), "");
  assert.equal(detailText(found({ hours: [] })), "");
});

test("hours without an answer don't pull the typical ping down", () => {
  const silent = { routerPing: 0, internetPing: 0, providerPing: 0, lost: 1800 };
  assert.equal(detailText(found({ hours: [hour(0, silent), hour(1, silent), full(2, { lost: 0, routerPing: 0 })] })), "Typical ping 12 ms to the internet and 8.0 ms to the provider, with 66.7% of pings lost.");
});

test("pings are only judged from 300 on, and from exactly 1% lost or 5% slow", () => {
  const good = [1000, 0, 0];
  const kinds = (row: number[]) => (["loss", "lag"] as const).map((k) => places([[good, good, row]], k)[0]);
  assert.deepEqual(kinds([299, 299, 0]), [null, null]);
  assert.deepEqual(kinds([300, 3, 0]), ["beyond", null]);
  assert.deepEqual(kinds([1000, 9, 0]), [null, null]);
  assert.deepEqual(kinds([1000, 0, 50]), [null, "beyond"]);
  assert.deepEqual(kinds([1000, 0, 49]), [null, null]);
  assert.deepEqual(kinds([1000, 1000, 0]), ["beyond", null]); // none came back, so none was slow
});

test("an hour in which no step before the internet was checked is unclear", () => {
  const f = found({ hours: [hour(0, { steps: [[0, 0, 0], [0, 0, 0], [1800, 1800, 0]] })] });
  assert.deepEqual(troubleText(f), ["In 1 of 1 hour at least 1% of pings got lost: 1 unclear where.", "In none of 1 hour at least 5% of pings took 60 ms longer than usual."]);
  assert.deepEqual(troubles(f, "loss"), [{ at: T, place: "unclear", side: "other", share: 1 }]);
});

test("a period without hours has no trouble at the provider", () => {
  const all = found({ hours: [hour(0, { steps: [[1800, 0, 0], [1800, 0, 0], [1800, 90, 0]] })] });
  const none = since(all, 30, T + 100 * 24 * H);
  assert.deepEqual(none.hours, []);
  assert.equal(providerTroubles(none, all), "");
});

test("the report lists the five longest outages without changing the results", () => {
  const seconds = [3, 9, 1, 9, 5, 7, 2];
  const f = freeze(found({ outages: [out(-9e6, -1, "home"), ...seconds.map((s, i) => out(i * 60_000, i * 60_000 + s * 1000))] }));
  assert.deepEqual(providerOutages(f)!.longest.map((o) => [(o.start - T) / 60_000, (o.end - o.start) / 1000]), [[1, 9], [3, 9], [5, 7], [4, 5], [0, 3]]);
});

test("random hours never give an impossible share, place or side", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const f = anyFound(seeded(seed), T);
    for (const [kind, least] of [["loss", 0.01], ["lag", 0.05]] as const) {
      const want = f.hours.flatMap((h) => {
        const [sent, lost, slow] = h.steps?.[2] ?? [0, 0, 0];
        const share = kind === "loss" ? lost! / sent! : sent! > lost! ? slow! / (sent! - lost!) : 0;
        return sent! >= 300 && share >= least ? [{ at: h.at, share }] : [];
      });
      const got = troubles(f, kind);
      assert.deepEqual(got.map(({ at, share }) => ({ at, share })), want, `seed ${seed}, ${kind}`);
      for (const t of got) {
        const vpn = f.hours.find((h) => h.at === t.at)!.vpn > 900;
        const side = { home: "home", line: "provider", beyond: "provider", after: vpn ? "other" : "provider", inside: "other", unclear: "other" }[t.place];
        assert.equal(t.side, side, `seed ${seed}, ${kind}, ${t.place}`);
      }
    }
  }
});

test("files with random damage are refused or come out clean", () => {
  const JUNK = [null, true, "", "<b>", "NaN", -1, 0, 0.5, 1e9, 1e300, [], {}, [[]], "\ud800", { __proto__: null, length: 3 }];
  let kept = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const r = seeded(seed);
    const file = structuredClone(raw({ outages: [out(0, 5000), out(9000, 9900, "outside", { vpn: true })], hours: [full(0), full(1)] })) as unknown as Loose;
    for (let n = 1 + r.int(3); n; n--) {
      let at = file;
      let key = r.pick(Object.keys(at).slice(2)); // past the app and version
      while (at[key] && typeof at[key] === "object" && Object.keys(at[key]).length && r.int(5)) {
        at = at[key] as Loose;
        key = r.pick(Object.keys(at));
      }
      at[key] = structuredClone(r.pick(JUNK));
    }
    const f = readFinderFile(JSON.stringify(file));
    if (!f) continue;
    kept++;
    const name = `seed ${seed}: ${JSON.stringify(file)}`;
    assert.deepEqual(readFinderFile(JSON.stringify({ app: "speedtest-finder", version: 1, ...f })), f, `read again, ${name}`);
    const said = [foundText(f), detailText(f), providerTroubles(f), providerOutages(f)?.text ?? "", ...troubleText(f)].join("\n");
    assert.doesNotMatch(said, /NaN|undefined|null|Infinity|\[object|<|-\d/, name);
    for (const h of f.hours) assert.ok(h.rounds >= 1 && Math.max(h.lost, h.router, h.provider, h.vpn) <= h.rounds && h.watched <= 2 * H, name);
    for (const o of f.outages) assert.ok(o.end >= o.start && FAULTS.includes(o.fault), name);
  }
  assert.ok(kept > 300, `only ${kept} files were read`);
});
