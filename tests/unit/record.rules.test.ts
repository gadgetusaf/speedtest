import assert from "node:assert/strict";
import { test } from "node:test";
import type { Latency } from "../../engine/index.ts";
import {
  byName, compare, decode, encode, type Entry, fromHash, load, MAX_ENTRIES, save, settle, tidyName, toCsv, toHash,
} from "../../web/record.ts";
import { site } from "../../web/site.ts";

const steady = (median: number): Latency => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20 });
interface Options { name?: string; down?: Latency | null; up?: Latency | null }
const entry = (at: number, download = 100, upload = 20, { name, down = null, up = null }: Options = {}): Entry => ({
  at, result: { ping: steady(20), download, upload, downloadPing: down, uploadPing: up }, ...(name && { name }),
});
const AT = Date.UTC(2026, 0, 2, 3, 4, 5, 6);

/** A link's text, with some parts replaced. 1: time, 2: download, 3: upload, 4 to 6: pings. */
const packed = (changes: Record<number, string> = {}) =>
  ["1", "mjq2k1c0", "94.2", "18.1", "22,21,30,1,0,20", "n", "n"].map((part, i) => changes[i] ?? part).join("_");

const withoutBusyPing = (run: () => void) => {
  const before = site.busyPing;
  site.busyPing = false;
  try {
    run();
  } finally {
    site.busyPing = before;
  }
};

// Links

test("a test is packed exactly as the format describes", () => {
  const e: Entry = {
    at: parseInt("mjq2k1c0", 36),
    result: {
      download: 94.2, upload: 18.1, ping: { median: 22, min: 21, max: 30, jitter: 1, spikes: 0, count: 20 },
      downloadPing: { median: 41, min: 30, max: 80, jitter: 2, spikes: 0, count: 60 }, uploadPing: null,
    },
  };
  const text = "1_mjq2k1c0_94.2_18.1_22,21,30,1,0,20_41,30,80,2,0,60_n";
  assert.equal(encode(e), text);
  assert.deepEqual(decode(text), e);
});

test("ping measured only while uploading stays with the upload", () => {
  const e = decode(packed({ 6: "41,30,80,2,3,60" }))!;
  assert.equal(e.result.downloadPing, null);
  assert.deepEqual(e.result.uploadPing, { median: 41, min: 30, max: 80, jitter: 2, spikes: 3, count: 60 });
});

test("speeds and every ping figure are rounded to two decimals", () => {
  const e = entry(AT, 94.206, 18.104);
  e.result.ping = { median: 22.126, min: 21.004, max: 30.999, jitter: 0.336, spikes: 2, count: 20 };
  const { result } = settle(e);
  assert.deepEqual([result.download, result.upload], [94.21, 18.1]);
  assert.deepEqual(result.ping, { median: 22.13, min: 21, max: 31, jitter: 0.34, spikes: 2, count: 20 });
});

test("a link leaves the name out unless asked, and an empty name adds nothing", () => {
  const plain = encode(entry(AT));
  assert.equal(encode(entry(AT, 100, 20, { name: "Desk" })), plain);
  assert.equal(encode(entry(AT, 100, 20, { name: "Desk" }), true), `${plain}_Desk`);
  assert.equal(encode({ ...entry(AT), name: "" }, true), plain);
});

const accepted: [string, Record<number, string>, (e: Entry) => unknown, unknown][] = [
  ["a download of exactly 1,000,000 Mbps", { 2: "1000000" }, (e) => e.result.download, 1_000_000],
  ["an upload of 0", { 3: "0" }, (e) => e.result.upload, 0],
  ["a ping of exactly 100,000 ms", { 4: "100000,100000,100000,0,0,1" }, (e) => e.result.ping.median, 100_000],
  ["a single ping that was a spike", { 4: "22,22,22,0,1,1" }, (e) => [e.result.ping.spikes, e.result.ping.count], [1, 1]],
  ["the longest time, nine characters", { 1: "zzzzzzzzz" }, (e) => e.at, 36 ** 9 - 1],
];
for (const [what, changes, read, expected] of accepted) {
  test(`a link is accepted with ${what}`, () => {
    const e = decode(packed(changes));
    assert.ok(e, packed(changes));
    assert.deepEqual(read(e!), expected);
  });
}

