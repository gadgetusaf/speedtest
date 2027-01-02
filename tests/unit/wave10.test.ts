// Wave 10: "at least" speeds, the data guard, and what follows them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import type { Result } from "../../engine/types.ts";
import { suggestLimit } from "../../web/alerts.ts";
import { askText, type DataUse, loadData, movedGB, saveData, startOn, tooMuch, useText } from "../../web/data.ts";
import { type Device, deviceVerdict, fromHash, isFresh, toHash } from "../../web/device.ts";
import { diagnose } from "../../web/diagnose.ts";
import { cleanWatches, type Drop, DropLog, frozeCount, frozeText, packWatches, type Watch } from "../../web/drops.ts";
import { atLimit, least } from "../../web/limit.ts";
import { planText } from "../../web/plan.ts";
import { qr } from "../../web/qr.ts";
import { testGB } from "../../web/repeat.ts";
import { summarize } from "../../web/report.ts";
import { site } from "../../web/site.ts";
import { answer, checked, ENOUGH, enter, EVERY, gapText, NEW_WALK, repliesText, rooms, type Walk, walkVerdict } from "../../web/walk.ts";
import { NEW_CHECK, wifiVerdict } from "../../web/wifi.ts";

const ping = (median: number) => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20 });
const result = (download: number, upload: number): Result => ({ ping: ping(10), download, upload, downloadPing: ping(12), uploadPing: ping(12) });
const limits = (download: number, upload = 0) => (site.limits = { download, upload });
afterEach(() => limits(0));

describe("at least", () => {
  test("from 90% of the owner's number on, each direction by itself", () => {
    limits(1000, 100);
    assert.deepEqual([899.99, 900, 1200].map((v) => least(v, "download")), ["900", "at least 900", "at least 1,200"]);
    assert.deepEqual([atLimit(89.9, "upload"), atLimit(90, "upload")], [false, true]);
    limits(1000);
    assert.equal(atLimit(5000, "upload"), false, "unknown is no limit");
    limits(0);
    assert.equal(least(912, "download"), "912");
  });
  test("a plan above the limit is no reason to call the provider, a slow result still is", () => {
    const plan = { download: 2000, upload: 0 };
    const says = (r: Result) => diagnose(r, plan).advice.map((a) => a.title).join();
    assert.match(says(result(930, 40)), /47% of the download you pay for/);
    limits(940);
    assert.equal(says(result(930, 40)), "");
    assert.match(says(result(300, 40)), /15% of the download you pay for/);
    assert.equal(planText(result(930, 40), plan), "You got at least 47% of the download speed you pay for.");
    assert.equal(planText(result(930, 40), { download: 900, upload: 0 }), "You got 103% of the download speed you pay for.");
  });
  test("a server slower than the video needs doesn't sell anyone a faster plan", () => {
    limits(10, 2);
    assert.deepEqual(diagnose(result(9.8, 1.9), { download: 10, upload: 2 }).advice, []);
  });
  test("the Wi-Fi check: the loss is at least that much, and the server's limit isn't the provider's", () => {
    limits(1000, 1000);
    const [near, far] = [[result(950, 940), result(960, 930)], [result(300, 290), result(310, 280)]];
    const v = wifiVerdict(near, far, { ...NEW_CHECK, room: "Den" }, { download: 2000, upload: 2000 })!;
    assert.match(v.notes.join(), /305 Mbps, against at least 955 by the router/);
    assert.ok(v.notes.some((n) => n.includes("this can't show whether your provider gives you all of your plan")), v.notes.join("\n"));
    assert.ok(!v.notes.some((n) => /repeat the first step on a cable|fine/.test(n)), v.notes.join("\n"));
    assert.match(wifiVerdict(near, near, NEW_CHECK, { download: 0, upload: 0 })!.notes.join(), /Both spots reached about all/);
  });
  test("the report doesn't count results at the limit as under the plan, and alerts stay below the limit", () => {
    const es = [950, 940, 200].map((d, i) => ({ at: i, result: result(d, 40) }));
    assert.equal(summarize(es, { download: 2000, upload: 0 })[0]!.low, 3);
    assert.equal(suggestLimit([], { download: 2000, upload: 0 }), 1400);
    limits(1000);
    assert.equal(summarize(es, { download: 2000, upload: 0 })[0]!.low, 1);
    assert.equal(suggestLimit([], { download: 2000, upload: 0 }), 700);
  });
});

