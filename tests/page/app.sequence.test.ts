// The page as things happen twice, out of order, in another tab, or fail halfway.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Watch } from "../../web/drops.ts";
import { type Entry, toHash } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result, watches } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

/** Closes the page even if a check fails, but then reports that check. */
async function on(o: PageOptions, use: (p: Page) => Promise<void>): Promise<void> {
  const p = await b.page(o);
  try {
    await use(p);
  } catch (e) {
    await p.close().catch(() => {});
    throw e;
  }
  await p.close();
}

const METER = "section[aria-label=Test]";
const STATUS = `${METER} > [role=status]`;
const NAME = `${METER} input[list=names]`;
const row = (id: string) => `section[aria-labelledby=${id}]`;
const HIDDEN = "This page was in the background for part of the test, so the result may be low.";
const CROWDED = "Other tests were running on this server, so this may read low.";
const ONE_CONNECTION = "This site's setup put the whole test on one connection, so fast speeds may read low and busy ping high.";
const STEADY = "Fast enough for several 4K streams at once, and it stays responsive when busy.";

const progress = (phase: string, value: number, t: number) => ({ type: "progress", progress: { phase, value, t } });
const done = (more: Parameters<typeof result>[0] = {}) => ({ type: "done", result: result(more) });
const engines = (p: Page) => p.eval(() => (window as any).__workers.engine.map((w: any) => w.ended) as boolean[]);
const started = (p: Page, n: number) => p.until((n) => (window as any).__workers.engine.length === n, n);
const status = (p: Page, text: string) => p.until((s, t) => document.querySelector<HTMLElement>(s)?.innerText === t, STATUS, text);
/** The tests in the list, by download speed, in order. */
const listed = (p: Page) => p.eval(() => [...document.querySelectorAll("[data-at]")].map((a) => a.closest("tr")!.querySelector("td")!.textContent));
/** The names of the saved tests, in order; "" for none. */
const savedNames = async (p: Page) => (await p.saved<string[]>("speedtest.history")).map((t) => t.split("_")[7] ?? "");
const speeds = async (p: Page) => (await p.saved<string[]>("speedtest.history")).map((t) => +t.split("_")[2]!);
const focused = (p: Page) => p.eval(() => document.activeElement!.textContent!.trim());
const address = (p: Page) => p.eval(() => location.pathname + location.search + location.hash);
/** Another tab saves something. A frame shares storage, so the page gets a real event. */
async function otherTab(p: Page, key: string, value: string): Promise<void> {
  await p.eval((key, value) => new Promise<void>((heard) => {
    window.addEventListener("storage", () => setTimeout(heard, 0), { once: true });
    const f = document.body.appendChild(document.createElement("iframe"));
    f.contentWindow!.localStorage.setItem(key, value);
    f.hidden = true;
  }), key, value);
  await p.settle();
}
const old = (hoursAgo: number, download: number, name?: string): Entry => entry(Date.now() - hoursAgo * HOUR, { download }, name);
/** The page's one-second timers tick quickly; the clock is moved with skew. */
const FAST = "{ const every = window.setInterval; window.setInterval = (f, ms, ...a) => every(f, ms === 1000 ? 10 : ms, ...a); }";

