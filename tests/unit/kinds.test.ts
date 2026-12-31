import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMsg, helpVerdict, readMsgs, type Seen, toMsg } from "../../web/help.ts";
import { guide } from "../../web/guide.ts";
import { slowTimes } from "../../web/hours.ts";
import { compare, type Entry } from "../../web/record.ts";
import { trend } from "../../web/trends.ts";

// Tests that may read low are only compared with others like them.
const NOW = new Date(2026, 11, 30, 22).getTime();
const lat = (m: number) => ({ median: m, jitter: 1, min: m, max: m + 1, count: 50, spikes: 0 });
const e = (at: number, d: number): Entry => ({ at, result: { download: d, upload: d / 4, ping: lat(12), downloadPing: lat(13), uploadPing: lat(13) } as Entry["result"] });
const on = (hour: number, speed: number) => [1, 2, 3, 4].map((d) => e(new Date(2026, 11, 30 - d, hour).getTime(), speed));
const marks = (hidden: Entry[], shared: Entry[] = []) => ({ hidden: new Set(hidden.map((x) => x.at)), shared: new Set(shared.map((x) => x.at)) });
const none = new Set<number>();
const known = (entries: Entry[], unsure: ReturnType<typeof marks>) => ({ entries, crowded: none, unsure, plan: { download: 200, upload: 50 }, watches: [], found: null, wifi: null, now: NOW });

test("evenings in a background tab don't make evenings slow", () => {
  const [day, eve] = [on(14, 200), on(20, 90)];
  assert.match(slowTimes([...day, ...eve], none).text, /slower/);
  assert.equal(slowTimes([...day, ...eve], none, marks(eve)).enough, false);
  assert.doesNotMatch(guide("times", known([...day, ...eve], marks(eve))).says, /^Yes/);
});
test("if all ran in the background, times of day can still be compared", () => {
  const all = [...on(14, 200), ...on(20, 90)];
  assert.match(slowTimes(all, none, marks(all)).text, /slower/);
});
test("a month in the background isn't a slower month", () => {
  const month = (m: number, speed: number) => Array.from({ length: 12 }, (_, i) => e(new Date(2026, m, i + 1, 20).getTime(), speed));
  const [old, now] = [month(9, 200), month(10, 90)];
  assert.match(trend([...old, ...now], none).text, /slower/);
  const t = trend([...old, ...now], none, marks(now));
  assert.match(t.text, /^Not enough/);
  assert.equal(t.months.length, 2);
});
test("your usual speed leaves out tests in the background, if there are others", () => {
  const [good, low] = [on(14, 200), on(20, 90)];
  assert.match(compare(e(NOW, 200), [...low, ...good], none, marks(low))!, /same as your usual 200/);
});
test("on a site where all share one connection, no further test is asked for", () => {
  const all = on(14, 90);
  assert.notEqual(guide("slow", known(all, marks([], all))).next.go, "run");
  assert.equal(guide("slow", known(all, marks(all))).next.go, "run");
});
test("a helper hears why a test may read low, and blames no Wi-Fi", () => {
  const seen: Seen[] = ([[1, 40, "usual"], [2, 41, "usual"], [3, 200, "router"], [4, 205, "router"]] as const)
    .map(([at, d, place]) => ({ entry: e(at, d), place, vpnOff: false, paused: false, crowded: false }));
  assert.match(helpVerdict(seen).verdict!.headline, /Wi-Fi loses/);
  for (const why of ["hidden", "shared"] as const) {
    const heard = seen.map((s, i) => (i === 0 ? { ...s, [why]: true } : s)).map((s) => fromMsg(readMsgs("helped", JSON.stringify([toMsg(s)]))![0] as never));
    if (why === "hidden") assert.match(helpVerdict(heard).verdict!.headline, /no clear answer/);
    assert.equal(heard[0]![why], true);
    assert.ok(!(why in toMsg(heard[1]!)), "older pages don't know it");
  }
  const m = toMsg(seen[0]!);
  assert.equal(readMsgs("helped", JSON.stringify([{ ...m, hidden: false }])), null);
  assert.equal(readMsgs("helped", JSON.stringify([{ ...m, other: true }])), null);
});
