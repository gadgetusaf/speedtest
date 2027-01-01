// The drop monitor and the trend chart, when things happen twice, late, at once or not at all.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Drop, Watch } from "../../web/drops.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 0, 15, 12);
const SEC = 1000;
const MIN = 60 * SEC;
const ROW = "section[aria-labelledby=monitor]";
const TESTS = "section[aria-labelledby=history]";
const TEST = 'section[aria-label="Test"]';
const STATUS = `${ROW} [role=status]`;
const SPOKEN = "main > div > [role=status]";
const EVENTS = `${ROW} tbody tr`;

const watch = (start: number, length: number, more: Partial<Watch> = {}): Watch =>
  ({ start, end: start + length, pings: 30, usual: 12, paused: 0, drops: [], ...more });
const dropout = (start: number, length: number): Drop => ({ kind: "dropout", start, end: start + length });
const spike = (start: number, length: number, worst: number): Drop => ({ kind: "spike", start, end: start + length, worst });
/** That many dropouts of 2 s, a minute apart. */
const dropouts = (n: number) => Array.from({ length: n }, (_, i) => dropout(T + (i + 1) * MIN, 2 * SEC));

/** In American English and at one time zone, wherever this runs. */
async function open(o: PageOptions = {}, timezoneId = "UTC"): Promise<Page> {
  const p = await b.page(o);
  await p.send("Emulation.setTimezoneOverride", { timezoneId });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  if (o.storage) await p.reload(); // what was drawn before is redrawn
  return p;
}
/** Keeps the page's timers of half a second or more, to run with `later`. */
const HOLD = `{ const real = window.setTimeout; window.__later = [];
  window.setTimeout = (f, ms, ...a) => ms >= 500 ? window.__later.push(f) : real(f, ms, ...a); }`;
const later = (p: Page) => p.eval(() => (window as any).__later.splice(0).forEach((f: () => void) => f()));
/** Makes the nth monitor worker say something, also one that was replaced. */
const tellNth = async (p: Page, n: number, watch: Watch) => {
  await p.eval((n, m) => (window as any).__workers.monitor[n].tell(m), n, { watch });
  await p.settle();
};
const crash = async (p: Page) => {
  await p.eval(() => { const w = (window as any).__workers.monitor.at(-1); w.onerror?.(new Event("error")); w.dispatchEvent(new Event("error")); });
  await p.settle();
};
const ended = (p: Page) => p.eval(() => (window as any).__workers.monitor.map((w: any) => w.ended) as boolean[]);
/** What the monitor was told; saying the same twice changes nothing. */
const told = async (p: Page) => (await p.asked("monitor")).filter((m, i, all) => m !== all[i - 1]);
const has = (p: Page, name: string) => p.eval((s, n) => [...document.querySelectorAll(`${s} button`)].some((x) => x.textContent!.trim() === n), ROW, name);
const events = (p: Page) => p.eval((s) => [...document.querySelectorAll(s)].map((r) => [...r.children].map((c) => c.textContent!.replace(/\s/g, " ")).join(" | ")), EVENTS);
const starts = async (p: Page) => (await p.saved<Watch[]>("speedtest.watches") ?? []).map((w) => w.start);
const news = (p: Page) => p.eval((s) => document.querySelector(`${s} summary`)!.textContent!.replace(/\s+/g, " ").trim(), ROW);

test("stopping during a dropout keeps the monitor's last words, and only then ends it", async () => {
  const p = await open({ before: HOLD });
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN, { since: T + 50 * SEC }) });
  assert.equal(await p.text(STATUS), "No answer right now.");
  await p.click("Stop watching", ROW);
  assert.equal((await told(p)).at(-1), "stop");
  assert.deepEqual(await ended(p), [false], "ended before it could answer");
  await p.tell("monitor", { watch: watch(T, 62 * SEC, { drops: [dropout(T + 50 * SEC, 12 * SEC)] }) });
  await later(p);
  assert.deepEqual(await ended(p), [true], "left running after its last words");
  assert.equal(await p.text(STATUS), "");
  await p.reload();
  assert.deepEqual(await events(p), ["12:00:50 PM | Dropout | 12 s"]);
  assert.match(await p.text(ROW), /Watched for 1 min 2 s: 1 dropout \(12 s in total\) and no lag spikes\./);
  await p.close();
});

