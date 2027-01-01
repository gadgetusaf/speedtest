// What the drop monitor and the chart of past tests promise, at both sides of each limit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 11, 28, 9, 0, 0);
const MONITOR = "section[aria-labelledby=monitor]";
const TESTS = "section[aria-labelledby=history]";
const FAILED = "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";

const watch = (more: Partial<Watch> = {}): Watch => ({ start: T, end: T + 600_000, pings: 300, usual: 12, paused: 0, drops: [], ...more });
const dropout = (from: number, ms: number, more: Partial<Drop> = {}): Drop => ({ kind: "dropout", start: T + from, end: T + from + ms, ...more });
const spike = (from: number, ms: number, worst: number): Drop => ({ kind: "spike", start: T + from, end: T + from + ms, worst });
const saved = (...ws: Watch[]) => ({ "speedtest.watches": watches(ws) });

/** A test with a page of its own, which is closed whatever happens. */
function on(name: string, options: PageOptions, run: (p: Page) => Promise<void>) {
  test(name, async () => {
    const p = await b.page(options);
    let done = false;
    try {
      await run(p);
      done = true;
    } finally {
      await p.close().catch((e) => { if (done) throw e; });
    }
  });
}
/** Dates and times read the same on every computer. */
async function utc(p: Page) {
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.reload();
}
/** The same page for another visitor, with only this saved. */
async function revisit(p: Page, storage: Record<string, string>) {
  await p.eval((all) => { for (const [k, v] of Object.entries(all)) localStorage.setItem(k, v); }, storage);
  await p.reload();
}
const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ").replace(/\s+/g, " ").trim();
const texts = async (p: Page, selector: string): Promise<string[]> =>
  (await p.eval((s) => [...document.querySelectorAll(s)].map((e) => (e as HTMLElement).innerText ?? e.textContent), selector)).map(plain);
const rows = async (p: Page) => (await p.eval((s) => [...document.querySelectorAll(`${s} tbody tr`)].map((r) => [...(r as HTMLTableRowElement).cells].map((c) => c.innerText)), MONITOR)).map((r) => r.map(plain));
const buttons = (p: Page) => texts(p, `${MONITOR} button`);
const status = (p: Page) => p.text(`${MONITOR} [role=status]`);
/** What the row says when it is closed, which is when its news shows. */
const row = async (p: Page) => plain((await p.eval((s) => {
  const d = document.querySelector<HTMLDetailsElement>(`${s} details`)!;
  const was = d.open;
  d.open = false;
  const text = d.querySelector("summary")!.innerText;
  d.open = was;
  return text;
}, MONITOR)).replace("Drop monitor", ""));
const summary = async (p: Page) => (await texts(p, `${MONITOR} p`)).find((t) => t.startsWith("Watched for"));
const startTest = (p: Page) => p.click("Start test", "section[aria-label=Test]");

on("nothing is shown or saved until the first reply", {}, async (p) => {
  assert.equal(await row(p), "Catches short dropouts that a speed test misses");
  assert.deepEqual(await buttons(p), ["Start watching"]);
  assert.equal(await status(p), "");
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ pings: 0, usual: 0 }) });
  assert.equal(await row(p), "Watching Just started");
  assert.equal(await status(p), "Watching.");
  assert.equal(await p.saved("speedtest.watches"), null);
  assert.equal(await summary(p), undefined);
  await p.tell("monitor", { watch: watch({ end: T + 2000, pings: 1 }) });
  assert.equal(await row(p), "Watching No dropouts and no lag spikes so far");
  assert.equal(await summary(p), "Watched for 2 s: no dropouts and no lag spikes. Usual ping 12 ms.");
  assert.deepEqual((await p.saved("speedtest.watches")).map((w: Watch) => w.pings), [1]);
});

on("events are listed newest first, with what happened and for how long", {
  storage: saved(watch({ end: T + 2 * HOUR, drops: [
    dropout(1000, 1499), dropout(60_000, 1500), spike(120_000, 0, 112.4), spike(180_000, 65_000, 1234.6),
    dropout(3_600_000, 120_000, { offline: true }), dropout(4 * 3_600_000 / 3, 3_600_000 / 2),
  ] })),
}, async (p) => {
  await utc(p);
  assert.deepEqual(await texts(p, `${MONITOR} thead th`), ["Started", "What happened", "Lasted"]);
  assert.deepEqual(await rows(p), [
    ["10:20:00 AM", "Dropout", "30 min"],
    ["10:00:00 AM", "Dropout, this device was offline", "2 min"],
    ["9:03:00 AM", "Ping up to 1,235 ms", "1 min 5 s"],
    ["9:02:00 AM", "Ping up to 112 ms", "a moment"],
    ["9:01:00 AM", "Dropout", "2 s"],
    ["9:00:01 AM", "Dropout", "a moment"],
  ]);
  assert.deepEqual(await texts(p, `${MONITOR} svg text`), ["9:00:00 AM", "11:00:00 AM"]);
});

