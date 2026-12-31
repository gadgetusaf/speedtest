// The result, chart, sharing, naming and plan when things happen twice, out of
// order, at once, or fail halfway.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { toHash } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const METER = "section[aria-label=Test]";
const NAME = `${METER} input[list=names]`;
const LINK = `${METER} input[aria-label="Link to this result"]`;
const CHART = "section[aria-labelledby=over-time]";
const PLOT = `${CHART} svg[role=img]`;
const RESULTS = "section[aria-labelledby=results]";
const MEANS = "section[aria-labelledby=diagnosis]";
const plan = (n: 1 | 2) => `${RESULTS} label:nth-of-type(${n}) input`;
const AT = Date.UTC(2026, 4, 6, 12);

/** The status line, then what sharing says (if a result is shown). */
const says = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} [role=status]`)].map((e) => e.innerText), METER);
const button = (p: Page) => p.text(`${METER} button`);
/** What the big number is, the number and its unit. */
const gauge = (p: Page) => p.eval((s) => [...document.querySelectorAll(`${s} svg text`)].slice(-3).map((e) => e.textContent!), METER);
const start = async (p: Page) => p.click(await button(p), METER);
const progress = (p: Page, phase: string, value: number, t: number) => p.tell("engine", { type: "progress", progress: { phase, value, t } });
const finish = (p: Page, more = {}) => p.tell("engine", { type: "done", result: result(more) });
const go = async (p: Page, hash: string) => {
  await p.eval((h) => new Promise<void>((ok) => { addEventListener("hashchange", () => ok(), { once: true }); location.hash = h; }), hash);
  await p.settle();
};
const back = async (p: Page) => {
  await p.eval(() => new Promise<void>((ok) => { addEventListener("hashchange", () => ok(), { once: true }); window.history.back(); }));
  await p.settle();
};
/** Another tab of this site saves something; returns when this page has heard. */
const otherTab = async (p: Page, key: string, value: string) => {
  await p.eval((k, v) => new Promise<void>((ok) => {
    addEventListener("storage", () => ok(), { once: true });
    const f = document.body.appendChild(document.createElement("iframe"));
    f.contentWindow!.localStorage.setItem(k, v);
  }), key, value);
  await p.settle();
};
/** The chart's table: second → [download, upload]. */
const table = (p: Page) => p.eval((s) => Object.fromEntries([...document.querySelectorAll(`${s} tbody tr`)].map((r) => {
  const [second, ...cells] = [...r.children].map((c) => c.textContent!);
  return [second, cells];
})) as Record<string, string[]>, CHART);
const reading = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} [role=status] > span`)].map((e) => e.innerText.replace(/\s+/g, " ").trim()).join(" | "), CHART);
const focus = (p: Page, selector: string) => p.eval((s) => document.querySelector<HTMLElement>(s)!.focus(), selector);
const focused = (p: Page, selector: string) => p.eval((s) => document.activeElement === document.querySelector(s), selector);
const press = (p: Page, key: string, times: number) => Promise.all(Array.from({ length: times }, () => p.key(key)));

/** Clipboard and share sheet that answer when told: __answer(null) or __answer("ErrorName"). */
const ASK = `
  const ask = (v) => new Promise((ok, no) => { window.__asked = v; window.__answer = (e) => e ? no(new DOMException("no", e)) : ok(); });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: ask } });
  Object.defineProperty(navigator, "share", { value: ask });`;
const answer = async (p: Page, error: string | null) => { await p.eval((e) => (window as any).__answer(e), error); await p.settle(); };
/** Keeps downloads and long timers in lists instead of starting them. */
const DOWNLOADS = `
  window.__files = []; HTMLAnchorElement.prototype.click = function () { window.__files.push({ name: this.download, href: this.href }); };
  window.__later = []; const soon = window.setTimeout.bind(window);
  window.setTimeout = (f, ms, ...a) => ms > 60000 ? window.__later.push({ f, ms }) : soon(f, ms, ...a);`;