test("stopping and starting at once leaves the new session running and both saved", async () => {
  const p = await open({ before: HOLD });
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN) });
  await p.click("Stop watching", ROW);
  await p.click("Start watching", ROW);
  await tellNth(p, 0, watch(T, MIN + SEC, { drops: [dropout(T + MIN - 4 * SEC, 5 * SEC)] })); // last words, late
  await later(p);
  assert.deepEqual(await ended(p), [true, false], "[old, new] ended");
  const next = T + 2 * MIN;
  await p.tell("monitor", { watch: watch(next, 30 * SEC) });
  assert.match(await p.text(ROW), /Watched for 30 s: no dropouts and no lag spikes\./);
  assert.equal(await p.text(STATUS), "Watching.");
  assert.equal(await has(p, "Stop watching"), true);
  assert.deepEqual(await starts(p), [next, T]);
  assert.equal((await p.saved<Watch[]>("speedtest.watches"))[1]!.drops.length, 1, "the old session's last dropout");
  await p.close();
});

test("a session begun after the clock was set back is still the one on show", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, 10 * MIN, { drops: dropouts(3) })]) } });
  await p.click("Start watching", ROW);
  const back = T - 5 * HOUR;
  await p.tell("monitor", { watch: watch(back, 20 * SEC) });
  await p.tell("monitor", { watch: watch(back, 40 * SEC) });
  for (const when of ["while watching", "after a reload"]) {
    assert.match(await p.text(ROW), /Watched for 40 s: no dropouts/, when);
    assert.equal(await p.text(`${ROW} details details summary`), "Earlier sessions (1)", when);
    if (when === "while watching") await p.reload();
  }
  assert.deepEqual(await starts(p), [back, T]);
  await p.close();
});

test("it watches for 12 hours and not longer, and stops once", async () => {
  const p = await open({ before: HOLD });
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, 12 * HOUR) });
  assert.equal(await p.text(STATUS), "Watching.", "at 12 hours");
  // As after a night's sleep: the next message is far too late.
  await p.tell("monitor", { watch: watch(T, 15 * HOUR, { paused: 3 * HOUR }) });
  assert.equal(await p.text(STATUS), "Finished after 12 hours.", "after 15 hours");
  await p.tell("monitor", { watch: watch(T, 15 * HOUR + 1, { paused: 3 * HOUR }) }); // last words
  assert.equal((await p.asked("monitor")).filter((m) => m === "stop").length, 1, "times told to stop");
  assert.equal(await has(p, "Start watching"), true);
  assert.match(await p.text(ROW), /Watched for 12 h: /);
  await later(p);
  assert.deepEqual(await ended(p), [true]);
  await p.close();
});

test("it resumes after a speed test, whether that finished, was stopped or failed", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN) });
  const finish: Record<string, () => Promise<unknown>> = {
    stopped: () => p.click("Stop", TEST),
    failed: () => p.tell("engine", { type: "error", message: "it broke" }),
    refused: () => p.tell("engine", { type: "error", message: "no", refusal: { reason: "busy", retryAfter: 60 } }),
  };
  let runs = 0;
  for (const [how, end] of Object.entries(finish)) {
    await p.click(runs++ ? "Run again" : "Start test", TEST);
    assert.equal(await p.text(STATUS), "Paused during the speed test.", `before it was ${how}`);
    assert.equal((await told(p)).at(-1), "pause", `before it was ${how}`);
    await end();
    await p.until((s) => document.querySelector(s)!.textContent === "Watching.", STATUS);
    assert.equal((await told(p)).at(-1), "resume", how);
  }
  assert.equal((await told(p)).join(), "resume,pause,resume,pause,resume,pause,resume");
  assert.deepEqual(await ended(p), [false], "one monitor all along");
  await p.close();
});