on("8 events all fit, and 9 are cut to the latest 8 until asked", {}, async (p) => {
  const some = (n: number) => saved(watch({ drops: Array.from({ length: n }, (_, i) => spike(i * 20_000, 2000, 201 + i)) }));
  const newest = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `Ping up to ${200 + from - i} ms`);
  const pings = async () => (await rows(p)).map((r) => r[1]);
  await revisit(p, some(8));
  assert.deepEqual(await pings(), newest(8, 1), "8 events");
  assert.deepEqual(await buttons(p), ["Start watching", "Delete monitor history"], "8 events");
  await revisit(p, some(9));
  assert.deepEqual(await pings(), newest(9, 2), "9 events");
  assert.deepEqual(await buttons(p), ["Start watching", "Show all 9", "Delete monitor history"], "9 events");
  await p.click("Show all 9");
  assert.deepEqual(await pings(), newest(9, 1), "all 9");
  await p.click("Show latest 8");
  assert.deepEqual(await pings(), newest(9, 2), "the latest 8 again");
});

on("the summary counts one and many, leaves out pauses, and rounds the usual ping", {}, async (p) => {
  const cases: [Partial<Watch>, string][] = [
    [{ paused: 540_000, usual: 9.94, drops: [dropout(0, 3000)] }, "Watched for 1 min: 1 dropout (3 s in total) and no lag spikes. Usual ping 9.9 ms."],
    [{ usual: 9.96, drops: [dropout(0, 3000), dropout(9000, 62_000), spike(100_000, 0, 200)] }, "Watched for 10 min: 2 dropouts (1 min 5 s in total) and 1 lag spike. Usual ping 10 ms."],
    // Every ping so far was lost, so there is no usual one.
    [{ usual: 0, drops: [spike(0, 0, 200), spike(20_000, 0, 200)] }, "Watched for 10 min: no dropouts and 2 lag spikes."],
  ];
  for (const [w, says] of cases) {
    await revisit(p, saved(watch(w)));
    assert.equal(await summary(p), says, JSON.stringify(w));
  }
});

on("a quiet session has a timeline but no empty table or legend", { storage: saved(watch()) }, async (p) => {
  assert.equal(await p.count(`${MONITOR} svg[role=img]`), 1);
  assert.equal(await p.count(`${MONITOR} table`), 0);
  const all = await p.text(MONITOR);
  assert.doesNotMatch(all, /Lag spike\b/);
  assert.match(all, /A dropout can also be this site's server or its proxy restarting\./);
  assert.equal(await row(p), "Last time: no dropouts and no lag spikes");
});

on("watching goes on just before 12 hours, and stops after", {}, async (p) => {
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ end: T + 12 * HOUR - 1000 }) });
  assert.equal(await status(p), "Watching.", "a second before");
  assert.ok(!(await p.asked("monitor")).includes("stop"), "a second before");
  await p.tell("monitor", { watch: watch({ end: T + 12 * HOUR + 1000 }) });
  assert.equal((await p.asked("monitor")).at(-1), "stop", "a second after");
  assert.equal(await status(p), "Finished after 12 hours.");
  assert.deepEqual(await buttons(p), ["Start watching", "Delete monitor history"]);
  assert.equal(await row(p), "Last time: no dropouts and no lag spikes");
  assert.equal(await summary(p), "Watched for 12 h: no dropouts and no lag spikes. Usual ping 12 ms.");
});

on("a speed test pauses the monitor, and stopping the test resumes it", {}, async (p) => {
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch() });
  assert.ok(!(await p.asked("monitor")).includes("pause"));
  await startTest(p);
  assert.equal((await p.asked("monitor")).at(-1), "pause");
  assert.equal(await status(p), "Paused during the speed test.");
  assert.equal(await row(p), "Paused No dropouts and no lag spikes so far");
  await p.click("Stop", "section[aria-label=Test]");
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText === "Watching.", `${MONITOR} [role=status]`);
  assert.equal((await p.asked("monitor")).at(-1), "resume");
  assert.match(await row(p), /^Watching /);
});