test("the big number follows each phase, and ends on the download", async () => {
  const p = await b.page();
  assert.deepEqual(await gauge(p), ["Ready", "0", "Mbps"], "before");
  await start(p);
  assert.deepEqual(await gauge(p), ["Ping", "–", "ms"], "no ping yet");
  await progress(p, "ping", 14.2, 0);
  assert.deepEqual(await gauge(p), ["Ping", "14", "ms"], "ping");
  await progress(p, "download", 250.4, 3000);
  assert.deepEqual(await gauge(p), ["Download", "250", "Mbps"], "download");
  await progress(p, "upload", 9.26, 3000);
  assert.deepEqual(await gauge(p), ["Upload", "9.3", "Mbps"], "upload");
  await finish(p, { download: 300, upload: 10 });
  assert.deepEqual(await gauge(p), ["Download", "300", "Mbps"], "done");
  await p.close();
});

test("a test that fails while uploading leaves no result, and the next one works", async () => {
  const p = await b.page();
  await start(p);
  await progress(p, "download", 250, 3000);
  await progress(p, "upload", 30, 3000);
  await p.tell("engine", { type: "error", message: "Connection lost" });
  assert.deepEqual(await says(p), ["The test couldn't finish (Connection lost). Check your connection and try again."]);
  assert.deepEqual(await gauge(p), ["Ready", "0", "Mbps"]);
  assert.equal(await p.count(NAME), 0, "nothing to name");
  assert.equal(await p.count(MEANS), 0, "nothing to explain");
  assert.equal(await p.saved("speedtest.history"), null);
  assert.equal(await button(p), "Run again");

  await start(p);
  await finish(p);
  assert.equal(await p.count(NAME), 1);
  assert.equal((await p.saved<string[]>("speedtest.history")).length, 1);
  await p.close();
});

test("the chart keeps what a stopped test measured, until the next test starts", async () => {
  const p = await b.page();
  await start(p);
  await progress(p, "download", 80, 2000);
  await progress(p, "download", 120, 3000);
  await p.click("Stop", METER);
  assert.deepEqual(await says(p), ["Test stopped."]);
  const stopped = await table(p);
  assert.deepEqual([stopped[2], stopped[3], stopped[4]], [["80.0", "–"], ["120", "–"], undefined], "and it ends where the test did");
  await start(p);
  for (const [second, cells] of Object.entries(await table(p))) assert.deepEqual(cells, ["–", "–"], `second ${second} of the new test`);
  await p.close();
});

test("a chart value picked with the keys fills in when the running test gets there", async () => {
  const p = await b.page();
  await start(p);
  await focus(p, PLOT);
  await press(p, "ArrowRight", 6);
  assert.equal(await reading(p), "", "nothing measured at 3 s yet");
  await progress(p, "download", 88, 2900);
  assert.equal(await reading(p), "3.0 s | 88.0 Download");
  await progress(p, "upload", 7.5, 3100);
  assert.equal(await reading(p), "3.0 s | 88.0 Download | 7.5 Upload");
  await finish(p);
  assert.equal(await reading(p), "3.0 s | 88.0 Download | 7.5 Upload", "after the test");
  assert.equal(await focused(p, PLOT), true);
  await p.close();
});

test("arrow keys stop at both ends of the chart, and Escape or leaving starts over", async () => {
  const p = await b.page();
  await start(p);
  for (const s of [0.2, 5, 10]) await progress(p, "download", s * 10, s * 1000);
  await focus(p, PLOT);
  await press(p, "ArrowRight", 24);
  assert.equal(await reading(p), "10.0 s | 100 Download", "far past the end");
  await press(p, "ArrowLeft", 1);
  assert.equal(await reading(p), "9.5 s | 100 Download", "one step back from the end");
  await press(p, "ArrowLeft", 24);
  assert.equal(await reading(p), "0.0 s | 2.0 Download", "far past the start");
  await press(p, "ArrowRight", 10);
  assert.equal(await reading(p), "5.0 s | 50.0 Download");
  await p.key("Escape");
  assert.equal(await reading(p), "", "Escape");
  await p.key("ArrowRight");
  assert.equal(await reading(p), "0.5 s | 2.0 Download", "from the start after Escape");
  await p.key("Tab");
  assert.equal(await focused(p, PLOT), false, "Tab leaves the chart");
  assert.equal(await reading(p), "", "Tab");
  await p.close();
});