const refused: [string, Record<number, string>][] = [
  ["a download just over the limit", { 2: "1000000.01" }],
  ["an upload just over the limit", { 3: "1000000.01" }],
  ["a ping just over the limit", { 4: "22,21,100000.01,1,0,20" }],
  ["more decimals than are ever written", { 2: "94.201" }],
  ["a lowest ping above the typical one", { 4: "22,22.01,30,1,0,20" }],
  ["a seventh ping figure", { 4: "22,21,30,1,0,20,5" }],
  ["a damaged upload ping", { 6: "41,30,80,2,0" }],
];
for (const [what, changes] of refused) {
  test(`a link is refused with ${what}`, () => assert.equal(decode(packed(changes)), null, packed(changes)));
}

test("an address without a result differs from one with an empty result", () => {
  assert.equal(fromHash(""), undefined);
  assert.equal(fromHash(toHash(entry(AT)).slice(1)), undefined, "no #");
  assert.equal(fromHash("#r="), null);
});

test("a test that can't be packed is shown as it was measured", () => {
  const e = entry(AT, 1_000_001.234);
  assert.equal(settle(e), e);
});

// Names

test("a name of 30 characters is kept whole, and the 31st is cut", () => {
  const name = "abcdefghijklmnopqrstuvwxyz1234";
  assert.equal(tidyName(name), name);
  assert.equal(tidyName(`${name}5`), name);
});

test("a name cut just after a space doesn't end in one", () => {
  assert.equal(tidyName(`${"x".repeat(29)} yz`), "x".repeat(29));
});

test("a name of only spaces is no name", () => {
  assert.equal(tidyName(" \t\n\u00a0 "), "");
  assert.equal("name" in settle({ ...entry(AT), name: " \t " }), false);
});

test("an emoji made of several parts isn't split at the limit", () => {
  const name = tidyName(`${"x".repeat(29)}🇫🇷`);
  assert.ok([`${"x".repeat(29)}🇫🇷`, "x".repeat(29)].includes(name), `half a flag is left: ${JSON.stringify(name)}`);
});

// History

test("history is written to and read from its own key", () => {
  const items = new Map<string, string>();
  const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  assert.equal(save(store, [entry(AT)]), true);
  assert.deepEqual([...items.keys()], ["speedtest.history"]); // older visits saved it here
  assert.deepEqual(load(store), [entry(AT)]);
});

test("a full history drops the oldest tests, not the newest", () => {
  let text = "";
  const entries = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => entry(AT - i));
  save({ getItem: () => null, setItem: (_, v) => void (text = v) }, entries);
  const saved = load({ getItem: () => text, setItem: () => {} });
  assert.deepEqual([saved.length, saved[0]!.at, saved.at(-1)!.at], [5000, AT, AT - 4999]);
});

test("history saved out of order loads newest first", () => {
  const text = JSON.stringify([entry(AT + 1), entry(AT + 3), entry(AT + 2)].map((e) => encode(e)));
  assert.deepEqual(load({ getItem: () => text, setItem: () => {} }).map((e) => e.at - AT), [3, 2, 1]);
});

test("history is empty if the browser won't let it be read", () => {
  assert.deepEqual(load({ getItem: () => { throw new Error("denied"); }, setItem: () => {} }), []);
});

// Comparison with earlier tests

const usual100 = [entry(2), entry(1)]; // 100 down, 20 up
for (const [download, how] of [
  [109.4, "about the same as"], [109.6, "10% above"], [90.6, "about the same as"], [90.4, "10% below"],
] as const) {
  test(`a download of ${download} is ${how} a usual 100`, () => {
    assert.equal(compare(entry(3, download), usual100), `Download is ${how} your usual 100 Mbps, and upload is about the same as your usual 20.0 Mbps.`);
  });
}

test("tests at the same time or later aren't earlier tests", () => {
  assert.equal(compare(entry(5), [entry(9), entry(5), entry(4)]), null);
});

test("exactly the ten latest earlier tests make the usual speed", () => {
  // Nine or eleven of them would make it 200 instead of 150.
  const speeds = [200, 200, 200, 200, 200, 100, 100, 100, 100, 100, 900, 900];
  const history = speeds.map((s, i) => entry(50 - i, s));
  assert.match(compare(entry(99, 150), history)!, /^Download is about the same as your usual 150 Mbps,/);
});