on("started during a speed test, the monitor waits for its end", {}, async (p) => {
  await startTest(p);
  await p.click("Start watching");
  const first = await p.asked("monitor");
  assert.deepEqual([...new Set(first)], ["pause"]);
  assert.equal(await row(p), "Paused Just started");
  await p.tell("engine", { type: "done", result: result() });
  await p.until(() => (window as any).__workers.monitor.at(-1).got.at(-1) === "resume");
  assert.equal(await status(p), "Watching.");
});

on("a closed row says aloud when answers stop and come back", { open: [] }, async (p) => {
  const said = () => p.eval(() => [...document.querySelectorAll("[role=status]")].map((e) => e.textContent!).filter((t) => t.startsWith("Drop monitor:")));
  await p.click("Start watching", MONITOR);
  await p.tell("monitor", { watch: watch() });
  assert.deepEqual(await said(), ["Drop monitor: Watching."]);
  await p.tell("monitor", { watch: watch({ end: T + 604_000, since: T + 601_000 }) });
  assert.deepEqual(await said(), ["Drop monitor: No answer right now."]);
  await p.tell("monitor", { watch: watch({ end: T + 606_000, drops: [dropout(601_000, 5000)] }) });
  assert.deepEqual(await said(), ["Drop monitor: Watching."]);
  assert.equal(await row(p), "Watching 1 dropout and no lag spikes so far");
});

on("a monitor that breaks during a dropout says so, and a new one starts clean", { storage: saved(watch({ start: T - HOUR, end: T - 1000 })) }, async (p) => {
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ since: T + 599_000 }) });
  assert.equal(await status(p), "No answer right now.");
  await p.eval(() => (window as any).__workers.monitor.at(-1).onerror(new Event("error")));
  await p.settle();
  assert.equal(await status(p), "The monitor stopped unexpectedly.");
  assert.equal(await row(p), "It stopped. Open this to see why");
  await p.click("Start watching");
  // The old session's silence and counts say nothing about this one.
  assert.equal(await status(p), "Watching.");
  assert.equal(await row(p), "Watching Just started");
});

on("a monitor that can't connect explains it and keeps earlier sessions", { storage: saved(watch({ drops: [dropout(0, 3000)] })) }, async (p) => {
  const before = await p.saved("speedtest.watches");
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ start: T + HOUR, end: T + HOUR + 9000, pings: 0 }), failed: true });
  assert.equal(await status(p), FAILED);
  assert.equal(await row(p), "It stopped. Open this to see why");
  assert.deepEqual(await buttons(p), ["Start watching", "Delete monitor history"]);
  assert.deepEqual(await p.saved("speedtest.watches"), before);
  assert.equal(await p.eval(() => (window as any).__workers.monitor[0].ended), true, "the failed monitor is ended");
});

on("a session grows in place, keeps its last words, and a new one goes on top", {}, async (p) => {
  await utc(p);
  const later = T + 5 * HOUR;
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ end: T + 60_000 }) });
  await p.tell("monitor", { watch: watch({ end: T + 120_000 }) });
  assert.doesNotMatch(await p.text(MONITOR), /Earlier sessions/);
  await p.click("Stop watching");
  assert.equal((await p.asked("monitor")).at(-1), "stop");
  await p.tell("monitor", { watch: watch({ end: T + 180_000, drops: [dropout(170_000, 10_000)] }) });
  assert.equal(await row(p), "Last time: 1 dropout and no lag spikes");
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ start: later, end: later + 5000 }) });
  assert.equal(await summary(p), "Watched for 5 s: no dropouts and no lag spikes. Usual ping 12 ms.");
  await p.click("Earlier sessions (1)", MONITOR);
  assert.deepEqual(await texts(p, `${MONITOR} li`), ["Dec 28, 2026, 9:00 AM: Watched for 3 min: 1 dropout (10 s in total) and no lag spikes."]);
  assert.deepEqual((await p.saved("speedtest.watches")).map((w: Watch) => [w.start, w.end]), [[later, later + 5000], [T, T + 180_000]]);
});