describe("data guard", () => {
  const store = (v?: unknown) => {
    let kept = v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v);
    return { getItem: () => kept, setItem: (_: string, x: string) => void (kept = x) };
  };
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
  const use = (o: Partial<DataUse> = {}): DataUse => ({ from: "2026-12-01", used: 0, before: 0, limit: 0, day: 1, ...o });

  test("a new month starts at zero and keeps the one before", () => {
    const s = store(use({ used: 3.4, before: 9, limit: 5 }));
    assert.deepEqual(loadData(s, at(2026, 12, 31, 23)), use({ used: 3.4, before: 9, limit: 5 }));
    assert.deepEqual(loadData(s, at(2027, 1, 1, 0)), use({ from: "2027-01-01", before: 3.4, limit: 5 }));
    assert.deepEqual(loadData(s, at(2027, 2, 1)), use({ from: "2027-02-01", limit: 5 }), "a month without tests");
  });
  test("a month can start on another day", () => {
    const s = store(use({ from: "2026-12-15", used: 2, day: 15 }));
    assert.equal(loadData(s, at(2027, 1, 14, 23)).used, 2);
    assert.deepEqual(loadData(s, at(2027, 1, 15, 0)), use({ from: "2027-01-15", before: 2, day: 15 }));
    assert.deepEqual(startOn(use({ used: 2 }), 20, at(2026, 12, 10)), use({ from: "2026-11-20", used: 2, day: 20 }));
    assert.equal(loadData(store(startOn(use({ used: 2 }), 5, at(2026, 12, 10))), at(2026, 12, 11)).used, 2);
  });
  test("a clock that was ahead for a while loses nothing", () => {
    assert.equal(loadData(store(use({ from: "2027-03-01", used: 2 })), at(2026, 12, 3)).used, 2);
  });
  test("damaged settings are as good as none", () => {
    const none = use();
    for (const v of ["", "{", "null", "[]", "7", { from: 5, used: "x", limit: -1, day: 31 }, { from: "2026-12-01", used: 1e300, limit: null, day: 1.5 }]) assert.deepEqual(loadData(store(v), at(2026, 12, 3)), none, JSON.stringify(v));
    const s = store();
    saveData(s, use({ used: 1, limit: 5 }));
    assert.deepEqual(loadData(s, at(2026, 12, 3)), use({ used: 1, limit: 5 }));
  });
  test("what a full storage refuses is remembered until it can be saved", () => {
    let full = true;
    const s = store(use({ used: 1 }));
    const tight = { getItem: s.getItem, setItem: (k: string, v: string) => { if (full) throw new DOMException("full", "QuotaExceededError"); s.setItem(k, v); } };
    assert.throws(() => saveData(tight, use({ used: 1, limit: 5 })));
    assert.equal(loadData(tight, at(2026, 12, 3)).limit, 5, "the limit just set still holds");
    assert.deepEqual(loadData(tight, at(2027, 1, 1)), use({ from: "2027-01-01", before: 1, limit: 5 }), "and moves on with the month");
    assert.equal(loadData(s, at(2026, 12, 3)).limit, 0, "another storage has its own");
    full = false;
    saveData(tight, use({ used: 2, limit: 5 }));
    s.setItem("", JSON.stringify(use({ used: 3 }))); // another tab
    assert.deepEqual(loadData(tight, at(2026, 12, 3)), use({ used: 3 }), "once saved, what is stored counts again");
  });
  test("a stopped test counts for the part that ran, a whole one for all of it", () => {
    const run = (mbps: number, s: number) => Array.from({ length: s * 10 }, (_, i) => ({ s: (i + 1) / 10, mbps }));
    assert.ok(Math.abs(movedGB(run(800, 3)) - 0.3) < 1e-9);
    assert.equal(movedGB([]), 0);
    const whole = movedGB(run(100, 10)) + movedGB(run(40, 10));
    assert.ok(Math.abs(whole / testGB(result(100, 40)) - 1) < 0.1);
  });
  test("tiny amounts read well", () => {
    assert.match(askText(use({ used: 1, limit: 1 }), 0.002, 1), /needs under 10 MB, and/);
    assert.match(useText(use(), 0.002), /^Under 10 MB per test/);
  });
  test("asks only when the next tests would pass the limit", () => {
    assert.equal(tooMuch(use({ used: 100 }), 50), false);
    assert.equal(tooMuch(use({ used: 4, limit: 5 }), 1), false);
    assert.equal(tooMuch(use({ used: 4, limit: 5 }), 1.01), true);
    assert.equal(askText(use({ used: 4.2, limit: 5 }), 1.3, 1), "This test needs up to 1.3 GB, and you've used 4.2 GB of the 5.0 GB you set for this month.");
    assert.equal(useText(use({ used: 3.4 }), 1.2), "Up to 1.2 GB per test at your last speed. 3.4 GB used for tests this month");
    assert.equal(useText(use(), null), "");
  });
});

