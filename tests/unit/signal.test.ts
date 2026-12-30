// The Wi-Fi signal from an iPhone shortcut, and the walk that is kept for it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cleanSignal, detailText, fromHash, type Signal, signalVerdict, strength } from "../../web/signal.ts";
import { answer, checked, enter, EVERY, KEEP, type KeptWalk, measured, NEW_WALK, packWalk, rooms, unpackWalk, type Walk, walkVerdict } from "../../web/walk.ts";

const sig = (rssi: number | null, noise: number | null = null, channel: number | null = null, rx: number | null = null, tx: number | null = null): Signal => ({ rssi, noise, channel, rx, tx });

describe("a signal in the address", () => {
  for (const [name, text, want] of [
    ["the plain form", "-61,-92,36,866,780", sig(-61, -92, 36, 866, 780)],
    ["units and spaces", "%20-61 dBm, -92 dBm , 36, 866.7 Mbps,780 Mbit/s", sig(-61, -92, 36, 866.7, 780)],
    ["a typographic minus", "−61,−92,36,866,780", sig(-61, -92, 36, 866, 780)],
    ["encoded", "-61%2C-92%2C36%2C866%2C780", sig(-61, -92, 36, 866, 780)],
    ["empty fields", "-61,,,,", sig(-61)],
    ["missing fields", "-61", sig(-61)],
    ["zeros, which mean unknown", "-61,0,0,0,0", sig(-61)],
    ["no Wi-Fi at all", ",,,,", sig(null)],
    ["semicolons with decimal commas", "-61,5;-92;36;866,7;780,5 Mbps", sig(-61.5, -92, 36, 866.7, 780.5)],
    ["decimal commas between commas", "-61,-92,36,866,7,780,5", sig(-61, -92, 36, 866.7, 780.5)],
    ["one decimal comma", "-61,-92,36,866,7,780", sig(-61, -92, 36, 866.7, 780)],
    ["a decimal comma that could be either rate's", "-61,-92,36,866,7,78", sig(-61, -92, 36)],
  ] as const) test(name, () => assert.deepEqual(fromHash(`#signal=${text}`), want));

  test("anything else is damaged, or no signal at all", () => {
    for (const bad of ["61,-92,36,866,780", "-61,-92,36.5,866,780", "-61,-92,999,866,780", "-61,-92,36,-5,780", "-61,-92,36,1e3,780", "-500,,,,", "NaN,,,,", "<img src=x>,,,,", "%E0%A4%A", "-61,-92,36,866,780,1,2,3,4,5,6", "-61;-92;36;866;780;1", "-61 dBm dBm x,,,,", "-61,".repeat(80), "Infinity,1,1,1,1", "0x3d,,,,"])
      assert.equal(fromHash(`#signal=${bad}`), null, bad);
    for (const other of ["", "#", "#signal", "#d=1_x", "#r=1", "#Signal=-61"]) assert.equal(fromHash(other), undefined, other);
  });
  test("saved ones are checked again", () => {
    assert.deepEqual(cleanSignal(sig(-61, -92, 36, 866.7, 780)), sig(-61, -92, 36, 866.7, 780));
    assert.deepEqual(cleanSignal({ rssi: -61, noise: "x", channel: 1e9, rx: {}, tx: NaN }), sig(-61));
    for (const bad of [null, 5, "x", [], {}, { rssi: 61 }, { rssi: "-61" }]) assert.equal(cleanSignal(bad), null);
  });
});