test("a named test finds its ten latest namesakes behind many others", () => {
  const others = Array.from({ length: 12 }, (_, i) => entry(90 - i, 900, 900, { name: "Desk" }));
  const history = [...others, entry(3, 50, 10, { name: "Attic" }), entry(2, 50, 10, { name: "Attic" })];
  assert.equal(
    compare(entry(99, 100, 5, { name: "Attic" }), history),
    "Download is 100% above your usual 50.0 Mbps for “Attic”, and upload is 50% below your usual 10.0 Mbps for “Attic”.",
  );
});

test("one earlier namesake isn't enough, so all tests are used", () => {
  const history = [entry(3, 400, 20, { name: "Attic" }), entry(2, 200), entry(1, 200)];
  assert.equal(
    compare(entry(9, 200, 20, { name: "Attic" }), history),
    "Download is about the same as your usual 200 Mbps, and upload is about the same as your usual 20.0 Mbps.",
  );
});

test("a direction that is usually zero is left out of the comparison", () => {
  assert.equal(compare(entry(9, 50, 40), [entry(2, 0), entry(1, 0)]), "Upload is 100% above your usual 20.0 Mbps.");
  assert.equal(compare(entry(9, 50, 40), [entry(2, 100, 0), entry(1, 100, 0)]), "Download is 50% below your usual 100 Mbps.");
});

// Results by name

test("each name's typical busy ping is from its worse direction, without tests that lack one", () => {
  const history = [
    entry(5, 100, 20, { name: "Attic", down: steady(30), up: steady(90) }),
    entry(4, 100, 20, { name: "Attic", down: steady(70), up: steady(40) }),
    entry(3, 100, 20, { name: "Attic" }),
    entry(2, 100, 20, { name: "Desk" }),
  ];
  assert.deepEqual(byName(history).map((g) => [g.name, g.count, g.busy]), [["Attic", 3, 80], ["Desk", 1, null]]);
});

test("names are listed by download, whatever the upload", () => {
  const history = [entry(3, 50, 900, { name: "Attic" }), entry(2, 300, 5, { name: "Desk" }), entry(1, 100, 30, { name: "Shed" })];
  assert.deepEqual(byName(history).map((g) => [g.name, g.download, g.upload]), [["Desk", 300, 5], ["Shed", 100, 30], ["Attic", 50, 900]]);
});

test("busy ping isn't given by name on a site that can't measure it fairly", () => {
  const history = ["Attic", "Desk"].map((name, i) => entry(i, 100, 20, { name, down: steady(500) }));
  withoutBusyPing(() => assert.deepEqual(byName(history).map((g) => g.busy), [null, null]));
});

// Spreadsheet export

const HEADER = "time_utc,download_mbps,upload_mbps,ping_ms,jitter_ms,ping_max_ms,ping_spikes,ping_count," +
  "ping_while_downloading_ms,ping_while_uploading_ms,busy_ping_grade,streaming,video_calls,online_games,name,other_tests_running,ping_usual_low_ms,ping_usual_high_ms,time_local,utc_offset,mobile_data";
/** A row without its last columns, as the local time there depends on where this runs. */
const fixed = (row = "") => row.split(",").slice(0, -3).join();

test("an export of no tests is just the column names", () => assert.equal(toCsv([]), `${HEADER}\r\n`));

test("an export keeps busy pings in their own columns", () => {
  // 40 ms added is a B, and 60 ms when busy is over what suits games.
  const rows = toCsv([entry(AT, 100, 20, { down: steady(35.126), up: steady(60) })]).split("\r\n");
  assert.equal(fixed(rows[1]), "2026-01-02T03:04:05.006Z,100,20,20,0,20,0,20,35.13,60,B,Good,Good,Fair,,,,");
});

test("an export leaves out busy pings that the site can't measure fairly", () => {
  const e = entry(AT, 100, 20, { down: steady(500), up: steady(600) });
  withoutBusyPing(() => assert.equal(fixed(toCsv([e]).split("\r\n")[1]), "2026-01-02T03:04:05.006Z,100,20,20,0,20,0,20,,,,Good,Good,Good,,,,"));
});

for (const [name, cell] of [["+1", `"'+1"`], ["-1", `"'-1"`], ["@A1", `"'@A1"`], ["Up-stairs = @home", `"Up-stairs = @home"`]] as const) {
  test(`the name ${name} is exported as ${cell}`, () => {
    assert.ok(fixed(toCsv([entry(AT, 100, 20, { name })])).endsWith(`,Good,${cell},,,`), toCsv([entry(AT, 100, 20, { name })]));
  });
}
