import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import { byName, compare, encode, type Entry, fromHash, load, MAX_ENTRIES, save, settle, tidyName, toCsv, toHash } from "../../web/record.ts";
import { site } from "../../web/site.ts";

// Order, time and failure: things that happen twice, late, out of order or halfway.

const NOW = Date.UTC(2026, 5, 15, 12);
const MINUTE = 60_000;
const DAY = 86_400_000;
const ping = (median: number): Latency => ({ median, min: median - 1, max: median + 5, jitter: 0.5, spikes: 0, count: 20 });
interface Extra { name?: string; down?: Latency | null; up?: Latency | null }
const entry = (at: number, download = 100, upload = 20, { name, down = null, up = null }: Extra = {}): Entry => ({
  at, result: { ping: ping(10), download, upload, downloadPing: down, uploadPing: up }, ...(name && { name }),
});
const times = (es: Entry[]) => es.map((e) => e.at);

/** Like localStorage: text by key. `full` makes it refuse to write, `blocked` to do anything. */
function storage() {
  const items = new Map<string, string>();
  const s = {
    items, full: false, blocked: false, writes: 0,
    getItem(key: string) {
      if (s.blocked) throw new Error("SecurityError");
      return items.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (s.full || s.blocked) throw new Error("QuotaExceededError");
      s.writes++;
      items.set(key, value);
    },
  };
  return s;
}
/** What a page shows after it saved these and was reloaded. */
function reload(entries: Entry[]): Entry[] {
  const s = storage();
  assert.equal(save(s, entries), true, "saved");
  return load(s);
}
/** Puts any text where the history is kept, by finding the place `save` uses. */
function holding(text: string) {
  const s = storage();
  save(s, []);
  s.items.set([...s.items.keys()][0]!, text);
  return s;
}
function freeze<T>(x: T): T {
  if (x && typeof x === "object") Object.values(Object.freeze(x)).forEach(freeze);
  return x;
}
function inZone(zone: string, run: () => void) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    run();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

// --- Storage that fails, and what is left afterwards

test("blocked storage reads as an empty history and says that it can't save", () => {
  const s = storage();
  s.blocked = true;
  assert.deepEqual(load(s), []);
  assert.equal(save(s, [entry(NOW)]), false);
});

test("a refused save leaves the tests saved before it", () => {
  const s = storage();
  const old = [entry(NOW, 90), entry(NOW - DAY, 80)];
  save(s, old);
  s.full = true;
  assert.equal(save(s, [entry(NOW + DAY), ...old]), false);
  assert.deepEqual(load(s), old);
});

test("saving works again once there is room", () => {
  const s = storage();
  s.full = true;
  assert.equal(save(s, [entry(NOW)]), false);
  s.full = false;
  assert.equal(save(s, [entry(NOW + 1), entry(NOW)]), true);
  assert.deepEqual(times(load(s)), [NOW + 1, NOW]);
});

test("a save is one write, so an interruption can't leave half a history", () => {
  const s = storage();
  save(s, [entry(NOW), entry(NOW - 1), entry(NOW - 2)]);
  assert.equal(s.writes, 1);
});

test("saving leaves the page's other saved things alone", () => {
  const s = storage();
  const others = ["speedtest.plan", "speedtest.crowded", "speedtest.watches", "speedtest.open"];
  for (const key of others) s.items.set(key, `kept ${key}`);
  save(s, [entry(NOW)]);
  for (const key of others) assert.equal(s.items.get(key), `kept ${key}`);
  assert.equal(s.items.size, others.length + 1);
});

test("a second save replaces the first, so deleted tests stay deleted", () => {
  const s = storage();
  save(s, [entry(NOW), entry(NOW - 1), entry(NOW - 2)]);
  save(s, [entry(NOW), entry(NOW - 2)]);
  assert.deepEqual(times(load(s)), [NOW, NOW - 2]);
  save(s, []);
  assert.deepEqual(load(s), []);
});