test("strong, fair and weak begin where the plan says", () => {
  assert.deepEqual([-59, -60, -60.5, -70, -70.5, -90].map(strength), ["strong", "strong", "fair", "fair", "weak", "weak"]);
});
test("a signal by itself gives an answer, and unknown is never fine", () => {
  const says = (s: Signal) => { const v = signalVerdict(s); return [v.headline, ...v.notes].join(" "); };
  assert.match(says(sig(-50, -92, 36, 866, 780)), /is strong \(-50 dBm\).*distance from the router isn't the reason.*Channel 36\. Noise -92 dBm\..*866 Mbps to this device and 780 Mbps from it/);
  assert.match(says(sig(-80)), /is weak.*mesh unit/);
  assert.match(says(sig(-60, -75)), /only 15 dB below/);
  assert.doesNotMatch(says(sig(-60)), /[Nn]oise|Channel|null|NaN/);
  assert.match(says(sig(null, -92, 36)), /found no Wi-Fi signal/);
  assert.equal(detailText(sig(-60)), "");
});

const R = "By the router";
/** 25 seconds in each room; `slow` ones have slow replies. */
function walked(names: string[], slow: string[] = [], signals: Record<string, number> = {}, from = 0): Walk {
  let [w, t] = [NEW_WALK, from];
  for (const room of names) {
    w = enter(w, room, t);
    if (signals[room]) w = measured(w, sig(signals[room]));
    for (const end = t + 25_000; t < end; t += EVERY) w = answer(w, t, t + (slow.includes(room) ? 400 : 10));
  }
  return w;
}

describe("the signal in a walk", () => {
  test("goes to the room you are in, and the latest counts", () => {
    let w = walked([R, "Den", R, "Den"], [], { Den: -75 });
    w = measured(w, sig(-66));
    assert.deepEqual(w.visits.map((v) => v.signal?.rssi), [undefined, -75, undefined, -66]);
    assert.equal(rooms(w).find((r) => r.room === "Den")!.signal!.rssi, -66);
    assert.ok(!("signal" in rooms(w).find((r) => r.room === R)!));
    assert.deepEqual(measured(NEW_WALK, sig(-60)), NEW_WALK);
  });
  test("a bad room with a strong signal isn't told to move the router", () => {
    const notes = (signals: Record<string, number>) => walkVerdict(walked([R, "Den", R, "Den"], ["Den"], signals)).notes.join(" ");
    assert.match(notes({}), /Try moving the router closer.*near there\.$/);
    assert.doesNotMatch(notes({}), /signal/i);
    assert.match(notes({ Den: -50 }), /“Den” was strong, which points away from distance/);
    assert.doesNotMatch(notes({ Den: -50 }), /Try moving/);
    assert.match(notes({ Den: -80 }), /Try moving.*“Den” was weak/);
    const two = walkVerdict(walked([R, "Den", "Attic", R, "Den", "Attic"], ["Den", "Attic"], { Den: -50, Attic: -80 })).notes.join(" ");
    assert.match(two, /access point near “Attic”\./);
    assert.match(two, /“Den” was strong.*“Attic” was weak/);
  });
  test("a weak signal is said even where replies were quick", () => {
    const v = walkVerdict(walked([R, "Den"], [], { Den: -80 }));
    assert.equal(v.headline, "No bad spot found.");
    assert.match(v.notes.join(" "), /“Den” was weak/);
  });
});

describe("a kept walk", () => {
  const NOW = 1.79e12;
  const kept = (more: Partial<KeptWalk> = {}): KeptWalk => ({ owner: "a", on: true, at: NOW, began: NOW - 60_000, walk: walked([R, "Den"], ["Den"], { Den: -64 }, NOW - 60_000), ...more });

  test("comes back as it was, for an hour", () => {
    const k = { ...kept(), walk: { ...kept().walk, ways: [{ from: R, to: "Den", ms: 2000 }] } };
    assert.deepEqual(unpackWalk(packWalk(k), NOW), k);
    assert.deepEqual(unpackWalk(packWalk(k), NOW + KEEP), k);
    assert.equal(unpackWalk(packWalk(k), NOW + KEEP + 1), null);
    assert.equal(unpackWalk(packWalk(k), NOW - 2 * KEEP), null);
  });
  test("the time in between is no gap and counts for nothing", () => {
    const k = unpackWalk(packWalk(kept()), NOW + KEEP / 2)!;
    const w = answer(k.walk, NOW + KEEP / 2, NOW + KEEP / 2 + 10);
    assert.equal(checked(w, "Den"), checked(kept().walk, "Den") + EVERY);
    assert.deepEqual(w.ways, []);
    const moved = enter(w, "Attic", NOW + KEEP / 2 + 20_000);
    assert.deepEqual(answer(moved, NOW + KEEP / 2 + 24_000, NOW + KEEP / 2 + 24_010).ways, []);
    assert.equal(rooms(w).find((r) => r.room === "Den")!.longest, 400);
  });
  test("after the clock was set back, new checks still belong to the last room", () => {
    const back = NOW - 40_000;
    const k = unpackWalk(packWalk(kept()), back)!;
    const w = answer(k.walk, back + 10, back + 20);
    assert.equal(w.visits.at(-1)!.waits.length, kept().walk.visits.at(-1)!.waits.length + 1);
    assert.ok(k.began <= back);
  });
  test("damaged ones are left out whole", () => {
    const good = JSON.parse(packWalk(kept()));
    const broken = (change: (k: any) => void) => { const k = structuredClone(good); change(k); return JSON.stringify(k); };
    for (const bad of [null, "", "{", "null", "5", "[]", "{}",
      broken((k) => delete k.owner), broken((k) => (k.on = 1)), broken((k) => (k.at = "x")), broken((k) => (k.began = null)), broken((k) => (k.walk = null)),
      broken((k) => (k.walk.visits = [])), broken((k) => (k.walk.visits = {})), broken((k) => (k.walk.visits[0].room = "  ")), broken((k) => (k.walk.visits[0].room = { a: 1 })),
      broken((k) => (k.walk.visits[1].start = 0)), broken((k) => (k.walk.visits[0].waits[0] = [-5, 10])), broken((k) => (k.walk.visits[0].waits[0] = null)),
      broken((k) => (k.walk.visits[0].waits[0][1] = 1e12)), broken((k) => (k.walk.ways = [{ from: R, to: "Den", ms: "2" }])), broken((k) => (k.walk.ways = null)),
      broken((k) => (k.walk.visits[0].waits = Array(30_000).fill([0, 1])))]) assert.equal(unpackWalk(bad, NOW), null, String(bad).slice(0, 80));
    const odd = unpackWalk(broken((k) => { k.walk.visits[0].room = "x".repeat(500); k.walk.visits[1].signal = { rssi: 7 }; }), NOW)!;
    assert.equal(odd.walk.visits[0]!.room.length, 30);
    assert.ok(!("signal" in odd.walk.visits[1]!));
  });
});

test("the page takes only Apple's own address for the shortcut", async (t) => {
  t.after(() => delete (globalThis as { document?: unknown }).document);
  const read = async (content: string) => {
    Object.assign(globalThis, { document: { querySelector: (s: string) => (s.includes("signal-shortcut") ? { content } : null) } });
    return ((await import(`../../web/site.ts?${Math.random()}`)) as typeof import("../../web/site.ts")).site.shortcut;
  };
  assert.equal(await read("https://www.icloud.com/shortcuts/0a1b2c"), "https://www.icloud.com/shortcuts/0a1b2c");
  for (const bad of ["", "javascript:alert(1)", "https://www.icloud.com.evil.example/shortcuts/a", "https://www.icloud.com/shortcuts/"]) assert.equal(await read(bad), "");
});