test("started during a speed test, it waits for the end of it", async () => {
  const p = await open();
  await p.click("Start test", TEST);
  await p.click("Start watching", ROW);
  assert.equal(await p.text(STATUS), "Paused during the speed test.");
  assert.deepEqual(await told(p), ["pause"]);
  assert.match(await news(p), /^Drop monitor Paused /);
  await p.click("Stop", TEST);
  await p.until((s) => document.querySelector(s)!.textContent === "Watching.", STATUS);
  assert.deepEqual(await told(p), ["pause", "resume"]);
  await p.close();
});

test("a monitor that can't connect says so each time, and keeps the earlier session", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, 10 * MIN, { drops: dropouts(2) })]) } });
  const why = "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
  for (const round of [1, 2]) {
    await p.click("Start watching", ROW);
    assert.equal(await p.text(STATUS), "Watching.", `round ${round}: the old complaint is gone`);
    assert.match(await news(p), /Just started$/, `round ${round}`);
    await p.tell("monitor", { watch: watch(T + round * HOUR, 3 * SEC, { pings: 0 }), failed: true });
    assert.equal(await p.text(STATUS), why, `round ${round}`);
    assert.match(await news(p), /It stopped\. Open this to see why$/, `round ${round}`);
    assert.equal(await has(p, "Start watching"), true, `round ${round}`);
    assert.deepEqual(await starts(p), [T], `round ${round}: saved sessions`);
  }
  assert.deepEqual(await ended(p), [true, true]);
  await p.close();
});

test("a crash keeps what was seen, and it can be started again", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, 5 * MIN, { drops: dropouts(1), since: T + 4 * MIN }) });
  await crash(p);
  assert.equal(await p.text(STATUS), "The monitor stopped unexpectedly.");
  assert.deepEqual(await events(p), ["12:04:00 PM | Dropout | 1 min", "12:01:00 PM | Dropout | 2 s"], "also the one that went on");
  assert.equal(await has(p, "Delete monitor history"), true);
  await p.click("Start watching", ROW);
  // The old session ended without an answer; that says nothing about the new one.
  assert.equal(await p.text(STATUS), "Watching.");
  await p.tell("monitor", { watch: watch(T + HOUR, 9 * SEC) });
  assert.match(await p.text(ROW), /Watched for 9 s: no dropouts/);
  assert.deepEqual(await starts(p), [T + HOUR, T]);
  await p.close();
});

test("after a crash, the old monitor can't push the new session aside", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, 5 * MIN) });
  await crash(p);
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T + HOUR, 9 * SEC) });
  await tellNth(p, 0, watch(T, HOUR + 10 * SEC)); // an error in a worker doesn't end it
  const text = await p.text(ROW);
  await p.close();
  assert.match(text, /Watched for 9 s: /);
});

test("a session that another tab saved meanwhile isn't lost", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, MIN)]) } });
  await p.eval((v) => localStorage.setItem("speedtest.watches", v), watches([watch(T + HOUR, MIN), watch(T, MIN)]));
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T + 2 * HOUR, MIN) });
  const kept = await starts(p);
  await p.close();
  assert.deepEqual(kept, [T + 2 * HOUR, T + HOUR, T]);
});