on("history can be deleted only while not watching, and then all of it goes", { storage: saved(watch(), watch({ start: T - HOUR, end: T - 1000 })) }, async (p) => {
  await p.click("Start watching");
  assert.deepEqual(await buttons(p), ["Stop watching", "It just froze"]);
  await p.click("Stop watching");
  await p.click("Delete monitor history");
  assert.deepEqual(await buttons(p), ["Start watching", "Undo"]);
  assert.equal(await status(p), "Monitor history deleted.");
  assert.equal(await row(p), "Catches short dropouts that a speed test misses");
  assert.doesNotMatch(await p.text(MONITOR), /Earlier sessions|Watched for/);
  await p.reload();
  assert.deepEqual(await p.saved("speedtest.watches"), []);
  assert.equal(await summary(p), undefined);
});

on("deleted history can be put back until watching starts again", { storage: saved(watch({ drops: [dropout(0, 3000)] }), watch({ start: T - HOUR, end: T - 1000 })) }, async (p) => {
  const before = await p.saved("speedtest.watches");
  await p.click("Delete monitor history");
  assert.deepEqual(await p.saved("speedtest.watches"), []);
  await p.click("Undo", MONITOR);
  assert.deepEqual(await p.saved("speedtest.watches"), before);
  assert.deepEqual(await buttons(p), ["Start watching", "Delete monitor history"]);
  assert.equal(await status(p), "");
  await p.click("Delete monitor history");
  await p.click("Start watching");
  assert.deepEqual(await buttons(p), ["Stop watching", "It just froze"]);
});

on("a dropout still going on is drawn and timed, and freezes are marked", {}, async (p) => {
  await p.click("Start watching");
  await p.tell("monitor", { watch: watch({ since: T + 588_000, froze: [T + 590_000] }) });
  assert.equal(await status(p), "No answer right now.");
  const all = plain(await p.text(MONITOR));
  assert.match(all, /No answer right now\. 12 s so far/);
  assert.match(all, /and one right now/);
  assert.match(all, /You said it froze/);
  assert.equal(await p.count(`${MONITOR} svg[role=img] rect.dropout`), 1);
  assert.equal(await p.count(`${MONITOR} svg[role=img] path.press`), 1);
});