test("turning the phone during a test keeps the chart readable where it is touched", async () => {
  const p = await b.page({ width: 800 });
  await start(p);
  for (let s = 1; s <= 10; s++) await progress(p, "download", s * 10, s * 1000);
  for (const width of [375, 800]) {
    await p.resize(width);
    // The labels under the chart say where 4 s and 10 s are.
    for (const [label, want] of [["4", "4.0 s | 40.0 Download"], ["10", "10.0 s | 100 Download"]] as const) {
      const at = await p.until((s, label) => {
        const svg = document.querySelector(s)!.getBoundingClientRect();
        if (Math.abs(svg.width - document.querySelector(s)!.parentElement!.clientWidth) > 1) return null;
        const r = [...document.querySelectorAll(`${s} text`)].filter((t) => t.textContent === label).at(-1)!.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: svg.y + 100 };
      }, PLOT, label);
      await p.eval((s, at) => {
        const svg = document.querySelector(s)!;
        svg.dispatchEvent(new PointerEvent("pointermove", { clientX: at.x, clientY: at.y, bubbles: true }));
      }, PLOT, at);
      await p.settle();
      assert.equal(await reading(p), want, `at ${label} s, ${width} px wide`);
      const edges = await p.eval((s) => { const r = document.querySelector(`${s} [role=status]`)!.getBoundingClientRect(); return [r.left >= 0, r.right <= innerWidth]; }, CHART);
      assert.deepEqual(edges, [true, true], `the reading at ${label} s fits in ${width} px`);
    }
  }
  await p.close();
});

test("a copy that ends after another result was opened says nothing about that one", async () => {
  const [one, two] = [toHash(entry(AT)), toHash(entry(AT + HOUR, { download: 77 }))];
  const p = await b.page({ path: `/${one}`, before: ASK });
  await p.click("Copy link", METER);
  assert.equal(await p.eval("window.__asked"), `${b.base}/${one}`);
  await go(p, two);
  await answer(p, "NotAllowedError");
  assert.equal((await says(p))[1], "", "message");
  assert.equal(await p.count(LINK), 0, "link box");

  await p.click("Copy link", METER);
  await answer(p, "NotAllowedError");
  assert.equal((await says(p))[1], "Copy the link below.");
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, LINK), `${b.base}/${two}`);
  await p.click("Copy link", METER);
  await answer(p, null);
  assert.equal((await says(p))[1], "Link copied.", "allowed the second time");
  await p.close();
});

test("cancelling the share sheet is no error; a failure is, until sharing works", async () => {
  const hash = toHash(entry(AT));
  const p = await b.page({ path: `/${hash}`, before: ASK });
  for (const [outcome, message] of [
    ["AbortError", ""],
    ["NotAllowedError", "Sharing didn't work. Try copying the link."],
    [null, ""],
    ["InvalidStateError", ""], // a second tap, while the sheet is on its way
  ] as const) {
    await p.click("Share…", METER);
    assert.deepEqual(await p.eval("window.__asked"), { title: "Speed test result", url: `${b.base}/${hash}` });
    await answer(p, outcome);
    assert.equal((await says(p))[1], message, `after ${outcome ?? "success"}`);
  }
  await p.close();
});

test("an image that can't be made says so, and a second try works", async () => {
  const p = await b.page({
    path: `/${toHash(entry(AT))}`,
    before: `${DOWNLOADS}
      const real = HTMLCanvasElement.prototype.toBlob; let tries = 0;
      HTMLCanvasElement.prototype.toBlob = function (f, ...a) { if (tries++) real.call(this, f, ...a); else f(null); };`,
  });
  await p.click("Save image", METER);
  await p.until((s) => document.querySelectorAll<HTMLElement>(`${s} [role=status]`)[1]!.innerText !== "", METER);
  assert.equal((await says(p))[1], "The image couldn't be created.");
  assert.equal(await p.eval("window.__files.length"), 0, "no broken file");
  await p.click("Save image", METER);
  await p.until("window.__files.length === 1");
  await p.settle();
  assert.equal((await says(p))[1], "Image created. Check your downloads.");
  await p.close();
});