test("an earlier session can be opened, with its times, while a new one runs", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, HOUR, { drops: [...dropouts(9), spike(T + 20 * MIN, SEC, 300)] })]) } });
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T + 2 * HOUR, MIN) });
  assert.deepEqual(await events(p), []);
  const inner = `${ROW} li details`;
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} > summary`)!.click(), inner);
  await p.until((s) => document.querySelectorAll(s).length === 10, EVENTS);
  assert.equal((await events(p))[0], "12:20:00 PM | Ping up to 300 ms | a moment");
  assert.equal(await p.count(`${inner} svg[role=img]`), 1);
  await p.tell("monitor", { watch: watch(T + 2 * HOUR, 2 * MIN) });
  assert.equal(await p.count(EVENTS), 10, "still open as the new one grows");
  await p.close();
});

test("a quiet session is saved now and then, and always when the page goes away", async () => {
  const p = await open();
  const kept = async () => (await p.saved<Watch[]>("speedtest.watches"))[0]!;
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, 2 * SEC) });
  await p.tell("monitor", { watch: watch(T, 20 * SEC) });
  assert.match(await p.text(ROW), /Watched for 20 s:/, "on screen at once");
  assert.equal((await kept()).end, T + 2 * SEC);
  await p.tell("monitor", { watch: watch(T, 32 * SEC) });
  assert.equal((await kept()).end, T + 32 * SEC, "after 30 seconds");
  await p.tell("monitor", { watch: watch(T, 34 * SEC, { drops: [dropout(T + 32 * SEC, SEC)] }) });
  assert.equal((await kept()).drops.length, 1, "a dropout, at once");
  await p.tell("monitor", { watch: watch(T, 40 * SEC, { drops: [dropout(T + 32 * SEC, SEC)] }) });
  await p.reload();
  assert.equal((await kept()).end, T + 40 * SEC, "the page went away");
  await p.close();
});

test("events that no longer fit are counted after a reload, and the page says so", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, 6 * HOUR, { drops: dropouts(310) }) });
  await p.reload();
  const text = (await p.text(ROW)).replace(/\s+/g, " ");
  assert.match(text, /Watched for 6 h: 310 dropouts \(10 min 20 s in total\)/);
  assert.match(text, /Only the latest 300 of 310 events are listed\. The others were before Jan 15, 2026, 12:11 PM, and are counted above\./);
  await p.close();
});

test("while the site restarts, it says so and doesn't call it a dropout", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN), restarting: true });
  assert.equal(await p.text(STATUS), "This site is restarting. Reconnecting.");
  await p.tell("monitor", { watch: watch(T, 2 * MIN) });
  assert.equal(await p.text(STATUS), "Watching.");
  await p.close();
});

test("deleted sessions stay away when a new one starts", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, 5 * MIN, { drops: dropouts(1) }), watch(T - HOUR, MIN)]) } });
  await p.click("Delete monitor history", ROW);
  assert.deepEqual(await starts(p), []);
  assert.doesNotMatch(await p.text(ROW), /Watched for|Earlier sessions/);
  assert.match(await news(p), /Catches short dropouts that a speed test misses$/);
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T + HOUR, MIN) });
  assert.equal(await has(p, "Delete monitor history"), false, "can be deleted while it runs");
  await p.reload();
  assert.deepEqual(await starts(p), [T + HOUR]);
  assert.doesNotMatch(await p.text(ROW), /Earlier sessions/);
  await p.close();
});

test("deleting the sessions by keyboard doesn't lose the focus", async () => {
  const p = await open({ storage: { "speedtest.watches": watches([watch(T, MIN)]) } });
  await p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} button`)].find((x) => x.textContent === "Delete monitor history")!.focus(), ROW);
  await p.key("Enter");
  assert.deepEqual(await starts(p), [], "the key deletes");
  const lost = await p.eval(() => document.activeElement === document.body);
  await p.close();
  assert.equal(lost, false, "focus is on nothing");
});