test("history cut off in the middle of a write reads as empty, and the next save repairs it", () => {
  const whole = JSON.stringify([encode(entry(NOW)), encode(entry(NOW - 1))]);
  for (const length of [0, 1, 20, whole.length - 1]) {
    const s = holding(whole.slice(0, length));
    assert.deepEqual(load(s), [], `first ${length} characters`);
    save(s, [entry(NOW + 1)]);
    assert.deepEqual(times(load(s)), [NOW + 1], `repaired after ${length} characters`);
  }
});

test("saved JSON that isn't a list reads as empty", () => {
  for (const text of ["null", "7", '"1_a"', "true", '{"length":1,"0":"x"}']) assert.deepEqual(load(holding(text)), [], text);
});

test("one damaged test costs only itself, wherever it is", () => {
  const good = [entry(NOW), entry(NOW - 1), entry(NOW - 2)];
  for (const i of [0, 1, 2, 3]) {
    const list: unknown[] = good.map((e) => encode(e));
    list.splice(i, 0, encode(entry(NOW - 9)).slice(0, -3), { at: NOW }, [encode(entry(NOW - 8))]);
    assert.deepEqual(load(holding(JSON.stringify(list))), good, `damage at ${i}`);
  }
});

test("tests written by a newer version of the page are skipped, not misread", () => {
  const newer = encode(entry(NOW + 1)).replace(/^1_/, "2_");
  assert.deepEqual(times(load(holding(JSON.stringify([newer, encode(entry(NOW))])))), [NOW]);
});

// --- Order and clocks

test("tests saved out of order come back newest first", () => {
  assert.deepEqual(times(reload([3, 9, 1, 7, 5].map((n) => entry(NOW + n * DAY)))), [9, 7, 5, 3, 1].map((n) => NOW + n * DAY));
});

test("order is by time even where the stored time grows a digit", () => {
  const longer = 36 ** 8; // in 2059: "zzzzzzzz" is followed by "100000000"
  assert.deepEqual(times(reload([entry(longer - 1), entry(longer), entry(NOW)])), [longer, longer - 1, NOW]);
});

test("a full history drops its oldest test for a new one", () => {
  const full = Array.from({ length: MAX_ENTRIES }, (_, i) => entry(NOW - i * MINUTE));
  const now = reload([entry(NOW + MINUTE), ...full]);
  assert.equal(now.length, MAX_ENTRIES);
  assert.equal(now[0]!.at, NOW + MINUTE);
  assert.equal(now.at(-1)!.at, NOW - (MAX_ENTRIES - 2) * MINUTE);
});

test("a full history keeps the test just run, though the clock was set back years", () => {
  const full = Array.from({ length: MAX_ENTRIES }, (_, i) => entry(NOW - i * MINUTE));
  const back = NOW - 3000 * DAY;
  const now = reload([entry(back, 55), ...full]);
  assert.equal(now.length, MAX_ENTRIES);
  assert.deepEqual(now.at(-1), entry(back, 55));
});

test("times survive a link to the millisecond, from a reset clock to one far ahead", () => {
  for (const at of [0, 1, NOW + 1, NOW + 999, 36 ** 8 - 1, 36 ** 8, Date.UTC(2100, 1, 28, 23, 59, 59, 999)])
    assert.equal(fromHash(toHash(entry(at)))?.at, at, `${at}`);
});

test("both tests in the hour that daylight saving repeats are kept, in order", () => {
  inZone("America/New_York", () => {
    // 1:30 am twice, on 1 November 2026.
    const [first, second] = [Date.UTC(2026, 10, 1, 5, 30), Date.UTC(2026, 10, 1, 6, 30)];
    assert.equal(new Date(first).getHours(), new Date(second).getHours(), "the zone is in effect");
    const saved = reload([entry(first, 50), entry(second, 60)]);
    assert.deepEqual(saved.map((e) => [e.at, e.result.download]), [[second, 60], [first, 50]]);
    assert.deepEqual(toCsv(saved).split("\r\n").slice(1, 3).map((r) => r.split(",")[0]), ["2026-11-01T06:30:00.000Z", "2026-11-01T05:30:00.000Z"]);
  });
});