test("a saved image stays available for ten minutes, then its memory is freed", async () => {
  const p = await b.page({ path: `/${toHash(entry(AT))}`, before: DOWNLOADS });
  // Only so that this test can look at the file; the page itself never reads it back.
  await p.send("Page.setBypassCSP", { enabled: true });
  await p.reload();
  await p.click("Save image", METER);
  await p.until("window.__files.length === 1 && window.__later.length === 1");
  const read = () => p.eval(async () => {
    const r = await fetch((window as any).__files[0].href).catch(() => null);
    if (!r) return null;
    const picture = await createImageBitmap(await r.blob());
    return [picture.width, picture.height];
  });
  assert.deepEqual(await read(), [1200, 630], "while the browser may still be asking");
  assert.equal(await p.eval("window.__later[0].ms"), 600_000);
  await p.eval("window.__later[0].f()");
  assert.equal(await read(), null, "afterwards");
  p.errors = p.errors.filter((e) => !/blob:/.test(e)); // the refused fetch above
  await p.close();
});

test("an image is named after the test's own local time, across a clock change", async () => {
  const p = await b.page({ before: DOWNLOADS });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  // Clocks there went from 02:00 to 03:00 on 8 March 2026, at 07:00 UTC.
  const cases = [
    [Date.UTC(2026, 2, 8, 6, 59), "speed-test-2026-03-08-0159.png"],
    [Date.UTC(2026, 2, 8, 7, 1), "speed-test-2026-03-08-0301.png"],
    [Date.UTC(2026, 0, 1, 4, 5), "speed-test-2025-12-31-2305.png"],
  ] as const;
  for (const [i, [at, name]] of cases.entries()) {
    await go(p, toHash(entry(at)));
    await p.click("Save image", METER);
    await p.until((n) => (window as any).__files.length === n, i + 1);
    assert.equal(await p.eval((i) => (window as any).__files[i].name, i), name, new Date(at).toISOString());
  }
  await p.close();
});

test("a half-typed name survives another tab's test, and saving it keeps both tests", async () => {
  const p = await b.page();
  await start(p);
  await finish(p, { download: 200 });
  const [mine] = await p.saved<string[]>("speedtest.history");
  await focus(p, NAME);
  await p.send("Input.insertText", { text: "Kitch" });
  const [other] = JSON.parse(history([entry(AT, { download: 99 }, "Attic")]));
  await otherTab(p, "speedtest.history", JSON.stringify([mine, other]));
  assert.deepEqual(await p.eval(() => [...document.querySelectorAll<HTMLOptionElement>("#names option")].map((o) => o.value)), ["Attic"], "the other tab's name is offered");
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), "Kitch");
  assert.equal(await focused(p, NAME), true);
  await p.send("Input.insertText", { text: "en" });
  await p.key("Enter");
  assert.deepEqual(await p.saved("speedtest.history"), [`${mine}_Kitchen`, other]);
  await p.close();
});

test("after the clock is set back, a name goes to the newest test only", async () => {
  const p = await b.page();
  await start(p);
  await finish(p, { download: 111 });
  await p.fill(NAME, "First");
  await p.skew(-2 * HOUR);
  await start(p);
  await finish(p, { download: 222 });
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), "", "the new test has no name yet");
  await p.fill(NAME, "Second");
  const saved = (await p.saved<string[]>("speedtest.history")).map((s) => s.split("_")).map((s) => [s[2], s[7]]);
  assert.deepEqual(saved.sort(), [["111", "First"], ["222", "Second"]]);
  await p.close();
});

test("a name given while storage is full is saved with the next change that fits", async () => {
  const p = await b.page({
    before: `const set = Storage.prototype.setItem; window.__full = false;
      Storage.prototype.setItem = function (k, v) { if (window.__full) throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); };`,
  });
  const names = async () => (await p.saved<string[]>("speedtest.history")).map((s) => s.split("_")[7]);
  const warned = async () => (await p.text("section[aria-labelledby=history]")).includes("This browser won't let the page save anything");
  await start(p);
  await finish(p);
  await p.eval("window.__full = true");
  await p.fill(NAME, "Garage");
  assert.deepEqual(await names(), [undefined]);
  assert.equal(await warned(), true, "says it isn't saved");
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), "Garage", "still shown");
  await p.eval("window.__full = false");
  await start(p);
  await finish(p);
  assert.deepEqual(await names(), [undefined, "Garage"]);
  assert.equal(await warned(), false, "the warning goes");
  await p.close();
});

