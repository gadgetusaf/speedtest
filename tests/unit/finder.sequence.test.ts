import assert from "node:assert/strict";
import { test } from "node:test";
import { combine, restore, type Saved, toBackup } from "../../web/backup.ts";
import { detailText, type Found, foundText, type Hour, loadFound, merge, type Outage, packFound, providerOutages, providerTroubles, readFinderFile, saveFound, since, type Steps, troubles, troubleText, unpackFound } from "../../web/finder.ts";

// Order, time and failure: results opened twice, late or half-written, clocks that
// jump, and storage that gives up.

const H = 3_600_000;
const DAY = 24 * H;
const T = Date.UTC(2026, 5, 1);
const CALM: Steps = [[1800, 0, 0], [1800, 0, 0], [1800, 1, 0]];
/** 3% lost between the router and the provider. */
const LINE: Steps = [[1800, 0, 0], [1800, 54, 0], [1800, 54, 0]];

const hourAt = (at: number, more: Partial<Hour> = {}): Hour => ({ at, watched: H, rounds: 1800, lost: 9, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const hour = (n: number, more: Partial<Hour> = {}) => hourAt(T + n * H, more);
const measured = (at: number, steps: Steps) => hourAt(at, { providerPing: 8, steps });
/** `start` and `seconds` in seconds after T. */
const out = (start: number, seconds: number, fault: Outage["fault"] = "line", more: Partial<Outage> = {}): Outage => ({ start: T + start * 1000, end: T + (start + seconds) * 1000, fault, ...more });
const found = (more: Partial<Found> = {}): Found => ({ id: "ABC", made: T + 3 * H, outages: [], hours: [hour(0), hour(1), hour(2)], ...more });
const text = (f: Found) => JSON.stringify({ app: "speedtest-finder", version: 1, ...f });
function read(f: Found): Found {
  const r = readFinderFile(text(f));
  assert.ok(r, "the test's own file must be readable");
  return r;
}
const hoursAfter = (f: Found) => f.hours.map((h) => (h.at - T) / H);

/** Any change to it throws, as modules are strict. */
function frozen<X>(x: X): X {
  if (x && typeof x === "object") {
    Object.values(x).forEach(frozen);
    Object.freeze(x);
  }
  return x;
}
function memory() {
  const box = new Map<string, string>();
  return {
    box,
    getItem: (k: string) => box.get(k) ?? null,
    setItem: (k: string, v: string) => void box.set(k, v),
    removeItem: (k: string) => void box.delete(k),
  };
}
function inZone(zone: string, run: () => void) {
  const was = process.env.TZ;
  process.env.TZ = zone;
  try {
    run();
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
}
const NO_LAG = (n: number) => `In none of ${n} hour${n === 1 ? "" : "s"} at least 5% of pings took 60 ms longer than usual.`;
const LOST = (bad: number, of: number, then = "") => `In ${bad} of ${of} hour${of === 1 ? "" : "s"} at least 1% of pings got lost: ${bad} on the line to the provider.${then}`;
/** Bad hours at these times, and one calm hour before them. */
const badAt = (...ats: number[]) => found({ made: Math.max(...ats) + H, hours: [measured(Math.min(...ats) - 48 * H, CALM), ...ats.map((at) => measured(at, LINE))] });

// Opening files

test("three files of a growing series end the same, whatever order they are opened in", () => {
  const first = read(found({ made: T + 1.5 * H, outages: [out(5000, 400, "unclear")], hours: [hour(0), hour(1, { watched: H / 2, rounds: 900 })] }));
  const second = read(found({ made: T + 2.5 * H, outages: [out(5000, 900, "outside")], hours: [hour(0), hour(1), hour(2, { watched: H / 2, rounds: 900 })] }));
  const third = read(found({ made: T + 4 * H, outages: [out(5000, 900, "outside"), out(11_000, 5)], hours: [hour(0), hour(1), hour(2), hour(3)] }));
  const files = { first, second, third };
  for (const order of [["first", "second", "third"], ["first", "third", "second"], ["second", "first", "third"], ["second", "third", "first"], ["third", "first", "second"], ["third", "second", "first"]] as (keyof typeof files)[][])
    assert.deepEqual(order.reduce<Found | null>((have, name) => merge(have, files[name]), null), third, order.join(", "));
});

test("of two files written at the same moment, the one opened last counts", () => {
  const a = found({ outages: [out(10, 5, "unclear")], hours: [hour(0, { lost: 1 })] });
  const b = found({ outages: [out(10, 5, "line")], hours: [hour(0, { lost: 2 })] });
  assert.deepEqual(merge(a, b), b);
  assert.deepEqual(merge(b, a), a);
});

test("merging leaves both sides as they were, so that undo can bring them back", () => {
  const have = frozen(found({ outages: [out(50, 5)], hours: [hour(1), hour(0)] }));
  const file = frozen(found({ made: T + 9 * H, outages: [out(20, 5)], hours: [hour(8), hour(7)] }));
  const m = merge(have, file);
  assert.deepEqual(hoursAfter(m), [0, 1, 7, 8]);
  assert.deepEqual(m.outages, [out(20, 5), out(50, 5)]);
});

test("results that the finder itself has dropped by now are kept", () => {
  const spring = found({ made: T + 2 * H, outages: [out(60, 30, "home")], hours: [hour(0), hour(1)] });
  const autumn = found({ made: T + 91 * DAY, outages: [out(90 * 86_400, 5)], hours: [hour(90 * 24)] });
  const m = merge(spring, autumn);
  assert.deepEqual(hoursAfter(m), [0, 1, 2160]);
  assert.deepEqual(m.outages.map((o) => o.fault), ["home", "line"]);
});

test("when it is full, new hours push out the oldest ones", () => {
  const full = found({ made: T + 2184 * H, hours: Array.from({ length: 2184 }, (_, i) => hour(i)) });
  const day = found({ made: T + 2208 * H, hours: Array.from({ length: 24 }, (_, i) => hour(2184 + i)) });
  const m = merge(full, day);
  assert.deepEqual([m.hours.length, hoursAfter(m)[0], hoursAfter(m).at(-1)], [2184, 24, 2207]);
});

test("when it is full, an old file opened late pushes nothing out", () => {
  const full = found({ made: T + 9999 * H, outages: Array.from({ length: 2000 }, (_, i) => out(1000 + i * 10, 1)), hours: Array.from({ length: 2184 }, (_, i) => hour(100 + i)) });
  const old = found({ made: T + H, outages: [out(5, 1, "home")], hours: [hour(0)] });
  assert.deepEqual(merge(full, old), full);
});

test("a finder whose clock was set back doesn't lose the hours it wrote before", () => {
  const ahead = found({ made: T + 50 * H, outages: [out(49 * 3600, 5, "home")], hours: [hour(48), hour(49)] });
  const corrected = found({ made: T + 3 * H, outages: [out(3600, 5)], hours: [hour(1), hour(2)] });
  const m = merge(ahead, corrected);
  assert.deepEqual(hoursAfter(m), [1, 2, 48, 49]);
  assert.deepEqual(m.outages.map((o) => o.fault), ["line", "home"]);
  assert.equal(m.made, T + 50 * H);
});

test("an hour is replaced whole: a finder without counts leaves none of the old ones", () => {
  const counted = found({ hours: [measured(T, LINE)] });
  const plain = found({ made: T + 4 * H, hours: [hour(0)] });
  assert.deepEqual(merge(counted, plain).hours, [hour(0)]);
  assert.deepEqual(troubleText(merge(counted, plain)), []);
});

test("going to another finder and back starts afresh, not with a mix", () => {
  const a = found({ outages: [out(10, 5)] });
  const b = found({ id: "OTHER", hours: [hour(9)] });
  const later = found({ made: T + 5 * H, hours: [hour(4)] });
  assert.deepEqual(merge(merge(merge(null, a), b), later), later);
});

// Files as the finder leaves them

test("a download cut short anywhere is refused", () => {
  const whole = text(found({ outages: [out(5, 5)], hours: [measured(T, LINE)] }));
  assert.ok(readFinderFile(whole));
  for (let n = 0; n < whole.length; n++) assert.equal(readFinderFile(whole.slice(0, n)), null, `cut after ${n} characters`);
});

test("hours written out of order, after a clock was set back, are read oldest first", () => {
  assert.deepEqual(hoursAfter(read(found({ hours: [hour(5), hour(1), hour(3), hour(0)] }))), [0, 1, 3, 5]);
});

test("an hour that is in the file twice counts once, as written last", () => {
  const f = read(found({ hours: [hour(0, { watched: H / 2 }), hour(1), hour(0)] }));
  assert.deepEqual(f.hours, [hour(0), hour(1)]);
  assert.equal(foundText(f), "Watched for 2 h: no outages.");
});

test("an outage that is in the file twice counts once, as written last", () => {
  const f = read(found({ outages: [out(100, 4, "unclear"), out(500, 6), out(100, 10, "home")] }));
  assert.deepEqual(f.outages, [out(100, 10, "home"), out(500, 6)]);
  assert.equal(foundText(f), "Watched for 3 h: 2 outages, 16 s in total. 1 at home, 1 from the line or provider.");
});

test("an outage over at once is still one", () => {
  assert.equal(foundText(read(found({ outages: [out(100, 0, "dns")] }))), "Watched for 3 h: 1 outage, 1 s in total. 1 other.");
});

test("an hour lived twice, by a clock set back, is kept up to twice its length", () => {
  const f = read(found({ hours: [hour(0, { watched: 2 * H, rounds: 3600 }), hour(1, { watched: 2 * H + 1, rounds: 3600 })] }));
  assert.deepEqual(hoursAfter(f), [0]);
  assert.equal(foundText(f), "Watched for 2 h: no outages.");
});

test("results from before the clock was set are read, though they lie after the file's own time", () => {
  const f = read(found({ made: T, hours: [hour(30)], outages: [out(30 * 3600, 5)] }));
  assert.deepEqual([hoursAfter(f), f.outages.length, f.made], [[30], 1, T]);
});

// Periods

test("an outage that ends as the period begins is out, and one that reaches into it is whole", () => {
  const now = T + 2 * DAY; // the last day begins 86,400 s after T
  const f = frozen(found({ outages: [out(86_300, 100, "home"), out(86_310, 90.001, "line"), out(90_000, 5, "dns")] }));
  assert.deepEqual(since(f, 1, now).outages, [out(86_310, 90.001, "line"), out(90_000, 5, "dns")]);
});

test("an outage longer than the period is still in it", () => {
  const f = found({ outages: [out(0, 5 * 86_400)] });
  assert.deepEqual(since(f, 1, T + 3 * DAY).outages, f.outages);
});

test("an hour that ends as the period begins is out, and one partly in it is in", () => {
  const f = found({ hours: [hour(22), hour(23), hour(24)] });
  assert.deepEqual(hoursAfter(since(f, 1, T + 2 * DAY)), [24]);
  assert.deepEqual(hoursAfter(since(f, 1, T + 2 * DAY - 1)), [23, 24]);
});

test("looking at a short period and then a longer one brings everything back", () => {
  const f = frozen(found({ made: T + 40 * DAY, outages: [out(5, 5), out(39.5 * 86_400, 5)], hours: [hour(0), hour(35 * 24), hour(39 * 24 + 12)] }));
  const seen = [1, 7, 30, 0].map((days) => [since(f, days, f.made).hours.length, since(f, days, f.made).outages.length]);
  assert.deepEqual(seen, [[1, 1], [2, 1], [2, 1], [3, 2]]);
});

test("results ahead of the clock stay in every period", () => {
  const f = found({ outages: [out(9 * 86_400, 5)], hours: [hour(9 * 24)] });
  for (const days of [1, 7, 30, 0]) assert.deepEqual(since(f, days, T), f, `${days} days`);
});

for (const [change, noon] of [["starts", "2026-03-08T16:00Z"], ["ends", "2026-11-01T17:00Z"]] as const)
  test(`the last day is 24 hours long when daylight saving ${change}`, () => {
    inZone("America/New_York", () => {
      const now = Date.parse(noon);
      assert.equal(new Date(now).getHours(), 12);
      const f = found({ hours: Array.from({ length: 30 }, (_, i) => hourAt(now - (30 - i) * H)) });
      const { hours } = since(f, 1, now);
      assert.deepEqual([hours.length, hours[0]!.at], [24, now - DAY]);
    });
  });

test("time with the computer asleep isn't watched time", () => {
  const f = found({ made: T + 8 * DAY, hours: [hour(0, { watched: H / 4 }), hour(1, { watched: 0 }), hour(7 * 24)] });
  assert.equal(foundText(f), "Watched for 1 h 15 min: no outages.");
});

test("a period slept through says so, and doesn't claim there were no outages", () => {
  const f = found({ outages: [out(5, 5)], hours: [hour(0, { watched: 0 })] });
  assert.equal(foundText(f), "Nothing was watched in this period.");
  assert.equal(providerOutages(f), null);
});

// Times of day

test("one bad evening isn't a habit, but a second one makes it one", () => {
  inZone("UTC", () => {
    const evening = [18, 19, 20].map((h) => T + h * H);
    assert.deepEqual(troubleText(badAt(...evening)), [LOST(3, 4), NO_LAG(4)]);
    assert.deepEqual(troubleText(badAt(...evening, T + DAY + 21 * H)), [LOST(4, 5, " Mostly evenings."), NO_LAG(5)]);
  });
});

test("a time of day is named from two thirds of the bad hours on", () => {
  inZone("UTC", () => {
    const evenings = [18, 19, 24 + 18, 24 + 19].map((h) => T + h * H);
    const others = [1, 7, 13].map((h) => T + h * H);
    assert.equal(troubleText(badAt(...evenings, ...others.slice(0, 2)))[0], LOST(6, 7, " Mostly evenings."));
    assert.equal(troubleText(badAt(...evenings, ...others))[0], LOST(7, 8));
  });
});

test("trouble from late evening into the night is neither evenings nor nights", () => {
  inZone("UTC", () => {
    const ats = [0, 1].flatMap((day) => [22, 23, 24, 25].map((h) => T + day * DAY + h * H));
    assert.equal(troubleText(badAt(...ats))[0], LOST(8, 9));
  });
});

test("after travelling, times of day follow the clock on the wall", () => {
  const f = badAt(...[0, 1, 2].map((day) => T + day * DAY + 19 * H));
  for (const [zone, part] of [["UTC", "evenings"], ["Asia/Tokyo", "nights"], ["America/Los_Angeles", "afternoons"], ["Pacific/Auckland", "mornings"]] as const)
    inZone(zone, () => assert.equal(troubleText(f)[0], LOST(3, 4, ` Mostly ${part}.`), zone));
});

test("the hour that daylight saving repeats is two hours of one night", () => {
  inZone("America/New_York", () => {
    const night = ["2026-11-01T05:00Z", "2026-11-01T06:00Z", "2026-11-01T07:00Z"].map((t) => Date.parse(t));
    assert.deepEqual(night.map((t) => new Date(t).getHours()), [1, 1, 2]);
    assert.equal(troubleText(badAt(...night))[0], LOST(3, 4));
    assert.equal(troubleText(badAt(...night, Date.parse("2026-11-02T06:00Z")))[0], LOST(4, 5, " Mostly nights."));
  });
});

test("5 in the morning becomes 6 when daylight saving starts", () => {
  inZone("America/New_York", () => {
    const at10 = (...days: number[]) => troubleText(badAt(...days.map((d) => Date.UTC(2026, 2, d, 10))))[0];
    assert.equal(at10(5, 6, 7), LOST(3, 4, " Mostly nights."));
    assert.equal(at10(8, 9, 10), LOST(3, 4, " Mostly mornings."));
  });
});

// Loss and lag over time

test("a router that drops pings in calm hours isn't blamed later, even if only the bad hour is shown", () => {
  const all = found({ made: T + 3 * DAY, hours: [measured(T, [[1800, 180, 0], [1800, 0, 0], [1800, 1, 0]]), measured(T + 70 * H, [[1800, 180, 0], [1800, 180, 0], [1800, 180, 0]])] });
  const day = since(all, 1, all.made);
  assert.deepEqual(troubles(day, "loss", all), [{ at: T + 70 * H, place: "inside", side: "other", share: 0.1 }]);
  assert.equal(troubleText(day, all)[0], "In 1 of 1 hour at least 1% of pings got lost: 1 at home or on the line.");
});

test("a finder updated halfway counts only the hours it could measure", () => {
  const f = found({ hours: [hour(0), hour(1), measured(T + 2 * H, LINE), measured(T + 3 * H, CALM)] });
  assert.deepEqual(troubleText(f), [LOST(1, 2), NO_LAG(2)]);
  assert.equal(providerTroubles(f), "In 1 of 2 hours, at least 1% of pings got lost after the home router.");
});

test("an hour just begun is judged only after 300 pings", () => {
  const begun = (n: number) => found({ hours: [measured(T, [[n, 0, 0], [n, 30, 0], [n, 30, 0]])] });
  assert.deepEqual(troubleText(begun(299)), []);
  assert.deepEqual(troubleText(begun(300)), [LOST(1, 1), NO_LAG(1)]);
});

test("a VPN switched on during an hour clears the provider only if it was on for most of it", () => {
  const steps: Steps = [[1800, 0, 0], [0, 0, 0], [1800, 54, 0]];
  const side = (vpn: number) => troubles(found({ hours: [hour(0, { vpn, provider: 0, steps })] }), "loss").map((t) => [t.place, t.side]);
  assert.deepEqual(side(900), [["after", "provider"]]);
  assert.deepEqual(side(901), [["after", "other"]]);
});

test("a period without any hours has no troubles, whatever happened before it", () => {
  const all = found({ hours: [measured(T, LINE)] });
  const none = since(all, 30, T + 60 * DAY);
  assert.deepEqual(none.hours, []);
  assert.deepEqual(troubles(none, "loss", all), []);
  assert.equal(providerTroubles(none, all), "");
});

test("an hour in which nothing answered doesn't pull the typical ping down", () => {
  const f = found({ hours: [hour(0, { internetPing: 20 }), hour(1, { internetPing: 0, routerPing: 0, router: 0, provider: 0, lost: 1800 }), hour(2, { internetPing: 30 })] });
  assert.equal(detailText(f), "Typical ping 25 ms to the internet and 3.0 ms to the router, with 33.7% of pings lost.");
});

test("the longest outages are listed by length, then age, without reordering the rest", () => {
  const f = frozen(found({ outages: [out(0, 5), out(100, 9), out(200, 5, "beyond"), out(300, 99, "home"), out(400, 7), out(500, 5), out(600, 5), out(700, 1)] }));
  assert.deepEqual(providerOutages(f)!.longest.map((o) => (o.start - T) / 1000), [100, 400, 0, 200, 500]);
});

// Saving, reloading and storage that fails

test("reloading between two files makes no difference", () => {
  const store = memory();
  const a = read(found({ outages: [out(10, 5, "home", { offline: true }), out(50, 5, "outside", { vpn: true })], hours: [hour(0), measured(T + H, LINE)] }));
  const b = read(found({ made: T + 5 * H, outages: [out(9000, 5)], hours: [measured(T + H, CALM), hour(4)] }));
  saveFound(store, a);
  assert.deepEqual(merge(loadFound(store), b), merge(a, b));
});

test("opening the page again and again changes nothing in storage", () => {
  const store = memory();
  saveFound(store, read(found({ outages: [out(10, 5)], hours: [hour(0), measured(T + H, LINE)] })));
  const [first] = store.box.values();
  for (let i = 1; i <= 3; i++) {
    saveFound(store, loadFound(store));
    assert.deepEqual([...store.box], [["speedtest.finder", first]], `reload ${i}`);
  }
});

test("a full storage tells the caller, and what was saved before is still there", () => {
  const store = memory();
  const old = read(found());
  saveFound(store, old);
  const full = new Error("QuotaExceededError");
  const failing = { ...store, setItem: () => { throw full; } };
  assert.throws(() => saveFound(failing, found({ made: T + 9 * H, hours: [hour(8)] })), (e) => e === full);
  assert.deepEqual(loadFound(store), old);
});

test("a storage that can't be read is like an empty one", () => {
  const blocked = { ...memory(), getItem: () => { throw new Error("SecurityError"); } };
  assert.equal(loadFound(blocked), null);
});

test("removed results don't come back with the next file", () => {
  const store = memory();
  saveFound(store, found({ outages: [out(10, 5)] }));
  saveFound(store, null);
  saveFound(store, null); // pressed twice
  assert.deepEqual([...store.box], []);
  const next = found({ made: T + 9 * H, hours: [hour(8)] });
  assert.deepEqual(merge(loadFound(store), next), next);
});

test("one damaged hour in storage doesn't take the others with it", () => {
  const packed = packFound(found({ hours: [hour(0), measured(T + H, LINE), measured(T + 2 * H, LINE), hour(3)] }));
  packed.hours[0] = packed.hours[0]!.slice(0, 5);
  packed.hours[2] = packed.hours[2]!.slice(0, -1);
  assert.deepEqual(unpackFound(packed)!.hours, [measured(T + H, LINE), hour(2, { providerPing: 8 }), hour(3)]);
});

test("a backup restored right after it was made adds nothing", () => {
  // The finder leaves providerPing out when the provider never answered.
  const f = read(found({ hours: [hour(0, { provider: 0, steps: [[1800, 0, 0], [0, 0, 0], [1800, 1, 0]] })] }));
  const here: Saved = { entries: [], plan: { download: 0, upload: 0 }, crowded: new Set(), watches: [], found: f };
  assert.deepEqual(combine(here, restore(toBackup(here), [])!).news, []);
});