test("the keyboard starts and stops a test at once, and focus stays on the button", () => on({}, async (p) => {
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} button`)!.focus(), METER);
  assert.equal(await focused(p), "Start test");
  await p.key("Enter");
  assert.equal(await focused(p), "Stop");
  assert.equal(await p.text(STATUS), "Measuring ping…");
  await p.key("Enter");
  await status(p, "Test stopped.");
  assert.equal(await focused(p), "Run again");
  assert.deepEqual(await engines(p), [true], "one test, and it was ended");
  await p.key("Enter");
  await p.tell("engine", done());
  await status(p, STEADY);
  assert.equal(await focused(p), "Run again");
  assert.deepEqual(await speeds(p), [480], "the stopped test isn't saved");
}));

test("figures of a stopped test don't show in the next one", () => on({}, async (p) => {
  await p.click("Start test");
  await p.tell("engine", progress("ping", 37, 0));
  await p.tell("engine", progress("download", 345, 3000));
  assert.match(await p.text(METER), /345/);
  await p.click("Stop");
  await status(p, "Test stopped.");
  assert.doesNotMatch(await p.text(METER), /345|37/, "after stopping");
  await p.click("Run again");
  assert.equal(await p.text(STATUS), "Measuring ping…");
  assert.doesNotMatch(await p.text(METER), /345|37/, "when starting again");
  await p.tell("engine", progress("upload", 21, 1000));
  assert.equal(await p.text(STATUS), "Testing upload…");
  assert.doesNotMatch(await p.text(METER), /345|37/, "while uploading");
}));

test("after a crash and a refusal, the next test works and clears the message", () => on({}, async (p) => {
  await p.click("Start test");
  await p.tell("engine", progress("download", 200, 3000));
  await p.eval(() => (window as any).__workers.engine.at(-1).onerror(new ErrorEvent("error", { message: "out of memory" })));
  await status(p, "The test couldn't finish (out of memory). Check your connection and try again.");
  await p.click("Run again");
  await p.tell("engine", { type: "error", message: "refused", refusal: { reason: "hourly", retryAfter: 61 } });
  await status(p, "Your network has run a lot of tests recently. You can run another in about 2 minutes.");
  await p.click("Run again");
  assert.equal(await p.text(STATUS), "Measuring ping…");
  await p.tell("engine", done());
  await status(p, STEADY);
  assert.deepEqual(await engines(p), [true, true, true], "every worker is cleaned up");
  assert.deepEqual(await speeds(p), [480], "only the finished test is saved");
}));

test("a saved test opened during a test doesn't replace the new result", () => {
  const before = old(5, 111);
  return on({ path: "/?from=mail", storage: { "speedtest.history": history([before]) } }, async (p) => {
    await p.click("Start test");
    await p.eval(() => document.querySelector<HTMLElement>("[data-at]")!.click());
    await p.until(() => location.hash.startsWith("#r="));
    await p.settle();
    assert.equal(await p.text(STATUS), "Measuring ping…");
    assert.equal(await p.count("#opened"), 0, "nothing opens over a running test");
    await p.tell("engine", done({ download: 222 }));
    await p.until(() => document.querySelectorAll("[data-at]").length === 2);
    assert.match(await p.text(row("results")), /Download\s+222 Mbps/);
    assert.equal(await p.count("#opened"), 0);
    assert.equal(await address(p), "/?from=mail");
  });
});

test("closing a shared result moves focus, and it stays closed after a reload", () =>
  on({ path: `/?from=mail${toHash(old(48, 77))}` }, async (p) => {
    assert.equal(await p.text("#opened"), "Shared result");
    assert.equal(await p.count(NAME), 0, "someone else's result can't be named");
    await p.click("Close this result");
    assert.equal(await focused(p), "Start test");
    assert.equal(await address(p), "/?from=mail");
    await p.reload();
    assert.equal(await p.count("#opened"), 0);
    assert.equal(await p.text(STATUS), "Takes 15 to 30 seconds.");
    assert.equal(await p.saved("speedtest.history"), null, "looking at it doesn't save it");
  }));

test("the browser's Back button returns from a saved test to the one just run", () =>
  on({ storage: { "speedtest.history": history([old(5, 111)]) } }, async (p) => {
    await p.click("Start test");
    await p.tell("engine", done({ download: 222 }));
    await p.until(() => document.querySelectorAll("[data-at]").length === 2);
    await p.eval(() => document.querySelectorAll<HTMLElement>("[data-at]")[1]!.click());
    await p.until(() => document.querySelector("#opened")?.textContent === "Saved result");
    assert.match(await p.text(row("results")), /Download\s+111 Mbps/);
    assert.equal(await p.text(`${METER} > button`), "Test my connection");
    await p.eval(() => window.history.back());
    await p.until(() => !document.querySelector("#opened"));
    assert.match(await p.text(row("results")), /Download\s+222 Mbps/);
    assert.equal(await p.text(`${METER} > button`), "Run again");
  }));

test("a finished test keeps what another tab added and deleted meanwhile", () => {
  const [a, c, d] = [old(5, 111), old(4, 122), old(3, 133)];
  return on({ storage: { "speedtest.history": history([c, a]) } }, async (p) => {
    await p.click("Start test");
    // Without an event, as when the browser hasn't delivered it yet.
    await p.eval((v) => localStorage.setItem("speedtest.history", v), history([d, a]));
    await p.tell("engine", done({ download: 222 }));
    await p.until(() => document.querySelectorAll("[data-at]").length === 3);
    assert.deepEqual(await listed(p), ["222", "133", "111"]);
    assert.deepEqual(await speeds(p), [222, 133, 111]);
  });
});

test("your own test, deleted in another tab while open here, isn't called someone else's", () => {
    const [a, c] = [old(5, 111), old(4, 122)];
    return on({ path: `/${toHash(a)}`, storage: { "speedtest.history": history([c, a]) } }, async (p) => {
      assert.equal(await p.text("#opened"), "Saved result");
      await otherTab(p, "speedtest.history", history([c]));
      assert.deepEqual(await listed(p), ["122"]);
      assert.doesNotMatch(await p.text("main"), /Someone sent you this result/);
    });
  });

test("only a page hidden during the test itself gets the background warning", () => on({}, async (p) => {
  const hide = (hidden: boolean) => p.eval((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  const run = async (n: number, during: () => Promise<unknown>) => {
    await p.click(n === 1 ? "Start test" : "Run again");
    await during();
    await p.skew(1000);
    await p.tell("engine", done());
    await p.until((n) => document.querySelectorAll("[data-at]").length === n, n);
    return (await p.text(METER)).includes(HIDDEN);
  };
  assert.equal(await run(1, async () => { await hide(true); await hide(false); }), true, "hidden for a while");
  assert.equal(await run(2, async () => {}), false, "the next one, in view");
  await hide(true);
  await hide(false);
  assert.equal((await p.text(METER)).includes(HIDDEN), false, "hidden after it finished");
  await hide(true);
  assert.equal(await run(3, () => hide(false)), true, "already hidden when it began");
}));

test("warnings about one test don't stick to the next", () => on({}, async (p) => {
  await p.click("Start test");
  await p.tell("engine", done({ download: 111, crowded: true, shared: true }));
  await status(p, STEADY);
  let text = await p.text(METER);
  assert.ok(text.includes(CROWDED) && text.includes(ONE_CONNECTION), text);
  await p.skew(1000);
  await p.click("Run again");
  await p.tell("engine", done({ download: 222 }));
  await status(p, STEADY);
  text = await p.text(METER);
  assert.ok(!text.includes(CROWDED) && !text.includes(ONE_CONNECTION), text);
  await p.reload();
  assert.deepEqual(await p.eval(() => [...document.querySelectorAll("[data-at]")].map((a) => {
    const tr = a.closest("tr")!;
    return [tr.querySelector("td")!.textContent, /Other tests were running/.test(tr.textContent!)];
  })), [["222", false], ["111", true]]);
}));

const FULL = `{ const set = Storage.prototype.setItem; window.__full = true;
  Storage.prototype.setItem = function (k, v) { if (window.__full && k === "speedtest.history") throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); }; }`;
const UNSAVED = /This browser won't let the page save anything/;

test("tests made while storage is full are saved once there is room", () => on({ before: FULL }, async (p) => {
  await p.click("Start test");
  await p.tell("engine", done({ download: 111 }));
  await status(p, STEADY);
  assert.match(await p.text(row("history")), UNSAVED);
  assert.deepEqual(await listed(p), ["111"]);
  await p.eval(() => void ((window as any).__full = false));
  await p.skew(1000);
  await p.click("Run again");
  await p.tell("engine", done({ download: 222 }));
  await status(p, STEADY);
  assert.deepEqual(await listed(p), ["222", "111"]);
  assert.doesNotMatch(await p.text(row("history")), UNSAVED);
  assert.deepEqual(await speeds(p), [222, 111]);
}));

test("a test that couldn't be saved stays listed when another tab saves something else", () =>
    on({ before: FULL }, async (p) => {
      await p.click("Start test");
      await p.tell("engine", done({ download: 111 }));
      await status(p, STEADY);
      assert.deepEqual(await listed(p), ["111"]);
      await otherTab(p, "speedtest.open", JSON.stringify(["history"]));
      assert.deepEqual(await listed(p), ["111"]);
    }));

/** Finishes the test that runs now, the nth on this page. */
async function finish(p: Page, n: number, download: number): Promise<void> {
  await started(p, n);
  await p.tell("engine", done({ download }));
  await status(p, STEADY);
}

test("repeated tests carry on a name, until the main button stops them", () => on({ before: FAST }, async (p) => {
  await p.click("Start repeating");
  await finish(p, 1, 111);
  await p.fill(NAME, "Kitchen");
  await p.skew(31 * 60_000);
  await finish(p, 2, 122);
  assert.deepEqual(await savedNames(p), ["Kitchen", "Kitchen"]);
  await p.skew(31 * 60_000);
  await started(p, 3);
  await p.click("Stop", METER);
  await status(p, "Test stopped.");
  assert.match(await p.text(row("repeat")), /Start repeating/);
  await p.click("Start repeating");
  await finish(p, 4, 133);
  assert.deepEqual(await savedNames(p), ["", "Kitchen", "Kitchen"], "a new round starts without a name");
}));

test("a new round of repeated tests has no name, even if the last was stopped during a test", () =>
    on({ before: FAST }, async (p) => {
      await p.click("Start repeating");
      await started(p, 1);
      await p.click("Stop repeating");
      await finish(p, 1, 111);
      await p.fill(NAME, "Kitchen");
      await p.skew(HOUR);
      await p.click("Start repeating");
      await finish(p, 2, 122);
      assert.deepEqual(await savedNames(p), ["", "Kitchen"]);
    }));

test("what another tab saved survives a change here: the plan and monitor sessions", () => {
    const watch = (start: number): Watch => ({ start, end: start + 60_000, pings: 30, usual: 12, paused: 0, drops: [] });
    const [theirs, ours] = [Date.now() - 5 * HOUR, Date.now() - HOUR];
    return on({}, async (p) => {
      await otherTab(p, "speedtest.plan", JSON.stringify({ download: 500, upload: 0 }));
      await otherTab(p, "speedtest.watches", watches([watch(theirs)]));
      await p.fill(`${row("results")} label:nth-of-type(2) input`, "50");
      await p.click("Start watching");
      await p.tell("monitor", { watch: watch(ours) });
      const kept = await p.eval(() => localStorage.getItem("speedtest.watches"));
      assert.deepEqual(
        { plan: await p.saved("speedtest.plan"), watches: kept },
        { plan: { download: 500, upload: 50 }, watches: watches([watch(ours), watch(theirs)]) },
      );
    });
  });

test("a closed row's failure is read out each time, and not once the row is open", () => on({ open: ["history"] }, async (p) => {
  const said = () => p.text("main > div > p[role=status]");
  const fail = async (n: number) => {
    await p.eval(() => [...document.querySelectorAll<HTMLElement>("section[aria-labelledby=wifi] button")].find((x) => x.textContent === "I'm there, test it")!.click());
    await started(p, n);
    await p.tell("engine", { type: "error", message: `cut ${n}` });
    await status(p, `The test couldn't finish (cut ${n}). Check your connection and try again.`);
  };
  await fail(1);
  assert.equal(await said(), "Wi-Fi check: The test couldn't finish (cut 1). Check your connection and try again.");
  await p.eval(() => document.querySelector<HTMLElement>("#wifi")!.click());
  await p.settle();
  assert.equal(await said(), "", "opening the row clears it");
  await fail(2);
  assert.equal(await said(), "", "the open row says it itself");
}));

test("on a narrow phone nothing sticks out sideways, before, during and after a test", () =>
  on({ width: 320, storage: { "speedtest.history": history([old(5, 111, "Upstairs bedroom by the window"), old(6, 122, "Desk")]) } }, async (p) => {
    const wide = () => p.eval(() => document.documentElement.scrollWidth);
    assert.equal(await wide(), 320, "before");
    await p.click("Start test");
    await p.tell("engine", progress("download", 1234, 3000));
    assert.equal(await wide(), 320, "during");
    await p.tell("engine", done({ download: 98765, crowded: true, shared: true }));
    await p.until(() => document.querySelectorAll("[data-at]").length === 3);
    assert.equal(await wide(), 320, "after");
    await p.eval(() => document.querySelectorAll<HTMLElement>("[data-at]")[1]!.click());
    await p.until(() => document.querySelector("#opened"));
    assert.equal(await wide(), 320, "with a saved test open");
  }));

test("a long name without spaces doesn't make the page wider than a phone", () =>
    on({ width: 320, storage: { "speedtest.history": history([old(5, 111, "W".repeat(30)), old(6, 122, "Desk")]) } }, async (p) => {
      assert.equal(await p.eval(() => document.documentElement.scrollWidth), 320);
    }));