test("CSV times are UTC wherever the visitor is", () => {
  const at = Date.UTC(2026, 2, 29, 1, 30, 5, 7); // London's clocks have just gone forward
  for (const zone of ["Europe/London", "Pacific/Kiritimati", "America/St_Johns", "UTC"])
    inZone(zone, () => assert.equal(toCsv([entry(at)]).split("\r\n")[1]!.split(",")[0], "2026-03-29T01:30:05.007Z", zone));
});

test("CSV has local times too, with the offset that tells the repeated hour apart", () => {
  const local = (at: number) => toCsv([entry(at)]).trimEnd().split("\r\n")[1]!.split(",").slice(-3, -1).join(" ");
  inZone("America/New_York", () => {
    assert.equal(local(Date.UTC(2026, 10, 1, 5, 30)), "2026-11-01 01:30:00 UTC-04:00");
    assert.equal(local(Date.UTC(2026, 10, 1, 6, 30)), "2026-11-01 01:30:00 UTC-05:00");
  });
  inZone("Asia/Kolkata", () => assert.equal(local(Date.UTC(2026, 0, 1, 20, 0, 9)), "2026-01-02 01:30:09 UTC+05:30"));
  inZone("America/St_Johns", () => assert.equal(local(Date.UTC(2026, 0, 1, 12)), "2026-01-01 08:30:00 UTC-03:30"));
  inZone("UTC", () => assert.equal(local(0), "1970-01-01 00:00:00 UTC+00:00"));
});

test("CSV has the usual ping range where a test measured it", () => {
  const e = entry(NOW);
  const range = (e: Entry) => toCsv([e]).split("\r\n")[1]!.split(",").slice(16, 18);
  assert.deepEqual(range(e), ["", ""]);
  assert.deepEqual(range({ ...e, result: { ...e.result, ping: { ...e.result.ping, low: 14, high: 18.126 } } }), ["14", "18.13"]);
});

// --- Doing it again

for (const name of ["%5F", "a%20b_c", "100%", "Wi-Fi + cable & “more”", "Küche 🏠"]) {
  test(`the name ${name} is the same after many reloads`, () => {
    let es = [entry(NOW, 94.21, 18.1, { name })];
    for (let i = 1; i <= 5; i++) {
      es = reload(es);
      assert.equal(es[0]?.name, name, `reload ${i}`);
    }
  });
}

test("rounding happens once: settling, saving and sharing again change nothing", () => {
  for (const mbps of [0.004, 0.005, 0.285, 1.005, 8.575, 99.995, 1234.5678]) {
    const once = settle(entry(NOW, mbps, mbps / 3, { down: ping(mbps + 1) }));
    assert.deepEqual(settle(once), once, `settled twice: ${mbps}`);
    assert.deepEqual(reload([once]), [once], `reloaded: ${mbps}`);
    assert.deepEqual(fromHash(toHash(once)), once, `shared: ${mbps}`);
    assert.ok(Math.abs(once.result.download - mbps) <= 0.0051, `still close: ${mbps}`);
  }
});

test("tidying a name again changes nothing, even if it was cut at a space", () => {
  const cut = tidyName(`${"x".repeat(29)} yz`);
  assert.equal(cut, "x".repeat(29));
  for (const s of [cut, "  a \t\u00a0 b ", `${"é ".repeat(20)}`, "\ud83c"]) assert.equal(tidyName(tidyName(s)), tidyName(s), JSON.stringify(s));
});

test("a new test drops what only the live run knows, as a reload would", () => {
  const live = entry(NOW);
  const settled = settle({ ...live, result: { ...live.result, shared: true, crowded: true } as Entry["result"] });
  assert.deepEqual(settled, live);
});

test("a result too odd to be saved is still shown as it was measured", () => {
  const odd = entry(NOW, 2_000_000.123, 5);
  assert.deepEqual(settle(odd), entry(NOW, 2_000_000.123, 5));
});