on("the timeline puts events at their time, and even a momentary last one is in view", {
  open: [], // drawn while closed, when it has no width to measure
  width: 700,
  storage: saved(watch({ end: T + 1_000_000, drops: [dropout(250_000, 500_000), dropout(1_000_000, 0)] })),
}, async (p) => {
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} summary`)!.click(), MONITOR);
  const measure = () => p.eval((s) => {
    const svg = document.querySelector(`${s} svg[role=img]`)!;
    const outer = svg.getBoundingClientRect();
    return {
      width: outer.width, room: svg.parentElement!.clientWidth,
      bars: [...svg.querySelectorAll("rect")].slice(1).map((r) => { const q = r.getBoundingClientRect(); return [q.left - outer.left, q.right - outer.left]; }),
    };
  }, MONITOR);
  for (const wide of [700, 380]) {
    await p.resize(wide);
    await p.until((s) => { const e = document.querySelector(`${s} svg[role=img]`)!; return e.parentElement!.clientWidth > 0 && e.getBoundingClientRect().width === e.parentElement!.clientWidth; }, MONITOR);
    const { width, bars: [long, brief] } = await measure();
    assert.ok(Math.abs(long![0]! - width / 4) < 1 && Math.abs(long![1]! - width * 3 / 4) < 1, `${wide}: ${long} of ${width}`);
    assert.ok(brief![1]! <= width + 0.01 && brief![1]! - brief![0]! >= 2.99, `${wide}: ${brief} of ${width}`);
  }
});

on("the chart needs 2 tests and shows the newest 30", {}, async (p) => {
  for (const [n, drawn] of [[1, 0], [2, 2], [30, 30], [31, 30]] as const) {
    // The oldest is by far the fastest, so the axis tells if it is there.
    const entries = Array.from({ length: n }, (_, i) => entry(T - i * HOUR, { download: i === n - 1 ? 900 : 90, upload: 10 }));
    await revisit(p, { "speedtest.history": history(entries) });
    const labels = await p.eval((s) => [...document.querySelectorAll(`${s} svg[role=img]`)].map((e) => e.getAttribute("aria-label")), TESTS);
    const top = (await texts(p, `${TESTS} svg[role=img] text`)).filter((t) => /^\d/.test(t)).at(-1);
    assert.deepEqual(labels, drawn ? [`Download and upload speed for your last ${drawn} tests, in Mbps. The table below has every value.`] : [], `${n} tests`);
    assert.equal(top, n === 1 ? undefined : n === 31 ? "100" : "1,000", `${n} tests`);
  }
});

on("the chart's axis is round, starts at 0 and is short from 10,000", {}, async (p) => {
  const cases: [number, number, string[]][] = [
    [0, 0, ["0", "1"]],
    [0.8, 0.1, ["0", "0.2", "0.4", "0.6", "0.8"]],
    [30, 8000, ["0", "2,000", "4,000", "6,000", "8,000"]], // upload can be the faster one
    [10_000, 40, ["0", "2,500", "5,000", "7,500", "10K"]],
    [40_000, 40, ["0", "10K", "20K", "30K", "40K"]],
  ];
  for (const [download, upload, ticks] of cases) {
    await revisit(p, { "speedtest.history": history([entry(T, { download, upload }), entry(T - HOUR, { download: 0, upload: 0 })]) });
    assert.deepEqual(await texts(p, `${TESTS} svg[role=img] text`), [...ticks, "Oldest", "Newest"], `${download} down, ${upload} up`);
  }
});

on("pointing at the chart shows the nearest test", {
  width: 420,
  storage: { "speedtest.history": history([entry(T, { download: 1435, upload: 41 }), entry(T - HOUR, { download: 94.26, upload: 9 }), entry(T - 2 * HOUR, { download: 0.5, upload: 0.25 })]) },
}, async (p) => {
  await utc(p);
  const spots = await p.eval((s) => {
    const svg = document.querySelector(`${s} svg[role=img]`)!;
    svg.scrollIntoView({ block: "center" });
    return { y: svg.getBoundingClientRect().top + 60, points: [...svg.querySelectorAll("circle")].slice(0, 3).map((c) => { const q = c.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; }) };
  }, TESTS);
  const [old, mid, now] = spots.points as [number, number][];
  const point = async (x: number, y: number) => {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await p.settle();
    return p.eval((s) => {
      const tip = document.querySelector<HTMLElement>(`${s} .tip`);
      if (!tip) return null;
      const q = tip.getBoundingClientRect();
      return { text: tip.innerText, inside: q.left >= 0 && q.right <= innerWidth };
    }, TESTS);
  };
  const half = (old![0] + mid![0]) / 2;
  const [first, second, third] = ["Dec 28, 2026, 7:00 AM 0.50 Download 0.25 Upload", "Dec 28, 2026, 8:00 AM 94.3 Download 9.0 Upload", "Dec 28, 2026, 9:00 AM 1,435 Download 41.0 Upload"];
  for (const [what, x, y, says] of [
    ["on the oldest point", ...old!, first], ["left of the axis", old![0] - 30, spots.y, first], ["just before halfway", half - 3, spots.y, first],
    ["just after halfway", half + 3, spots.y, second], ["on the middle point", ...mid!, second], ["on the newest point", ...now!, third], ["right of it", now![0] + 8, spots.y, third],
  ] as [string, number, number, string][]) {
    const tip = await point(x, y);
    assert.equal(tip && plain(tip.text), says, what);
    assert.ok(tip!.inside, `${what}: cut off by the window`);
  }
  assert.equal(await point(mid![0], spots.y + 300), null, "after leaving");
});

on("time spent paused doesn't count as watched, also when stopped during the speed test", {
  // The real monitor and the site's own server, but run in the page, whose clock can be moved.
  before: `{ const W = window.Worker; window.Worker = function (url, o) {
    if (!/monitor/.test(url)) return new W(url, o);
    const ready = import(url);
    window.postMessage = (data) => this.onmessage({ data: structuredClone(data) }); // as a real one does
    this.postMessage = (data) => ready.then(() => window.onmessage({ data }));
    this.terminate = () => {};
  }; }`,
}, async (p) => {
  await p.click("Start watching");
  await p.until(() => localStorage.getItem("speedtest.watches"));
  await startTest(p);
  assert.equal(await status(p), "Paused during the speed test.");
  await p.skew(60_000);
  await p.click("Stop watching");
  const w: Watch = await p.until(() => { const [w] = JSON.parse(localStorage.getItem("speedtest.watches")!); return w.end - w.start >= 60_000 && w; });
  assert.ok(w.paused >= 60_000, `paused for a minute, but counted ${w.paused} ms`);
  assert.match((await summary(p))!, /^Watched for \d s:/);
});
