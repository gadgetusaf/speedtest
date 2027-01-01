// Tests that a background tab or a shared connection may have slowed: they blame nobody.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../../engine/index.ts";
import { answer, type Evidence } from "../../web/answer.ts";
import { combine, restore, type Saved, takeBack, toBackup } from "../../web/backup.ts";
import { loadCrowded, saveCrowded, SURE, surest, type Unsure } from "../../web/crowded.ts";
import { deviceVerdict } from "../../web/device.ts";
import { guide } from "../../web/guide.ts";
import { NO_PLAN } from "../../web/plan.ts";
import type { Entry } from "../../web/record.ts";
import { telling } from "../../web/report.ts";
import { doubtOf, kindOf, NEW_CHECK, wifiVerdict } from "../../web/wifi.ts";

const NOW = Date.UTC(2026, 11, 31, 12);
const DAY = 86_400_000;
const ping = { median: 12, min: 12, max: 14, jitter: 1, spikes: 0, count: 40 };
const result = (download: number, upload = 40): Result => ({ ping, download, upload, downloadPing: ping, uploadPing: ping });
const entry = (at: number, download: number): Entry => ({ at, result: result(download) });
const marks = (hidden: number[], shared: number[] = []): Unsure => ({ hidden: new Set(hidden), shared: new Set(shared) });
const plan = { download: 500, upload: 40 };
const evidence = (o: Partial<Evidence>): Evidence => ({ entries: [], crowded: new Set(), plan, watches: [], found: null, wifi: null, home: null, ...o });

test("the report judges by the other tests, or by these if there are no others", () => {
  const es = [1, 2, 3, 4].map((at) => entry(at, at * 100));
  const at = (found: Entry[]) => found.map((e) => e.at);
  assert.deepEqual(at(telling(es, new Set([1]), marks([2], [3]))), [4]);
  assert.deepEqual(at(telling(es, new Set([1]), marks([2, 3, 4]))), [2, 3, 4], "a busy server is the worse of the two");
  assert.deepEqual(at(telling(es, new Set([1, 2, 3, 4]), marks([1]))), [2, 3, 4]);
  assert.deepEqual(at(surest(es, marks([1, 2], [3, 4]))), [1, 2, 3, 4]);
  assert.deepEqual(surest([]), []);
});

test("a bad test over one connection is unclear and sends nobody to the provider; a good one stays good", () => {
  const cable = { at: NOW - 1000, cable: true, kind: "same" as const, headline: "" };
  const say = (download: number, shared: boolean) => answer(entry(NOW, download), evidence({ shared, wifi: cable }), NOW);
  assert.deepEqual([say(100, false).kind, say(100, false).next?.go], ["problem", "times"]);
  assert.deepEqual([say(100, true).kind, say(100, true).next], ["unclear", null]);
  assert.match(say(100, true).says, /one connection/);
  assert.equal(say(500, true).kind, "fine");
});

test("what is usual comes from tests that count", () => {
  const others = [300, 300, 300, 20, 20, 20, 20].map((download, i) => entry(NOW - (i + 1) * 1000, download));
  const weak = marks(others.slice(3).map((e) => e.at));
  const say = (unsure: Unsure) => answer(entry(NOW, 100), evidence({ entries: others, unsure, plan: NO_PLAN }), NOW).says;
  assert.match(answer(entry(NOW, 4), evidence({ entries: others, unsure: weak, plan: NO_PLAN }), NOW).says, /slower than usual/);
  assert.equal(say(weak), say(SURE), "a fine test is fine either way");
});

test("the guide doesn't name the provider from such tests alone", () => {
  const entries = [1, 2, 3].map((i) => entry(NOW - i * DAY, 100));
  const known = { ...evidence({ entries, wifi: { at: NOW - DAY, cable: true, kind: "same", headline: "x" } }), now: NOW };
  assert.equal(guide("slow", known).next.go, "times");
  assert.equal(guide("slow", { ...known, unsure: marks(entries.map((e) => e.at)) }).next.go, "run");
  assert.equal(guide("slow", { ...known, unsure: marks([entries[0]!.at]) }).next.go, "times", "the other two still count");
});

test("the Wi-Fi check gives no answer from a background tab, and one connection can only show a loss", () => {
  const check = { ...NEW_CHECK, cable: true, room: "Den" };
  const [fast, slow] = [[result(300), result(310)], [result(60), result(70)]];
  const say = (far: Result[], doubt: object) => wifiVerdict(fast, far, check, { download: 1000, upload: 40 }, false, doubt)!;
  assert.equal(kindOf(say(slow, { hidden: true })), "unclear");
  assert.equal(kindOf(say(fast, {})), "same");
  assert.equal(kindOf(say(fast, { shared: true })), "unclear");
  assert.equal(kindOf(say(slow, { shared: true })), "lost");
  assert.match(say(slow, {}).notes.join(" "), /provider/);
  assert.doesNotMatch(say(slow, { shared: true }).notes.join(" "), /provider|plan/);
  assert.deepEqual(doubtOf([1, 2], marks([2], [3])), { hidden: true, shared: false });
});

test("the device comparison does the same", () => {
  const device = (download: number) => ({ at: NOW, name: "Laptop", tests: [{ download, upload: 40 }, { download, upload: 40 }] });
  const here = [result(300), result(300)];
  assert.match(deviceVerdict(device(300), here)!.headline, /^Both are about as fast/);
  assert.match(deviceVerdict(device(300), here, false, { shared: true })!.headline, /no clear answer/);
  assert.match(deviceVerdict(device(50), here, false, { shared: true })!.headline, /suspect “Laptop”/);
  assert.match(deviceVerdict(device(50), here, false, { hidden: true })!.headline, /no clear answer/);
});

test("the marks are saved under names of their own, only for tests that are still here", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  saveCrowded(store, new Set([1]));
  saveCrowded(store, new Set([1, 2, 9]), "hidden");
  assert.deepEqual([...kept.keys()], ["speedtest.crowded", "speedtest.hidden"]);
  assert.deepEqual([...loadCrowded(store, [entry(1, 5), entry(2, 5)], "hidden")], [1, 2]);
  assert.equal(loadCrowded(store, [entry(1, 5)], "shared").size, 0);
});

test("a backup carries the marks, and undo takes them back; a file without any says nothing of them", () => {
  const empty: Saved = { entries: [], plan: NO_PLAN, crowded: new Set(), watches: [], found: null };
  const from: Saved = { ...empty, entries: [entry(2, 50), entry(1, 50)], unsure: marks([2, 77], [1]) };
  const have: Saved = { ...empty, entries: [entry(3, 50), entry(2, 50)], unsure: marks([3]) };
  const { next } = combine(have, restore(toBackup(from), have.entries)!);
  assert.deepEqual(next.unsure, marks([3], [1]), "2 was here already, and its mark is this browser's to give");
  assert.deepEqual(takeBack(next, have, next).unsure, have.unsure);
  assert.doesNotMatch(toBackup({ ...from, unsure: SURE }), /hidden|shared/);
});