const messy = () => freeze([entry(NOW - 5, 10, 5, { name: "B" }), entry(NOW, 90, 9, { name: "A" }), entry(NOW - 9, 50, 7, { name: "B" })]);
const readers: [string, (es: Entry[]) => unknown][] = [
  ["save", (es) => save(storage(), es)], ["compare", (es) => compare(es[1]!, es)], ["byName", byName], ["toCsv", (es) => toCsv(es)],
];
test("nothing changes or reorders the list the page is showing", () => {
  // The list is frozen, so a change would throw; `save` would report that as false.
  for (const [what, read] of readers) assert.ok(read(messy()), what);
});

// --- Links that are cut off, or come and go

test("a link cut off anywhere is a broken link, not a wrong result or no link", () => {
  const link = toHash(entry(NOW, 94.21, 18.1, { down: ping(40) }));
  for (let n = "#r=".length; n < link.length; n++) assert.equal(fromHash(link.slice(0, n)), null, link.slice(0, n));
});

test("an address whose result was cleared is no link, rather than a broken one", () => {
  for (const hash of ["", "#", "#r", "#R=1", "r=1", "#x#r="]) assert.equal(fromHash(hash), undefined, JSON.stringify(hash));
});

// --- Comparing with earlier tests

test("tests from a clock that ran ahead aren't what came before", () => {
  const history = [entry(NOW + 400 * DAY, 900), entry(NOW + 399 * DAY, 900), entry(NOW, 100), entry(NOW - 1, 50), entry(NOW - 2, 50)];
  assert.equal(compare(history[2]!, history), "Download is 100% above your usual 50.0 Mbps, and upload is about the same as your usual 20.0 Mbps.");
});

test("a test isn't compared with itself, or another of the same moment", () => {
  const now = entry(NOW, 100);
  assert.equal(compare(now, [now, entry(NOW, 10), entry(NOW - 1, 100)]), null);
});

test("two earlier tests are enough, and usual is halfway between them", () => {
  assert.equal(compare(entry(NOW, 90, 30), [entry(NOW - 1, 40, 10), entry(NOW - 2, 80, 30)]),
    "Download is 50% above your usual 60.0 Mbps, and upload is 50% above your usual 20.0 Mbps.");
});

test("usual is the last ten tests, so an old plan's speeds stop counting", () => {
  const recent = [200, 200, 200, 200, 200, 100, 100, 100, 100, 100].map((d, i) => entry(NOW - 1 - i, d));
  const old = Array.from({ length: 20 }, (_, i) => entry(NOW - 100 - i, 10));
  // Five of each: one test fewer or more would make it 200 or 100.
  assert.equal(compare(entry(NOW, 150), [...recent, ...old]),
    "Download is about the same as your usual 150 Mbps, and upload is about the same as your usual 20.0 Mbps.");
});

test("a room's earlier tests count even with many elsewhere since", () => {
  const since = Array.from({ length: 15 }, (_, i) => entry(NOW - 1 - i, 500, 20, { name: "Desk" }));
  const attic = [100, 100].map((d, i) => entry(NOW - 100 - i, d, 20, { name: "Attic" }));
  assert.equal(compare(entry(NOW, 50, 20, { name: "Attic" }), [...since, ...attic]),
    "Download is 50% below your usual 100 Mbps for “Attic”, and upload is about the same as your usual 20.0 Mbps for “Attic”.");
});

test("later tests of a room don't count as its earlier ones", () => {
  const attic = (at: number) => entry(at, 10, 20, { name: "Attic" });
  const history = [attic(NOW + 2), attic(NOW + 1), attic(NOW), attic(NOW - 1), entry(NOW - 2, 10), entry(NOW - 3, 10)];
  assert.equal(compare(history[2]!, history), "Download is about the same as your usual 10.0 Mbps, and upload is about the same as your usual 20.0 Mbps.");
});

test("a test without a name is compared with all earlier ones, named or not", () => {
  const history = [entry(NOW - 1, 100, 20, { name: "Desk" }), entry(NOW - 2, 300, 20, { name: "Attic" }), entry(NOW - 3, 200)];
  assert.equal(compare(entry(NOW, 100), history), "Download is 50% below your usual 200 Mbps, and upload is about the same as your usual 20.0 Mbps.");
});

