// The drop monitor and the trend chart, given damaged, hostile and extreme data.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = 1_800_000_000_000;
const MIN = 60_000;
const MAX_DATE = 8.64e15; // the last moment a Date can hold
const KEY = "speedtest.watches";
const MONITOR = "section[aria-labelledby=monitor]";
const CHART = 'section[aria-labelledby=history] svg[aria-label^="Download and upload speed"]';
const EMPTY = "Catches short dropouts that a speed test misses";

/** Opens a page, and closes it whatever happens. */
async function visit(o: PageOptions, use: (p: Page) => Promise<void>): Promise<void> {
  const p = await b.page(o);
  try {
    await use(p);
  } catch (e) {
    if (p.errors.length) (e as Error).message += `\nErrors on the page: ${p.errors.join("\n")}`;
    p.errors = [];
    await p.close();
    throw e;
  }
  await p.close();
}
const session = (start: number, length: number, drops: unknown[] = [], more: object = {}) =>
  ({ start, end: start + length, pings: 9, usual: 15, paused: 0, drops, ...more }) as Watch;
const dropout = (start: number, length: number, more: object = {}) => ({ kind: "dropout", start, end: start + length, ...more }) as Drop;
const spike = (start: number, length: number, worst: number) => ({ kind: "spike", start, end: start + length, worst }) as Drop;

/** What a visitor reads in the open monitor. */
const read = (p: Page) => p.eval((s) => {
  const root = document.querySelector(s)!;
  const tidy = (e: Element) => (e as HTMLElement).innerText.replace(/\s+/g, " ").trim();
  const summaries = [...root.querySelectorAll("summary")].map(tidy);
  return {
    text: [...root.querySelectorAll("p")].map(tidy).find((t) => t.startsWith("Watched for")) ?? "",
    status: tidy(root.querySelector("[role=status]")!),
    rows: [...root.querySelectorAll("tbody tr")].map((r) => [...r.children].map(tidy)),
    earlier: [...root.querySelectorAll("li")].map((e) => e.textContent!.replace(/\s+/g, " ").trim()),
    count: summaries.find((t) => t.startsWith("Earlier")) ?? "",
    buttons: [...root.querySelectorAll("button")].map(tidy),
    timeline: root.querySelectorAll('svg[aria-label^="Timeline"]').length,
  };
}, MONITOR);
const clock = (p: Page, at: number[]) => p.eval((at) => at.map((t) => new Date(t).toLocaleTimeString().replace(/\s+/g, " ")), at);
const day = (p: Page, at: number) => p.eval((t) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }).replace(/\s+/g, " "), at);
const restore = (p: Page, file: object) =>
  p.upload("section[aria-labelledby=history] input[type=file]", JSON.stringify({ app: "speedtest", version: 1, tests: [], ...file }));

/** The same numbers every time. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The chart as a visitor reads it: axis labels with their heights, and the dots. */
const chart = (p: Page) => p.eval((s) => {
  const svg = document.querySelector(s);
  if (!svg) return null;
  const num = (e: Element, a: string) => Number(e.getAttribute(a));
  const dots = [...svg.querySelectorAll("circle")].map((c) => ({ x: num(c, "cx"), y: num(c, "cy") }));
  return {
    label: svg.getAttribute("aria-label")!,
    ticks: [...svg.querySelectorAll("text")].filter((t) => /^\d/.test(t.textContent!)).map((t) => ({ text: t.textContent!, y: num(t, "y") })),
    download: dots.slice(0, dots.length / 2), upload: dots.slice(dots.length / 2),
    paths: [...svg.querySelectorAll("path")].map((e) => e.getAttribute("d")!),
    width: num(svg, "width"),
  };
}, CHART);
/** Points at the chart, `x` pixels from its left, and returns what it says there. */
async function point(p: Page, x: number): Promise<string> {
  const at = await p.eval((s) => {
    const e = document.querySelector(s)!;
    e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top + 80 };
  }, CHART);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x + x, y: at.y });
  await p.settle();
  return p.eval((s) => (document.querySelector(s)!.nextElementSibling as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "", CHART);
}