test("Enter and Space start and stop it, and focus stays on the button", async () => {
  const p = await open();
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} button`)!.focus(), ROW);
  const focused = () => p.eval(() => document.activeElement!.textContent!.trim());
  for (const [key, code] of [["Enter", "Enter"], [" ", "Space"]] as const) {
    assert.equal(await focused(), "Start watching", `before ${code}`);
    await p.key(key, code);
    assert.equal(await focused(), "Stop watching", `after ${code}`);
    await p.tell("monitor", { watch: watch(T, MIN, { drops: dropouts(9) }) }); // much appears below
    await p.key(key, code);
  }
  assert.equal(await focused(), "Start watching");
  await p.close();
});

test("the list of dropouts stays short or whole as new ones arrive", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, HOUR, { drops: dropouts(8) }) });
  assert.equal(await has(p, "Show all 8"), false);
  await p.tell("monitor", { watch: watch(T, HOUR, { drops: dropouts(9) }) });
  assert.deepEqual((await events(p)).map((e) => e.split(" ")[0]), ["12:09:00", "12:08:00", "12:07:00", "12:06:00", "12:05:00", "12:04:00", "12:03:00", "12:02:00"]);
  await p.click("Show all 9", ROW);
  await p.tell("monitor", { watch: watch(T, HOUR, { drops: dropouts(11) }) });
  assert.equal(await p.count(EVENTS), 11, "still whole");
  assert.match((await events(p))[0]!, /^12:11:00/);
  await p.click("Show latest 8", ROW);
  assert.equal(await p.count(EVENTS), 8);
  assert.equal(await has(p, "Show all 11"), true);
  await p.close();
});

test("the hour that comes twice in autumn is shown twice, with its real length", async () => {
  // New York goes from 2:00 back to 1:00 on 1 November 2026, at 6:00 UTC.
  const from = Date.UTC(2026, 10, 1, 4, 30);
  const drops = [dropout(Date.UTC(2026, 10, 1, 5, 30), 5 * SEC), dropout(Date.UTC(2026, 10, 1, 5, 59, 50), 20 * SEC), dropout(Date.UTC(2026, 10, 1, 6, 30), 7 * SEC)];
  const p = await open({ storage: { "speedtest.watches": watches([watch(from, 3 * HOUR, { drops })]) } }, "America/New_York");
  assert.deepEqual(await events(p), ["1:30:00 AM | Dropout | 7 s", "1:59:50 AM | Dropout | 20 s", "1:30:00 AM | Dropout | 5 s"]);
  assert.match(await p.text(ROW), /Watched for 3 h: 3 dropouts \(32 s in total\)/);
  const ends = await p.eval((s) => [...document.querySelectorAll(`${s} svg[role=img] text`)].map((t) => t.textContent!.replace(/\s/g, " ")), ROW);
  assert.deepEqual(ends, ["12:30:00 AM", "2:30:00 AM"]);
  await p.close();
});

test("only a closed row is read out, when an outage begins and ends", async () => {
  const p = await open();
  const row = () => p.eval(() => document.querySelector<HTMLElement>("#monitor")!.click()).then(() => p.settle());
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN, { since: T + 50 * SEC }) });
  assert.equal(await p.text(SPOKEN), "", "open: the row says it itself");
  await p.tell("monitor", { watch: watch(T, 2 * MIN) });
  await row();
  await p.tell("monitor", { watch: watch(T, 3 * MIN, { since: T + 170 * SEC }) });
  assert.equal(await p.text(SPOKEN), "Drop monitor: No answer right now.");
  await p.tell("monitor", { watch: watch(T, 4 * MIN, { drops: [dropout(T + 170 * SEC, 30 * SEC), spike(T + 210 * SEC, SEC, 300)] }) });
  assert.equal(await p.text(SPOKEN), "Drop monitor: Watching.");
  assert.match(await news(p), /1 dropout and 1 lag spike so far$/);
  await row();
  assert.equal(await p.text(SPOKEN), "", "opened again");
  await p.close();
});

test("charts in rows that were closed at first fit when opened, and when the phone turns", async () => {
  const p = await open({ open: [], width: 375, storage: {
    "speedtest.watches": watches([watch(T, HOUR, { drops: [dropout(T, 2 * SEC), dropout(T + HOUR - 2 * SEC, 2 * SEC)] })]),
    "speedtest.history": history([entry(T + HOUR), entry(T)]),
  } });
  for (const id of ["monitor", "history"]) await p.eval((id) => document.getElementById(id)!.click(), id);
  for (const width of [375, 700, 320]) {
    await p.resize(width);
    for (const [row, marks] of [[ROW, "svg[role=img] g, svg[role=img] rect"], [TESTS, "svg[role=img] circle"]] as const) {
      // Each chart is as wide as its place, with its first mark at the left and its last at the right.
      const fits = (row: string, marks: string) => {
        const svg = document.querySelector(`${row} svg[role=img]`)!.getBoundingClientRect();
        const room = document.querySelector(`${row} svg[role=img]`)!.parentElement!.parentElement!;
        const style = getComputedStyle(room);
        const space = room.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const all = [...document.querySelectorAll(`${row} :is(${marks})`)].map((m) => m.getBoundingClientRect());
        const left = Math.min(...all.map((r) => r.left)) - svg.left;
        const right = svg.right - Math.max(...all.map((r) => r.right));
        const last = svg.right - all.at(-1)!.right;
        return svg.width > 200 && Math.abs(svg.width - space) <= 1 && left >= 0 && left < 60 && right >= -0.5 && right < 20 && last < 20;
      };
      await p.until(fits, row, marks).catch((e) => assert.fail(`${row} at ${width}: ${e.message}`));
    }
    assert.ok(await p.eval(() => document.documentElement.scrollWidth <= innerWidth), `the page scrolls sideways at ${width}`);
  }
  await p.close();
});

test("the trend chart follows tests deleted and put back, also under the pointer", async () => {
  // The newest is the fastest by far, and the 31st doesn't fit.
  const list = Array.from({ length: 31 }, (_, i) => entry(T - i * HOUR, { download: i === 0 ? 900 : i === 30 ? 77 : 100 + i, upload: 10 }));
  const p = await open({ storage: { "speedtest.history": history(list) } });
  const svg = `${TESTS} svg[role=img]`;
  const point = async (end: "first" | "last") => {
    const at = await p.eval((s, end) => {
      const e = document.querySelector(s)!;
      e.scrollIntoView({ block: "center" });
      const all = [...e.querySelectorAll("circle")].map((c) => c.getBoundingClientRect()).sort((a, b) => a.x - b.x);
      const r = end === "first" ? all[0]! : all.at(-1)!;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, svg, end);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
    await p.settle();
  };
  const tip = () => p.eval((s) => (document.querySelector(s)!.nextElementSibling as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "", svg);
  const top = () => p.eval((s) => Math.max(...[...document.querySelectorAll(`${s} text`)].map((t) => Number(t.textContent!.replace(",", ""))).filter(Number.isFinite)), svg);

  await point("last");
  assert.equal(await tip(), "Jan 15, 2026, 12:00 PM 900 Download 10.0 Upload");
  await point("first");
  assert.match(await tip(), / 129 Download 10\.0 Upload$/, "the 30th test is the oldest shown");
  assert.equal(await top(), 1000);
  await p.click("Delete test from Jan 15, 2026, 12:00 PM", TESTS);
  await point("first");
  assert.match(await tip(), / 77\.0 Download 10\.0 Upload$/, "the 31st moves in");
  assert.ok(await top() < 200, "the scale shrinks with the fastest test gone");
  await p.click("Undo", TESTS);
  await point("last");
  assert.match(await tip(), / 900 Download 10\.0 Upload$/, "after undo");
  assert.equal(await top(), 1000, "after undo");
  // Another tab deletes nearly everything while the pointer rests on the newest.
  await p.eval((v) => { localStorage.setItem("speedtest.history", v); dispatchEvent(new StorageEvent("storage", { key: "speedtest.history" })); }, history(list.slice(29)));
  assert.equal(await p.count(`${svg} circle`), 4, "two tests, down and up");
  assert.equal(await tip(), "", "nothing is there any more");
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await p.close();
});

test("a phone that ends the hidden page during an outage loses none of it", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  const now = { watch: watch(T, 10 * MIN, { since: T + 8 * MIN }) };
  await p.tell("monitor", now);
  await p.eval(() => { Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  assert.equal(await p.text(STATUS), "No answer right now.", "here it goes on");
  assert.deepEqual((await p.saved<Watch[]>("speedtest.watches"))[0]!.drops, [dropout(T + 8 * MIN, 2 * MIN)]);
  await p.tell("monitor", { watch: watch(T, 12 * MIN, { drops: [dropout(T + 8 * MIN, 3 * MIN)] }) });
  assert.deepEqual(await events(p), ["12:08:00 PM | Dropout | 3 min"]);
  assert.deepEqual((await p.saved<Watch[]>("speedtest.watches"))[0]!.drops, [dropout(T + 8 * MIN, 3 * MIN)], "once");
  await p.close();
});

test("a site that ends the watch on purpose is said in words, and is no dropout", async () => {
  const p = await open();
  await p.click("Start watching", ROW);
  await p.tell("monitor", { watch: watch(T, MIN) });
  await p.tell("monitor", { watch: watch(T, MIN + SEC), blocked: true });
  assert.match(await p.text(STATUS), /ended the connection on purpose[\s\S]*from your network/);
  assert.deepEqual([await ended(p), await has(p, "Start watching")], [[true], true]);
  const [saved] = await p.saved<Watch[]>("speedtest.watches");
  assert.deepEqual([saved!.end, saved!.drops], [T + MIN + SEC, []]);
  await p.close();
});