test("a transfer that stalled to nothing is 100% below usual", () => {
  assert.equal(compare(entry(NOW, 100, 0), [entry(NOW - 1), entry(NOW - 2)]),
    "Download is about the same as your usual 100 Mbps, and upload is 100% below your usual 20.0 Mbps.");
});

test("a direction that always stalled before has no usual to compare with", () => {
  const history = (down: number, up: number) => [entry(NOW - 1, down, up), entry(NOW - 2, down, up)];
  assert.equal(compare(entry(NOW), history(100, 0)), "Download is about the same as your usual 100 Mbps.");
  assert.equal(compare(entry(NOW), history(0, 20)), "Upload is about the same as your usual 20.0 Mbps.");
});

test("if both directions stalled before, there is no comparison", () => {
  assert.equal(compare(entry(NOW), [entry(NOW - 1, 0, 0), entry(NOW - 2, 0, 0)]), null);
});

// --- Names over time

test("names give the same table whatever order the tests came in", () => {
  const es = [["Desk", 500], ["Attic", 80], ["Desk", 300], ["Hall", 200], ["Attic", 120], ["Desk", 400]].map(([name, d], i) =>
    entry(NOW - i, d as number, (d as number) / 10, { name: name as string }));
  const expected = [
    { name: "Desk", count: 3, busy: null, download: 400, upload: 40 },
    { name: "Hall", count: 1, busy: null, download: 200, upload: 20 },
    { name: "Attic", count: 2, busy: null, download: 100, upload: 10 },
  ];
  for (let i = 0; i < es.length; i++) assert.deepEqual(byName([...es.slice(i), ...es.slice(0, i)]), expected, `starting at ${i}`);
});

test("busy ping of a room uses only the tests that measured it, in either direction", () => {
  const groups = byName([
    entry(NOW, 100, 20, { name: "Desk", down: ping(30), up: ping(50) }), entry(NOW - 1, 100, 20, { name: "Desk" }),
    entry(NOW - 2, 100, 20, { name: "Desk", up: ping(70) }), entry(NOW - 3, 50, 20, { name: "Attic" }),
  ]);
  assert.deepEqual(groups.map((g) => [g.name, g.count, g.busy]), [["Desk", 3, 60], ["Attic", 1, null]]);
});

test("once a room's name is removed, the other has nothing to be compared with", () => {
  assert.deepEqual(byName([entry(NOW, 100, 20, { name: "Desk" }), entry(NOW - 1), entry(NOW - 2)]), []);
});

// --- Files made from the history

test("an emptied history exports only the column names", () => {
  assert.equal(toCsv([]), "time_utc,download_mbps,upload_mbps,ping_ms,jitter_ms,ping_max_ms,ping_spikes,ping_count,"
    + "ping_while_downloading_ms,ping_while_uploading_ms,busy_ping_grade,streaming,video_calls,online_games,name,other_tests_running,ping_usual_low_ms,ping_usual_high_ms,time_local,utc_offset,mobile_data\r\n");
});

test("only the test that shared the server is marked in the CSV, and deleted ones add nothing", () => {
  const rows = toCsv([entry(NOW), entry(NOW - 1), entry(NOW - 2)], new Set([NOW - 1, NOW - 50])).trimEnd().split("\r\n").slice(1);
  assert.deepEqual(rows.map((r) => r.split(",")[15]), ["", "yes", ""]);
});

test("where busy ping can't be measured fairly, tests saved before that was known don't show it", () => {
  const es = [entry(NOW, 100, 20, { name: "Desk", down: ping(300), up: ping(400) }), entry(NOW - 1, 50, 20, { name: "Attic", down: ping(300) })];
  const before = site.busyPing;
  site.busyPing = false;
  try {
    assert.deepEqual(toCsv(es).split("\r\n").slice(1, 3).map((r) => r.split(",").slice(8, 14)), [["", "", "", "Good", "Good", "Good"], ["", "", "", "Good", "Good", "Good"]]);
    assert.deepEqual(byName(es).map((g) => g.busy), [null, null]);
  } finally {
    site.busyPing = before;
  }
  assert.deepEqual(byName(es).map((g) => g.busy), [400, 300], "and it is back when the setting is");
});