// Each has a page of its own, so a few can run at once.
describe("the monitor and the chart, given bad data", { concurrency: 6 }, () => {
  test("unreadable saved sessions leave a monitor that is empty and still works", async () => {
    const good = JSON.stringify([session(T, HOUR, [dropout(T + MIN, 5000)])]);
    const broken: Record<string, string> = {
      "cut off in a number": good.slice(0, 15),
      "cut off before the last bracket": good.slice(0, -1),
      "junk after the end": `${good}x`,
      "byte order mark": `\uFEFF${good}`,
      "one session without its list": good.slice(1, -1),
      "text in text": JSON.stringify(good),
      "nested very deeply": "[".repeat(50_000) + "]".repeat(50_000),
    };
    await visit({ open: [] }, async (p) => {
      for (const [name, text] of Object.entries(broken)) {
        await p.eval((k, v) => localStorage.setItem(k, v), KEY, text);
        await p.reload();
        assert.match(await p.text(`${MONITOR} summary`), new RegExp(`${EMPTY}$`), name);
        assert.equal((await read(p)).timeline, 0, name);
      }
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, MIN) });
      assert.deepEqual(await p.saved(KEY), [session(T, MIN)]);
    });
  });

  test("sessions with a wrong value are left out, and the good ones between them stay", async () => {
    const wrong: [string, object][] = [
      ["start as text", { start: `${T}` }], ["no end", { end: undefined }], ["end before start", { end: T - 1e9 }],
      ["negative pings", { pings: -1 }], ["usual ping null", { usual: null }], ["paused as a list", { paused: [0] }],
      ["old format without paused", { paused: undefined }], ["drops as an object", { drops: {} }], ["drops as text", { drops: "none" }],
      ["end after the last date", { end: MAX_DATE + 2 }],
    ];
    // Each is as long as its place in the list, so that a failure shows which got through.
    const bad = wrong.map(([, more], i) => session(T - (i + 1) * HOUR, (i + 10) * MIN, [], more));
    const saved = JSON.stringify([null, 5, ...bad.slice(0, 5), session(T, 2 * MIN), ...bad.slice(5), [], "x", session(T - 99 * HOUR, 3 * MIN)])
      // JSON has no Infinity, but a number may be too big to read.
      .replace(/\]$/, `,{"start":1,"end":2,"pings":1e999,"usual":1,"paused":0,"drops":[]}]`);
    await visit({ storage: { [KEY]: saved } }, async (p) => {
      const m = await read(p);
      assert.equal(m.text, "Watched for 2 min: no dropouts and no lag spikes. Usual ping 15 ms.");
      assert.deepEqual(m.earlier, [`${await day(p, T - 99 * HOUR)}: Watched for 3 min: no dropouts and no lag spikes.`]);
      assert.equal(m.count, "Earlier sessions (1)");
    });
  });

  test("events with a wrong value are left out, and markup in them never runs", async () => {
    const evil = "<img src=x onerror=window.hacked=1>";
    const drops = [
      dropout(T + 1 * MIN, 5000),
      null, "dropout", 7, [],
      dropout(T + 2 * MIN, 11_000, { kind: evil }), dropout(T + 3 * MIN, 12_000, { kind: "Dropout" }),
      dropout(T + 4 * MIN, -13_000), dropout(T + 5 * MIN, 14_000, { start: evil }), dropout(T + 5 * MIN, 0, { end: evil }),
      { ...spike(T + 6 * MIN, 15_000, 0), worst: evil }, { kind: "spike", start: T + 7 * MIN, end: T + 7 * MIN + 16_000 },
      spike(T + 8 * MIN, 17_000, -1),
      spike(T + 9 * MIN, 1000, 240),
      dropout(T + 10 * MIN, 6000, { offline: evil }), dropout(T + 11 * MIN, 7000, { offline: 1 }), dropout(T + 12 * MIN, 8000, { offline: true }),
    ];
    await visit({ storage: { [KEY]: [session(T, HOUR, drops)] } }, async (p) => {
      const m = await read(p);
      const [a, c, d, e, f] = await clock(p, [12, 11, 10, 9, 1].map((i) => T + i * MIN));
      assert.deepEqual(m.rows, [
        [a, "Dropout, this device was offline", "8 s"], [c, "Dropout", "7 s"], [d, "Dropout", "6 s"],
        [e, "Ping up to 240 ms", "a moment"], [f, "Dropout", "5 s"],
      ]);
      assert.equal(m.text, "Watched for 1 h: 4 dropouts (26 s in total) and 1 lag spike. Usual ping 15 ms.");
      assert.deepEqual(await p.eval((s) => [document.querySelectorAll(`${s} img`).length, !!(window as any).hacked], MONITOR), [0, false]);
    });
  });

  test("fields that don't belong are neither believed nor saved again", async () => {
    const old = session(T, HOUR, [{ ...dropout(T + MIN, 5000), note: "x", worst: 9 }], { since: T + HOUR - 1, name: "<b>x</b>", failed: true });
    await visit({ storage: { [KEY]: [old] } }, async (p) => {
      assert.equal((await read(p)).status, "");
      await p.click("Start watching", MONITOR);
      const now = session(T + 2 * HOUR, MIN, [], { since: T + 2 * HOUR + 1 });
      await p.tell("monitor", { watch: now });
      assert.equal((await read(p)).status, "No answer right now.");
      // An open dropout is saved as one that ended here, in case the page never gets to say more.
      assert.deepEqual(await p.saved(KEY), [session(T + 2 * HOUR, MIN, [dropout(T + 2 * HOUR + 1, MIN - 1)]), session(T, HOUR, [dropout(T + MIN, 5000)])]);
    });
  });

  test("a session with thousands of events shows its latest 300, eight at first", async () => {
    // The event of second i lasts i % 50 + 2 seconds.
    const drops = Array.from({ length: 4000 }, (_, i) => spike(T + i * 1000, (i % 50 + 2) * 1000, i + 100));
    await visit({ storage: { [KEY]: [session(T, 2 * HOUR, drops)] } }, async (p) => {
      const pings = async () => (await read(p)).rows.map((r) => r[1]);
      const latest = (n: number) => Array.from({ length: n }, (_, i) => `Ping up to ${(4099 - i).toLocaleString("en-US")} ms`);
      assert.equal((await read(p)).text, "Watched for 2 h: no dropouts and 4000 lag spikes. Usual ping 15 ms.");
      assert.deepEqual(await pings(), latest(8));
      await p.click("Show all 300", MONITOR);
      assert.deepEqual(await pings(), latest(300));
      await p.click("Show latest 8", MONITOR);
      assert.deepEqual(await pings(), latest(8));
    });
  });

  test("repeated sessions and events are shown once", async () => {
    const one = session(T, 5 * MIN, [dropout(T + MIN, 3000), spike(T + MIN, 4000, 200), dropout(T + MIN, 9000), spike(T + MIN, 9000, 999)]);
    await visit({ storage: { [KEY]: [one, session(T, 50 * MIN), session(T - HOUR, 7 * MIN), session(T, 51 * MIN), session(T - HOUR, 52 * MIN)] } }, async (p) => {
      const m = await read(p);
      // Of two with the same start, the first is kept. A dropout and a spike may share one.
      assert.equal(m.text, "Watched for 5 min: 1 dropout (3 s in total) and 1 lag spike. Usual ping 15 ms.");
      assert.deepEqual(m.rows.map((r) => r.slice(1)), [["Ping up to 200 ms", "4 s"], ["Dropout", "3 s"]]);
      assert.deepEqual(m.earlier.map((t) => t.split(": ")[1]), ["Watched for 7 min"]);
    });
  });

  test("the largest, smallest and impossible lengths are still readable", async () => {
    const saved = [
      session(0, MAX_DATE, [spike(0, 0, MAX_DATE), dropout(0, MAX_DATE)], { usual: 0 }),
      session(T, 0, []),
      session(T + 1, MIN, [], { paused: MAX_DATE }), // paused for longer than it ran
    ];
    await visit({ storage: { [KEY]: saved } }, async (p) => {
      const m = await read(p);
      const [first] = await clock(p, [0]);
      // 8.64e15 ms are 100 million days. Without a usual ping, none is claimed.
      assert.equal(m.text, "Watched for 100000000 days: 1 dropout (100000000 days in total) and 1 lag spike.");
      assert.deepEqual(m.rows, [[first, "Dropout", "100000000 days"], [first, "Ping up to 8,640,000,000,000,000 ms", "a moment"]]);
      assert.deepEqual(m.earlier.map((t) => t.slice(t.indexOf("Watched"))), Array(2).fill("Watched for 1 s: no dropouts and no lag spikes."));
      assert.doesNotMatch(await p.text(MONITOR), /NaN|Invalid|Infinity|undefined|-\d/);
    });
  });

  test("with full storage, watching goes on and the saved sessions stay whole", async () => {
    const old = session(T - HOUR, 5 * MIN);
    const full = `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };`;
    await visit({ storage: { [KEY]: [old] }, before: full }, async (p) => {
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, MIN) });
      await p.tell("monitor", { watch: session(T, 2 * MIN, [dropout(T + MIN, 4000)]) });
      const m = await read(p);
      assert.equal(m.status, "Watching.");
      assert.equal(m.text, "Watched for 2 min: 1 dropout (4 s in total) and no lag spikes. Usual ping 15 ms.");
      assert.equal(m.count, "Earlier sessions (1)");
      assert.deepEqual(await p.saved(KEY), [old]);
    });
  });

  test("with storage blocked altogether, a session can be watched, stopped and deleted", async () => {
    const blocked = `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError"); } });`;
    await visit({ before: blocked }, async (p) => {
      await p.eval(() => document.querySelector<HTMLElement>("#monitor")!.click());
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, 3 * MIN) });
      await p.click("Stop watching", MONITOR);
      assert.equal((await p.asked("monitor")).at(-1), "stop");
      assert.equal((await read(p)).text, "Watched for 3 min: no dropouts and no lag spikes. Usual ping 15 ms.");
      await p.click("Delete monitor history", MONITOR);
      const m = await read(p);
      assert.deepEqual([m.text, m.timeline, m.buttons], ["", 0, ["Start watching", "Undo"]]);
    });
  });

  test("a monitor that never connects says so, and saves nothing over the last session", async () => {
    const old = session(T - HOUR, 5 * MIN);
    await visit({ storage: { [KEY]: [old] } }, async (p) => {
      await p.click("Start watching", MONITOR);
      const nothing = session(T, 9000, [dropout(T, 9000)], { pings: 0, usual: 0 });
      await p.tell("monitor", { watch: nothing });
      assert.equal((await read(p)).status, "Watching.");
      await p.tell("monitor", { watch: nothing, failed: true });
      const m = await read(p);
      assert.equal(m.status, "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.");
      assert.equal(m.text, "Watched for 5 min: no dropouts and no lag spikes. Usual ping 15 ms.");
      assert.deepEqual(m.buttons, ["Start watching", "Delete monitor history"]);
      assert.deepEqual(await p.saved(KEY), [old]);
      await p.click("Start watching", MONITOR);
      assert.equal((await read(p)).status, "Watching.");
    });
  });

  test("a monitor that broke is really over: it changes nothing any more", async () => {
    await visit({}, async (p) => {
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, MIN) });
      await p.eval(() => (window as any).__workers.monitor.at(-1).onerror(new Event("error")));
      await p.settle();
      assert.equal((await read(p)).status, "The monitor stopped unexpectedly.");
      await p.tell("monitor", { watch: session(T, 2 * MIN) });
      assert.equal((await read(p)).text, "Watched for 1 min: no dropouts and no lag spikes. Usual ping 15 ms.");
    });
  });

  test("a backup restored while watching can't replace the session under way", async () => {
    await visit({}, async (p) => {
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, 4 * MIN) });
      const file = [session(T, 11 * HOUR, [dropout(T, HOUR)]), session(T + 1e10, 6 * MIN), session(T - HOUR, 7 * MIN), { start: T - 5 }];
      await restore(p, { watches: file });
      assert.match(await p.text("section[aria-labelledby=history]"), /Added 2 drop monitor sessions\./);
      // One is from the future, as from a device with a wrong clock.
      await p.tell("monitor", { watch: session(T, 5 * MIN) });
      const m = await read(p);
      assert.equal(m.text, "Watched for 5 min: no dropouts and no lag spikes. Usual ping 15 ms.");
      assert.deepEqual(m.earlier.map((t) => t.match(/Watched for (.+?):/)![1]), ["6 min", "7 min"]);
      assert.equal(m.status, "Watching.");
      assert.ok(!m.buttons.includes("Delete monitor history"), "can't be deleted while watching");
    });
  });

  test("too many saved sessions: a new one pushes out the oldest, never itself", async () => {
    const many = Array.from({ length: 500 }, (_, i) => session(T - (i + 1) * HOUR, MIN));
    await visit({ storage: { [KEY]: many } }, async (p) => {
      await p.click("Start watching", MONITOR);
      await p.tell("monitor", { watch: session(T, 2 * MIN) });
      assert.deepEqual(await p.saved(KEY), [session(T, 2 * MIN), ...many.slice(0, 19)]);
      await p.reload();
      assert.equal((await read(p)).count, "Earlier sessions (19)");
    });
  });

  test("for any session, the timeline puts every event where it happened, inside the strip", async () => {
    const random = seeded(7);
    await visit({ width: 700 }, async (p) => {
      await p.click("Start watching", MONITOR);
      for (let round = 0; round < 24; round++) {
        const length = [0, 1, 999, MIN, HOUR, 12 * HOUR][round % 6]!;
        const cuts = [...new Set(Array.from({ length: 2 * Math.floor(random() * 12) }, () => T + Math.floor(random() * (length + 1))))].sort((a, c) => a - c);
        const drops: Drop[] = [];
        for (let i = 0; i + 1 < cuts.length; i += 2) drops.push(random() < 0.5 ? dropout(cuts[i]!, cuts[i + 1]! - cuts[i]!) : spike(cuts[i]!, cuts[i + 1]! - cuts[i]!, random() * 1e5));
        if (round % 4 === 0) drops.push(dropout(T + length, 0)); // at the very end
        await p.tell("monitor", { watch: session(T, length, drops) });
        const which = `round ${round}: ${JSON.stringify({ length, drops })}`;
        const { strip, marks } = await p.eval((s) => {
          const svg = document.querySelector(`${s} svg[aria-label^="Timeline"]`)!;
          const left = svg.getBoundingClientRect().left;
          const [base, ...rest] = [...svg.querySelectorAll("rect")].map((r) => r.getBoundingClientRect());
          return { strip: base!.width, marks: rest.map((r) => [r.left - left, r.right - left]) };
        }, MONITOR);
        assert.ok(strip > 300, which);
        assert.equal(marks.length, drops.length, which);
        marks.forEach(([from, to], i) => {
          const d = drops[i]!;
          const at = (t: number) => (length ? ((t - T) / length) * strip : 0);
          assert.ok(from! >= -0.1 && to! <= strip + 0.1, `event ${i} is outside, ${from} to ${to} of ${strip}; ${which}`);
          assert.ok(to! - from! >= 2.9, `event ${i} is too thin to see; ${which}`);
          assert.ok(Math.abs(from! - at(d.start)) <= 3.1 && Math.abs(to! - at(d.end)) <= 3.1, `event ${i} is misplaced, ${from} to ${to}; ${which}`);
        });
        const m = await read(p);
        const n = drops.filter((d) => d.kind === "dropout").length;
        const say = (k: number, one: string) => `${k || "no"} ${one}${k === 1 ? "" : "s"}`;
        assert.ok(m.text.includes(`: ${say(n, "dropout")}`) && m.text.includes(` and ${say(drops.length - n, "lag spike")}.`), `${m.text}; ${which}`);
        assert.equal(m.rows.length, Math.min(8, drops.length), which);
      }
    });
  });

  test("the chart leaves out damaged tests, and isn't drawn for a single one", async () => {
    const [a, c] = JSON.parse(history([entry(T, { download: 80, upload: 20 }), entry(T - HOUR, { download: 40, upload: 10 })])) as [string, string];
    const swap = (i: number, v: string) => a.replace(/^1_\w+?_/, `1_${(T + i).toString(36)}_`).split("_").with(i, v).join("_");
    const bad: unknown[] = [
      swap(2, "NaN"), swap(2, "-5"), swap(3, "1e9"), swap(3, "1000001"), swap(2, "Infinity"), swap(3, ""), swap(2, "٨٠"),
      a.replace("1_", "0_"), a.slice(0, 20), 42, null, { at: T + 9, result: { download: 1e5, upload: 1 } }, [a],
    ];
    await visit({ storage: { "speedtest.history": [...bad, c, a, ...bad] } }, async (p) => {
      const seen = (await chart(p))!;
      assert.equal(seen.label, "Download and upload speed for your last 2 tests, in Mbps. The table below has every value.");
      assert.deepEqual(seen.ticks.map((t) => t.text), ["0", "20", "40", "60", "80"]);
      assert.deepEqual([seen.download.length, seen.upload.length], [2, 2]);
      await p.eval((v) => localStorage.setItem("speedtest.history", v), JSON.stringify([...bad, c]));
      await p.reload();
      assert.equal(await chart(p), null);
      assert.equal(await p.count("[data-at]"), 1);
    });
  });

  test("tests that measured nothing lie on the chart's zero line", async () => {
    await visit({ storage: { "speedtest.history": history([entry(T, { download: 0, upload: 0 }), entry(T - HOUR, { download: 0, upload: 0 })]) } }, async (p) => {
      const seen = (await chart(p))!;
      assert.deepEqual(seen.ticks.map((t) => t.text), ["0", "1"]);
      assert.ok(seen.ticks[1]!.y < seen.ticks[0]!.y - 50, "the axis has a height");
      for (const d of [...seen.download, ...seen.upload]) assert.equal(d.y, seen.ticks[0]!.y);
      assert.equal(await point(p, 60), `${await day(p, T - HOUR)} 0.00 Download 0.00 Upload`);
    });
  });

  test("with a long history, pointing anywhere on the chart finds one of the latest 30", async () => {
    const all = Array.from({ length: 1000 }, (_, i) => entry(T - i * HOUR, { download: i === 0 ? 1_000_000 : 100 + i, upload: i === 29 ? 0.01 : 50 }));
    await visit({ storage: { "speedtest.history": history(all) } }, async (p) => {
      const seen = (await chart(p))!;
      assert.match(seen.label, /for your last 30 tests,/);
      assert.deepEqual(seen.ticks.map((t) => t.text), ["0", "250K", "500K", "750K", "1000K"]);
      // Left of the first dot, over the axis labels, and right of the last one.
      assert.equal(await point(p, 1), `${await day(p, T - 29 * HOUR)} 129 Download 0.01 Upload`);
      assert.equal(await point(p, seen.width - 1), `${await day(p, T)} 1,000,000 Download 50.0 Upload`);
    });
  });

  test("for any speeds, each dot read against the axis gives the speed measured", async () => {
    const random = seeded(11);
    await visit({}, async (p) => {
      for (let round = 0; round < 10; round++) {
        // From 0.01 Mbps to the highest that can be saved; 30 newer tests each time.
        const top = 10 ** (round * 8 / 9 - 2);
        const value = () => (random() < 0.1 ? 0 : +Math.min(1_000_000, Math.max(0.01, top * random())).toFixed(2));
        const all = Array.from({ length: 30 }, (_, i) => entry(T + round * 1e6 + i * 1000, { download: value(), upload: value() }));
        await restore(p, { tests: JSON.parse(history(all)) });
        const seen = (await chart(p))!;
        const which = `round ${round}: ${JSON.stringify(all.map((e) => [e.result.download, e.result.upload]))}`;
        const numbers = seen.ticks.map((t) => (t.text.endsWith("K") ? 1000 : 1) * Number(t.text.replace(/[K,]/g, "")));
        const [zero, most] = [seen.ticks[0]!.y, seen.ticks.at(-1)!.y];
        assert.equal(numbers[0], 0, which);
        assert.equal(new Set(seen.ticks.map((t) => t.text)).size, seen.ticks.length, `two labels are the same: ${numbers}; ${which}`);
        assert.ok(seen.ticks.length >= 2 && seen.ticks.length <= 6, `${numbers}; ${which}`);
        for (const key of ["download", "upload"] as const) {
          assert.equal(seen[key].length, 30, which);
          seen[key].forEach((dot, i) => {
            const says = ((zero - dot.y) / (zero - most)) * numbers.at(-1)!;
            assert.ok(Math.abs(says - all[i]!.result[key]) <= numbers.at(-1)! * 0.002, `${key} ${i} reads as ${says}; ${which}`);
            assert.ok(dot.y >= most - 0.5 && dot.y <= zero && dot.x >= 0 && dot.x <= seen.width, `${key} ${i} is off the chart; ${which}`);
            assert.ok(!i || dot.x > seen[key][i - 1]!.x, `${key} ${i} isn't to the right of the one before; ${which}`);
          });
        }
        for (const d of seen.paths) assert.match(d, /^M[\d.]+ [\d.]+(L[\d.]+ [\d.]+){29}$/, which);
      }
    });
  });
});