test("a plan being typed when the test ends isn't lost, and then counts for that test", async () => {
  const p = await b.page();
  await start(p);
  await p.click("Compare with the plan you pay for", RESULTS);
  await focus(p, plan(1));
  await p.send("Input.insertText", { text: "96" });
  await finish(p, { download: 480 });
  assert.equal(await focused(p, plan(1)), true);
  await p.send("Input.insertText", { text: "0" });
  await p.key("Enter");
  assert.equal(await p.text(`${RESULTS} summary`), "Your plan: 960 Mbps down");
  assert.ok((await p.text(RESULTS)).includes("You got 50% of the download speed you pay for."), await p.text(RESULTS));
  assert.match(await p.text(MEANS), /You got 50% of the download you pay for/);
  await p.fill(plan(2), "40");
  assert.equal(await p.text(`${RESULTS} summary`), "Your plan: 960 Mbps down, 40.0 Mbps up");
  await p.fill(plan(1), "");
  assert.equal(await p.text(`${RESULTS} summary`), "Your plan: 40.0 Mbps up");
  assert.match(await p.text(MEANS), /Nothing to fix\. Your connection is fast, steady and holds up when busy\./);
  assert.deepEqual(await p.saved("speedtest.plan"), { download: 0, upload: 40 });
  await p.close();
});

test("going back and forth between results explains the one on screen, and closing returns to your own", async () => {
  const slow = { median: 512, min: 500, max: 520, jitter: 1, spikes: 0, count: 20 };
  const bad = toHash(entry(AT, { downloadPing: null, uploadPing: slow }));
  const unknown = toHash(entry(AT + HOUR, { downloadPing: null, uploadPing: null }));
  const p = await b.page({ storage: { "speedtest.plan": { download: 960, upload: 0 } } });
  const grade = async () => (await p.eval((s) => document.querySelector<HTMLElement>(`${s} h3`)!.parentElement!.innerText, MEANS)).split(/\s*\n\s*/).slice(1, 3).join(" | ");
  const own = "A | +13 ms while uploading";
  const none = "Not graded: ping couldn't be measured while the connection was busy.";
  await start(p);
  await finish(p);
  assert.equal(await grade(), own, "own");
  await go(p, bad);
  assert.equal(await grade(), "F | +500 ms while uploading", "first link");
  await go(p, unknown);
  assert.equal(await grade(), none, "second link");
  assert.doesNotMatch(await p.text(MEANS), /you pay for/, "someone else's result isn't held against this plan");
  await back(p);
  assert.equal(await grade(), "F | +500 ms while uploading", "back");
  await p.click("Close this result");
  assert.equal(await grade(), own, "closed");
  assert.match(await p.text(MEANS), /You got 50% of the download you pay for/);
  assert.equal(await focused(p, `${METER} button`), true, "focus moves to the test button");
  await p.reload();
  assert.equal(await p.count(MEANS), 0, "a closed link stays closed after a reload");
  await p.close();
});

test("a plan speed the page can't keep isn't shown as your plan", async () => {
  const p = await b.page();
  try {
    const shown: string[][] = [];
    for (const value of ["-5", "2000000"]) {
      await p.fill(plan(1), value);
      assert.deepEqual(await p.saved("speedtest.plan"), { download: 0, upload: 0 }, value);
      shown.push([value, await p.text(`${RESULTS} summary`)]);
      assert.match(await p.eval((s) => document.querySelector(s)!.textContent!, `${RESULTS} #plan-wrong`), /^Enter a speed from 0\.01 to 1,000,000 Mbps/, value);
    }
    assert.deepEqual(shown, [["-5", "Compare with the plan you pay for"], ["2000000", "Compare with the plan you pay for"]]);
  } finally {
    await p.close();
  }
});

test("a plan entered in two tabs keeps both speeds", async () => {
  const p = await b.page();
  try {
    await otherTab(p, "speedtest.plan", JSON.stringify({ download: 500, upload: 0 }));
    await p.fill(plan(2), "40");
    assert.deepEqual(await p.saved("speedtest.plan"), { download: 500, upload: 40 });
  } finally {
    await p.close();
  }
});