const watch = (o: Partial<Watch> = {}): Watch => ({ start: 0, end: 600_000, pings: 100, usual: 12, paused: 0, drops: [], ...o });
describe("it just froze", () => {
  const drop = (start: number, end: number): Drop => ({ kind: "dropout", start, end });
  const spike = (start: number, end: number, worst = 640): Drop => ({ kind: "spike", start, end, worst });
  test("each kind of trouble before, during and after a press", () => {
    const at = 300_000;
    const says = (...drops: Drop[]) => frozeText(watch({ drops }), at);
    assert.equal(says(drop(277_000, 280_000)), "Your connection here dropped for 3 s, 20 s before.");
    assert.equal(says(drop(298_000, 304_000)), "Your connection here dropped for 6 s, just then.", "pressed in the middle of it");
    assert.equal(says(drop(302_000, 305_000)), "Your connection here dropped for 3 s, just then.", "a check was under way");
    assert.equal(says(spike(284_900, 285_000)), "Your ping jumped to 640 ms, 15 s before.");
    for (const d of [drop(100_000, 179_000), drop(304_000, 306_000)]) assert.match(says(d), /^No trouble seen here\./);
    assert.equal(frozeText(watch({ since: 299_000 }), at), "There is no answer right now.");
    assert.match(says(drop(200_000, 203_000), spike(299_000, 299_500)), /jumped/, "the nearest counts");
    assert.match(says(spike(298_000, 301_000), drop(298_000, 301_000)), /dropped/);
    for (const text of [says(), says(drop(1, 2))]) assert.doesNotMatch(text, /wasn't you|not you/);
  });
  test("two quick presses count once, and the count includes what the problem finder saw", () => {
    const log = new DropLog(0);
    for (const t of [1000, 1500, 9000, 11_000, 60_000]) log.froze(t);
    assert.deepEqual(log.watch.froze, [1000, 11_000, 60_000]);
    const w = watch({ froze: [10_000, 300_000, 590_000], drops: [drop(9000, 10_500)] });
    assert.equal(frozeCount(w), "1 of 3 freezes matched trouble here.");
    assert.equal(frozeCount(w, [{ start: 250_000, end: 260_000 }]), "2 of 3 freezes matched trouble here.");
    assert.equal(frozeCount(watch()), "");
  });
  test("they are saved, moved and backed up; old and damaged sessions still open", () => {
    const w = watch({ froze: [10_000, 300_000] });
    assert.deepEqual(cleanWatches(JSON.parse(JSON.stringify(packWatches([w])))), [w]);
    assert.deepEqual(cleanWatches([watch()]), [watch()]);
    for (const froze of [7, "x", [null, "5", -1, 1e99, NaN, 700_000]]) assert.deepEqual(cleanWatches([{ ...watch(), froze }]), [watch()]);
    assert.equal(cleanWatches([{ ...watch(), froze: Array.from({ length: 5000 }, (_, i) => i) }])[0]!.froze!.length, 100);
  });
});

describe("is it this device?", () => {
  const NOW = 1_800_000_000_000;
  const dev = (tests: [number, number][], name = "Laptop"): Device => ({ at: NOW, name, tests: tests.map(([download, upload]) => ({ download, upload })) });
  const says = (a: [number, number][], b: [number, number][], name?: string) => deviceVerdict(dev(a, name), dev(b).tests)!.headline;
  test("the link brings back what was put in, and fits a small QR code", () => {
    for (const name of ["Laptop", "", "a_b #1 & ü", "\u{1F4BB} Büro", "x".repeat(30)]) {
      const d = dev([[94.21, 18.1], [0, 1_000_000]], name);
      assert.deepEqual(fromHash(toHash(d)), d, name);
    }
    const link = "https://speedtest.example.com/" + toHash(dev([[1234.56, 1234.56], [1234.56, 1234.56]], "Living room laptop"));
    assert.ok(link.length < 130, `${link.length}`);
    assert.ok(qr(link));
  });
  test("damaged and hostile links only say so", () => {
    assert.equal(fromHash("#r=1_x"), undefined);
    const good = toHash(dev([[94, 18], [95, 18]]));
    for (const bad of ["#d=", good.slice(0, 20), good.replace("94", "-94"), good.replace("94", "1e9"), good.replace("94", "NaN"), good.replace("94", "9999999"), good + "_1", good + "%", good.replace("#d=1", "#d=2"), good + "x".repeat(600)]) assert.equal(fromHash(bad), null, bad);
    assert.equal(fromHash(good.replace("Laptop", "%3Cimg%20src%3E"))!.name, "<img src>", "shown as text");
  });
  test("a link is good for an hour, and clocks may differ a little", () => {
    const d = dev([[1, 1], [1, 1]]);
    assert.deepEqual([0, 59 * 60_000, 61 * 60_000, -4 * 60_000, -6 * 60_000].map((t) => isFresh(d, NOW + t)), [true, true, false, true, false]);
  });
  test("each verdict", () => {
    assert.equal(says([[90, 40], [95, 41]], [[300, 40], [310, 41]]), "“Laptop” gets 70% less download than this device in the same spot, so suspect “Laptop”.");
    assert.equal(says([[90, 40], [95, 41]], [[300, 40], [310, 41]], ""), "The other device gets 70% less download than this device in the same spot, so suspect the other device.");
    assert.match(says([[90, 40], [95, 41]], [[92, 40], [99, 41]]), /^Both are about as fast, so it isn't “Laptop”\.$/);
    assert.match(says([[300, 40], [310, 41]], [[90, 40], [95, 41]]), /^This device is slower than “Laptop”, so it can't tell\.$/);
    assert.match(says([[300, 10], [310, 11]], [[90, 40], [95, 41]]), /^Each device was faster in one direction/);
    assert.match(says([[90, 40], [310, 41]], [[300, 40], [305, 41]]), /^The tests varied too much/);
    assert.match(says([[1, 40], [1, 40]], [[900, 40], [900, 40]]), /99% less/, "something isn't nothing");
    assert.match(says([[0, 40], [0, 40]], [[900, 40], [900, 40]]), /100% less/);
    assert.match(says([[80, 40], [80, 40]], [[100, 40], [100, 40]]), /20% less/, "exactly 20%");
    assert.equal(deviceVerdict(dev([[1, 1]]), dev([[1, 1], [1, 1]]).tests), null);
    limits(100);
    assert.match(says([[93, 40], [95, 41]], [[92, 40], [99, 41]]), /this can't tell them apart/);
  });
});

describe("Wi-Fi walk", () => {
  /** Walks through rooms; each reply takes what `ms` says at that time. */
  function walked(path: [string, number][], ms: (room: string, t: number, visit: number) => number): Walk {
    let [w, t] = [NEW_WALK, 0];
    path.forEach(([room, seconds], visit) => {
      w = enter(w, room, t);
      const end = t + seconds * 1000;
      while (t < end) {
        const took = ms(room, t, visit);
        // Someone who moves on while waiting taps the next room before the answer.
        const next = path[visit + 1];
        if (t + took > end && next) w = enter(w, next[0], end);
        w = answer(w, t, t + took);
        t += Math.max(EVERY, took);
      }
    });
    return w;
  }
  const R = "By the router";
  test("one bad room, one gap between rooms and one internet hiccup", () => {
    const path: [string, number][] = [[R, 25], ["Kitchen", 25], ["Bedroom", 25], ["Office", 25], [R, 25], ["Bedroom", 25], ["Office", 25]];
    const w = walked(path, (room, t, visit) => {
      if (visit === 1 && t < 27_000) return 2000; // on the way
      if (room === "Bedroom") return t % 3000 < 500 ? 400 : 15;
      if (visit === 3 && t > 79_000 && t < 97_000 && t % 5000 < 500) return 1500;
      return 12;
    });
    const v = walkVerdict(w);
    assert.equal(v.headline, "The Wi-Fi is bad in “Bedroom”.");
    assert.equal(v.worst, "Bedroom");
    assert.ok(v.notes.some((n) => /“Office” had trouble on one visit but not on another/.test(n)), v.notes.join("\n"));
    assert.deepEqual(w.ways.map((x) => [x.from, x.to]), [[R, "Kitchen"]]);
    const table = rooms(w);
    assert.equal(table.at(-1)!.usual, 12);
    assert.equal(repliesText(table.find((r) => r.room === "Bedroom")!), "1 in 6 slow");
    assert.equal(gapText(table.find((r) => r.room === "Office")!), "2 s");
    assert.deepEqual([repliesText, gapText].map((f) => f(table.find((r) => r.room === "Kitchen")!)), ["Steady, 12 ms", "–"]);
  });
  test("one bad visit is no proof, and trouble at the router proves nothing about rooms", () => {
    const bad = (where: string) => walkVerdict(walked([[R, 25], ["Attic", 25]], (room) => (room === where ? 900 : 10)));
    assert.equal(bad("Attic").headline, "“Attic” may have bad Wi-Fi.");
    assert.ok(bad("Attic").notes[0]!.startsWith("To be sure, walk again and visit “Attic” twice in that walk, with another room in between."));
    const w = walked([[R, 25], ["Attic", 25]], (_, t) => (t % 2000 < 500 ? 900 : 10));
    assert.equal(walkVerdict(w).headline, "There was trouble even beside the router.");
    assert.equal(walkVerdict(walked([[R, 25], ["Attic", 25]], () => 10)).headline, "No bad spot found.");
  });
  test("a short stay doesn't count, and neither does time out of sight", () => {
    assert.equal(walkVerdict(walked([[R, 25], ["Attic", 15]], () => 10)).headline, "Not enough yet.");
    assert.equal(walkVerdict(NEW_WALK).headline, "Not enough yet.");
    // Two minutes in the attic, but only 10 seconds of checks.
    let w = walked([[R, 25], ["Attic", 14]], () => 10);
    w = answer(w, 200_000, 200_010);
    assert.equal(walkVerdict(w).headline, "Not enough yet.");
  });
  test("a second visit needs its own time, as the verdict judges each by itself", () => {
    const again = (stay: number) => walked([[R, 25], ["Attic", 25], [R, 25], ["Attic", stay]], (room) => (room === "Attic" ? 900 : 10));
    assert.ok(checked(again(10), "Attic") < ENOUGH);
    assert.equal(walkVerdict(again(10)).headline, "“Attic” may have bad Wi-Fi.");
    assert.ok(checked(again(25), "Attic") >= ENOUGH);
    assert.equal(walkVerdict(again(25)).headline, "The Wi-Fi is bad in “Attic”.");
  });
  test("a room without any Wi-Fi is bad, not a gap on the way", () => {
    // Nothing answers from just before the bedroom until the kitchen, 40 seconds later.
    const dead = (stay: number) => {
      let w = walked([[R, 25]], () => 10);
      w = enter(enter(w, "Bedroom", 25_000), "Kitchen", 25_000 + stay);
      w = answer(w, 24_500, 25_000 + stay + 1000);
      let t = 25_000 + stay + 3000;
      for (; t < 25_000 + stay + 25_000; t += EVERY) w = answer(w, t, t + 10);
      return w;
    };
    const v = walkVerdict(dead(40_000));
    assert.equal(v.headline, "“Bedroom” may have bad Wi-Fi.");
    assert.equal(gapText(rooms(dead(40_000))[0]!), "37 s");
    assert.equal(checked(dead(40_000), "Bedroom"), 37_000);
    // Passing through a hallway for 4 seconds is still the way.
    const w = dead(4000);
    assert.equal(checked(w, "Bedroom"), 0);
    assert.deepEqual(w.ways.map((x) => x.to), ["Bedroom", "Kitchen"].slice(-w.ways.length));
    // An answer after 34 seconds, still in the room.
    let slow = enter(walked([[R, 25]], () => 10), "Bedroom", 25_000);
    slow = answer(slow, 26_000, 60_000);
    assert.equal(checked(slow, "Bedroom"), 32_000);
    assert.deepEqual(slow.ways, [{ from: R, to: "Bedroom", ms: 2000 }]);
  });
  test("tapping the same room twice changes nothing", () => {
    const w = enter(NEW_WALK, R, 0);
    assert.equal(enter(w, R, 5000), w);
  });
});

describe("colors", () => {
  const css = readFileSync(new URL("../../web/app.css", import.meta.url), "utf8");
  const light = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
  const read = (part: string) => Object.fromEntries([...part.matchAll(/--([\w-]+): light-dark\((#\w{6}), (#\w{6})\)/g)].map((m) => [m[1]!, [m[2]!, m[3]!]]));
  const usual = read(css.slice(0, css.indexOf("@media")));
  const more = { ...usual, ...read(css.slice(css.indexOf("prefers-contrast"), css.indexOf("forced-colors"))) };
  test("for people who ask for more contrast, text has 7:1 and marks have 4.5:1", () => {
    for (const mode of [0, 1]) for (const back of ["page", "surface"]) {
      for (const ink of ["ink", "ink-2"]) assert.ok(ratio(more[ink]![mode]!, more[back]![mode]!) >= 7, `${ink} on ${back}, ${mode ? "dark" : "light"}`);
      for (const mark of ["download", "upload", "at-home", "at-provider", "poor", "good", "axis"]) {
        const r = ratio(more[mark]![mode]!, more[back]![mode]!);
        assert.ok(r >= (mark === "good" ? 3 : 4.5), `${mark} on ${back}, ${mode ? "dark" : "light"}: ${r.toFixed(2)}`);
      }
    }
  });
});
