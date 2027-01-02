// Damaged, forged, extreme and blocked input for a result on the page: its
// diagnosis, gauge, chart, sharing, name and plan.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Latency } from "../../engine/types.ts";
import { speed } from "../../web/format.ts";
import { encode, type Entry, toHash } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const AT = Date.UTC(2026, 5, 15, 12);
const TEST = "section[aria-label=Test]";
const MEANS = "section[aria-labelledby=diagnosis]";
const CHART = "section[aria-labelledby=over-time]";
const RESULTS = "section[aria-labelledby=results]";
const NAME = `${TEST} input[list=names]`;
const LINK = 'input[aria-label="Link to this result"]';
const PLAN = `${RESULTS} input[type=number]`;
const BROKEN = "That link doesn't contain a readable result. It may have been cut off.";
const NOT_SAVING = "This browser won't let the page save anything, so these will be gone when you close it.";

/** The same numbers on every run. */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    next,
    whole: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!,
    /** Spread evenly over the powers of ten, with two decimals as in a link. */
    wide: (from: number, to: number) => +(from * (to / from) ** next()).toFixed(2),
  };
}
const steady = (median: number, more: Partial<Latency> = {}): Latency => ({ median, min: median, max: median, jitter: 0, spikes: 0, count: 20, ...more });

/** Opens each address in turn, as a clicked link does, and reads the page after each. */
const visit = <T>(p: Page, hashes: string[], read: () => T): Promise<T[]> =>
  p.eval(`(async () => {
    const all = [];
    for (const h of ${JSON.stringify(hashes)}) {
      history.replaceState(null, "", h);
      dispatchEvent(new HashChangeEvent("hashchange"));
      await new Promise((r) => setTimeout(r, 0));
      all.push((${read})());
    }
    return all;
  })()`);
const start = (p: Page) => p.click("Start test", TEST);
/** Many live readings at once. */
const readings = (p: Page, phase: "download" | "upload", points: { t: number; value: number }[]) =>
  p.eval((phase, points) => {
    const w = (window as any).__workers.engine.at(-1);
    for (const q of points) w.tell({ type: "progress", progress: { phase, ...q } });
    return new Promise((r) => setTimeout(r, 0));
  }, phase, points);
const status = (p: Page) => p.text(`${TEST} [role=status]`);
const shareSays = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLElement>(`${s} [role=status]`)].at(-1)!.innerText, TEST);
const planLine = (p: Page) => p.text(`${RESULTS} details summary`);

test("the most extreme results a link can hold still read as plain numbers", async () => {
  const p = await b.page({ open: [] });
  const r = seeded(1);
  const SPEEDS = [0, 0.01, 0.99, 1, 99.95, 999_999.99, 1_000_000];
  const ping = (): Latency => {
    const [min, median, max] = [0, 1, 2].map(() => r.pick([0, 0.01, 9.95, r.wide(0.01, 100_000), 100_000])).sort((x, y) => x - y) as [number, number, number];
    const count = r.pick([1, 20, 100_000]);
    return { median, min, max, jitter: r.pick([0, 100_000]), spikes: r.pick([0, 1, count]), count };
  };
  const all = Array.from({ length: 80 }, () => entry(AT, {
    download: r.pick(SPEEDS), upload: r.pick(SPEEDS), ping: ping(), downloadPing: r.pick([null, ping()]), uploadPing: r.pick([null, ping()]),
  }));
  const seen = await visit(p, all.map(toHash), () => {
    const list = (title: string) => [...[...document.querySelectorAll("h3")].find((h) => h.textContent === title)!.parentElement!.querySelectorAll<HTMLElement>("li")].map((l) => l.innerText.split("\n").filter((x) => x.trim()));
    return {
      text: document.querySelector<HTMLElement>("main")!.innerText,
      big: [...document.querySelectorAll("section[aria-label=Test] svg text")].map((t) => t.textContent).slice(-3),
      values: [...document.querySelectorAll<HTMLElement>("section[aria-labelledby=results] dl > div")].slice(0, 2).map((d) => d.querySelector("dd")!.innerText),
      ratings: list("Good enough for…"), advice: list("What to try"),
    };
  });
  seen.forEach((s, i) => {
    const { download, upload } = all[i]!.result;
    const which = toHash(all[i]!);
    assert.doesNotMatch(s.text, /NaN|Infinity|undefined|\[object|\bnull\b|[-−]\d+(\.\d+)? (ms|Mbps)/, which);
    assert.deepEqual(s.big, ["Download", speed(download), "Mbps"], which);
    assert.deepEqual(s.values, [`${speed(download)} Mbps`, `${speed(upload)} Mbps`], which);
    assert.deepEqual(s.ratings.map((x) => [x[0], x.length]), [["Streaming", 3], ["Video calls", 3], ["Online games", 3]], which);
    assert.ok(s.advice.length <= 3 && s.advice.every((a) => a.length === 2), `${which}: ${JSON.stringify(s.advice)}`);
  });
  await p.close();
});

test("the grade always follows the limits printed under it", async () => {
  const p = await b.page({ open: [] });
  const r = seeded(2);
  const cases = [0, 4, 5, 29, 30, 59, 60, 199, 200, 399, 400, 99_000].flatMap((added) => [[10, 10 + added, 10], [10, 10, 10 + added]])
    .concat(Array.from({ length: 50 }, () => [r.whole(0, 500), r.whole(0, 1500), r.whole(0, 1500)])) as [number, number, number][];
  const seen = await visit(p, cases.map(([idle, down, up]) => toHash(entry(AT, { ping: steady(idle), downloadPing: steady(down), uploadPing: steady(up) }))), () =>
    [...document.querySelectorAll("h3")].find((h) => h.textContent === "Busy-ping grade")!.nextElementSibling!.textContent!);
  await p.click("How this is worked out", MEANS);
  assert.match(await p.text(MEANS), /whichever is worse: A\+ under 5, A under 30, B under 60, C under 200, D under 400, F from 400 ms\./);
  cases.forEach(([idle, down, up], i) => {
    const added = Math.max(down, up) - idle;
    const want = added < 5 ? "A+" : added < 30 ? "A" : added < 60 ? "B" : added < 200 ? "C" : added < 400 ? "D" : "F";
    assert.equal(seen[i], want, `idle ${idle}, downloading ${down}, uploading ${up}`);
  });
  await p.close();
});

test("ratings follow the printed rules for any speed and delay", async () => {
  const p = await b.page({ open: [] });
  const r = seeded(3);
  const LIMITS = [50, 150, 300]; // "under" and "up to" meet there
  const delay = () => { for (;;) { const v = r.wide(1, 900); if (!LIMITS.includes(v)) return v; } };
  const cases = Array.from({ length: 80 }, () => ({
    d: r.pick([2.99, 3, 3.99, 4, 4.99, 5, 14.99, 15, r.wide(0.1, 5000)]), u: r.pick([0.99, 1, 3.99, 4, r.wide(0.1, 5000)]),
    idle: delay(), down: r.pick([null, delay()]), up: r.pick([null, delay()]),
  }));
  const seen = await visit(p, cases.map((c) => toHash(entry(AT, {
    download: c.d, upload: c.u, ping: steady(c.idle), downloadPing: c.down && steady(c.down), uploadPing: c.up && steady(c.up),
  }))), () => [...[...document.querySelectorAll("h3")].find((h) => h.textContent === "Good enough for…")!.nextElementSibling!.children].map((l) => l.children[1]!.textContent!.trim()));
  cases.forEach((c, i) => {
    const ping = Math.max(c.idle, c.down ?? 0, c.up ?? 0);
    const [streaming, calls, games] = seen[i]!;
    const which = JSON.stringify(c);
    assert.equal(streaming, c.d >= 15 ? "Good" : c.d >= 5 ? "Fair" : "Poor", `streaming ${which}`);
    assert.equal(games, c.d < 3 || c.u < 1 || ping > 150 ? "Poor" : ping > 50 ? "Fair" : "Good", `games ${which}`);
    if (ping > 300) assert.equal(calls, "Poor", `calls ${which}`);
    else assert.equal(calls === "Good", c.d >= 4 && c.u >= 4 && ping < 150, `calls ${which}: ${calls}`);
  });
  await p.close();
});

test("ping that is missing, or lower when busy, isn't made into a delay", async () => {
  const p = await b.page({ open: [] });
  const read = () => {
    const h = [...document.querySelectorAll("h3")].find((h) => h.textContent === "Busy-ping grade")!;
    return [...h.parentElement!.querySelectorAll<HTMLElement>("p")].map((x) => x.innerText.trim());
  };
  const [lower, missing, half] = await visit(p, [
    entry(AT, { ping: steady(40), downloadPing: steady(30), uploadPing: steady(25) }),
    entry(AT, { ping: steady(40), downloadPing: null, uploadPing: null }),
    entry(AT, { ping: steady(40), downloadPing: null, uploadPing: steady(100) }),
  ].map(toHash), read);
  const note = "How much slower everything responds while the connection is working hard.";
  assert.deepEqual(lower, ["A+", "No delay added", note]);
  assert.deepEqual(missing, ["Not graded: ping couldn't be measured while the connection was busy."]);
  assert.deepEqual(half, ["C", "+60 ms while uploading", note]);
  await p.close();
});

test("the gauge never runs backwards or past its end", async () => {
  const p = await b.page({ open: [] });
  const r = seeded(4);
  const speeds = [0, 0.01, 5, 10, 50, 100, 250, 500, 1000, 2499.99, 2500, 2500.01, 1_000_000, ...Array.from({ length: 50 }, () => r.wide(0.01, 1_000_000))].sort((x, y) => x - y);
  // Upload runs the other way, so that a mix-up of the two rings shows.
  const seen = await visit(p, speeds.map((download, i) => toHash(entry(AT, { download, upload: speeds.at(-1 - i)! }))), () =>
    [...document.querySelectorAll("section[aria-label=Test] svg path[pathLength]")].map((e) => ({ filled: 100 - Number(e.getAttribute("stroke-dashoffset")), seen: e.getAttribute("opacity") === "1" })));
  for (const [ring, order] of [[0, seen], [1, seen.toReversed()]] as const) {
    const before = { usual: 0, fast: 0 };
    order.forEach((s, i) => {
      const { filled, seen } = s[ring]!;
      // The faster of the two picks the dial for both.
      const dial = Math.max(speeds[i]!, speeds.at(-1 - i)!) > 2500 ? "fast" : "usual";
      const which = `ring ${ring} at ${speeds[i]} Mbps on the ${dial} dial: ${filled}`;
      assert.ok(filled >= before[dial] && filled <= 100, which);
      before[dial] = filled;
      assert.equal(seen, speeds[i]! > 0, `${which}, visible`);
      assert.equal(filled === 100, speeds[i]! >= (dial === "fast" ? 10_000 : 2500), `${which}, full`);
    });
  }
  await p.close();
});

test("the chart stays in its frame and its table true, whatever readings arrive", async () => {
  const p = await b.page({ open: [] });
  for (let seed = 10; seed < 16; seed++) {
    const r = seeded(seed);
    // Uneven gaps, some long enough to leave seconds empty, and some past the end.
    const make = () => {
      const points: { t: number; value: number }[] = [];
      for (let t = r.whole(1, 900); t < 12_000; t += r.pick([37, 211, 1703])) points.push({ t, value: r.pick([0, 0.01, r.wide(0.01, 100_000)]) });
      return points;
    };
    const [down, up] = [make(), make()];
    await p.click(seed === 10 ? "Start test" : "Run again", TEST);
    await readings(p, "download", down);
    await readings(p, "upload", up);
    const { paths, width, rows } = await p.eval((s) => {
      const chart = document.querySelector(s)!;
      const svg = chart.querySelector("svg")!;
      return {
        width: svg.clientWidth,
        paths: [...svg.querySelectorAll("path")].map((e) => e.getAttribute("d")!),
        rows: [...chart.querySelectorAll("tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent!.trim())),
      };
    }, CHART);
    assert.equal(paths.length, 4, `seed ${seed}`);
    for (const d of paths) for (const at of d.replace(/Z$/, "").split(/[ML]/).slice(1)) {
      const [x, y] = at.split(" ").map(Number) as [number, number];
      assert.ok(x >= 45.9 && x <= width - 9.9 && y >= 11.9 && y <= 194.1, `seed ${seed}: ${at} is outside a chart ${width} wide`);
    }
    const nearest = (points: typeof down, s: number) => {
      const best = points.toSorted((x, y) => Math.abs(x.t - s * 1000) - Math.abs(y.t - s * 1000))[0]!;
      return Math.abs(best.t - s * 1000) <= 500 ? speed(best.value) : "–";
    };
    // A test that takes longer than planned makes the chart longer.
    const seconds = Math.max(10, Math.ceil((Math.max(...[...down, ...up].map((v) => v.t)) / 1000) - 0.25));
    assert.deepEqual(rows, Array.from({ length: seconds }, (_, i) => [`${i + 1}`, nearest(down, i + 1), nearest(up, i + 1)]), `seed ${seed}`);
    await p.click("Stop", TEST);
  }
  await p.close();
});

test("the chart's scale covers the tallest reading without repeating a label", async () => {
  const p = await b.page({ open: [] });
  await start(p);
  const r = seeded(5);
  const tops = [0.05, 0.3, 1, 9_999, 10_000, 10_001, 12_500, 40_001, 1_000_000, ...Array.from({ length: 40 }, () => r.wide(0.05, 1_000_000))].sort((x, y) => x - y);
  for (const [i, top] of tops.entries()) {
    await readings(p, "download", [{ t: 100 + i * 100, value: top }]);
    const labels = await p.eval((s) => [...document.querySelectorAll(`${s} svg text[dy="4"]`)].map((t) => t.textContent!), CHART);
    const values = labels.map((l) => Number(l.replace(/[,K]/g, "")) * (l.endsWith("K") ? 1000 : 1));
    const which = `${top} Mbps: ${labels.join(" | ")}`;
    assert.equal(values[0], 0, which);
    assert.ok(values.length >= 4 && values.length <= 6, which);
    assert.ok(values.every((v, k) => k === 0 || v > values[k - 1]!), which);
    assert.ok(values.at(-1)! >= top * 0.999 && values.at(-1)! <= top * 2, which);
  }
  await p.close();
});

test("reading the chart by key or pointer can't leave its ten seconds", async () => {
  const p = await b.page({ open: [] });
  await start(p);
  const tip = () => p.text(`${CHART} [role=status]`).then((t) => t.split(/\s+/).filter(Boolean).join(" "));
  await p.eval((s) => document.querySelector<SVGElement>(`${s} svg`)!.focus(), CHART);
  await p.key("ArrowRight");
  assert.equal(await tip(), "", "nothing measured yet, so nothing to read");
  await readings(p, "download", [{ t: 100, value: 11 }, { t: 5000, value: 22 }, { t: 9900, value: 33 }]);
  for (let i = 0; i < 24; i++) await p.key("ArrowRight");
  assert.equal(await tip(), "10.0 s 33.0 Download");
  for (let i = 0; i < 24; i++) await p.key("ArrowLeft");
  assert.equal(await tip(), "0.0 s 11.0 Download");
  await p.key("Escape");
  assert.equal(await tip(), "");
  const box = await p.eval((s) => { const e = document.querySelector(`${s} svg`)!; e.scrollIntoView({ block: "center" }); const { left, right, top } = e.getBoundingClientRect(); return { left, right, top }; }, CHART);
  // The first and last pixels are outside the axes.
  for (const [x, want] of [[box.right - 2, "10.0 s 33.0 Download"], [box.left + 2, "0.0 s 11.0 Download"]] as const) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: box.top + 100 });
    await p.settle();
    assert.equal(await tip(), want, `pointer at ${x}`);
  }
  await p.close();
});

test("a hostile name is kept as plain text, and stays out of the link", async () => {
  const e = entry(AT);
  const p = await b.page({
    open: ["history"],
    path: `/${toHash(e)}`, storage: { "speedtest.history": history([e]) },
    before: 'Object.defineProperty(navigator, "clipboard", { value: undefined });',
  });
  const names: [string, string][] = [
    ["<img src=x onerror=__hit=1>", "<img src=x onerror=__hit=1>"],
    ['"><script>__hit=1</script>', '"><script>__hit=1</script>'],
    ["  Attic \t  desk ", "Attic desk"],
    ["a\ud800b", "a\ufffdb"],
    ["🏠".repeat(40), "🏠".repeat(30)],
    ["x".repeat(100_000), "x".repeat(30)],
    ["50%_off, 100%25", "50%_off, 100%25"],
    ["__proto__", "__proto__"],
    ["\u202eneb", "\u202eneb"],
  ];
  for (const [typed, want] of names) {
    const which = JSON.stringify(typed.slice(0, 50));
    await p.fill(NAME, typed);
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), want, `${which} in the field`);
    await p.reload();
    assert.deepEqual(await p.eval((s) => [
      document.querySelector<HTMLInputElement>(s)!.value, ...[...document.querySelectorAll<HTMLOptionElement>("#names option")].map((o) => o.value),
    ], NAME), [want, want], `${which} after a reload, in the field and as a suggestion`);
    await p.click("Copy link", TEST);
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, LINK), `${b.base}/${toHash(e)}`, `${which} and the link`);
  }
  assert.deepEqual(await p.eval(() => [typeof (window as any).__hit, document.querySelectorAll("main img, main script").length]), ["undefined", 0]);
  await p.close();
});

test("with storage blocked, a test, its name and the plan work until the page closes", async () => {
  const p = await b.page({ open: ["history"], before: 'Object.defineProperty(window, "localStorage", { get() { throw new DOMException("denied", "SecurityError"); } });' });
  assert.equal(await planLine(p), "Compare with the plan you pay for");
  await start(p);
  await p.tell("engine", { type: "done", result: result({ download: 480, upload: 41 }) });
  await p.until((s) => document.querySelector(s), NAME);
  await p.fill(NAME, " Attic ");
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), "Attic");
  await p.fill(PLAN, "600");
  assert.equal(await planLine(p), "Your plan: 600 Mbps down");
  const text = await p.text("main");
  assert.ok(text.includes("You got 80% of the download speed you pay for."), text);
  assert.ok(text.includes(NOT_SAVING), text);
  await p.close();
});

test("with storage full, changes show, are said to be unsaved, and leave the saved data whole", async () => {
  const mine = [entry(AT, {}, "Desk"), entry(AT - 1000, { download: 100 }, "Attic")];
  const p = await b.page({
    open: ["history"],
    path: `/${toHash(mine[0]!)}`, storage: { "speedtest.history": history(mine), "speedtest.plan": { download: 500, upload: 0 } },
    before: 'Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };',
  });
  const now = async () => [await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, NAME), await planLine(p), (await p.text("main")).includes(NOT_SAVING)];
  assert.deepEqual(await now(), ["Desk", "Your plan: 500 Mbps down", false]);
  await p.fill(NAME, "Loft");
  await p.fill(PLAN, "960");
  assert.deepEqual(await now(), ["Loft", "Your plan: 960 Mbps down", true]);
  await p.fill(NAME, "Hall"); // the page's own copy counts now, not the stale saved one
  assert.equal((await now())[0], "Hall");
  await p.reload();
  assert.deepEqual(await now(), ["Desk", "Your plan: 500 Mbps down", false]);
  assert.deepEqual(await p.saved("speedtest.history"), mine.map((e) => encode(e, true)));
  await p.close();
});

test("a broken link is explained, and starting a test gets rid of it", async () => {
  const good = toHash(entry(AT));
  const p = await b.page({ open: [], path: `/${good.slice(0, -4)}` });
  const read = () => ({
    status: document.querySelector<HTMLElement>("section[aria-label=Test] [role=status]")!.innerText,
    buttons: [...document.querySelectorAll<HTMLElement>("section[aria-label=Test] button")].map((x) => x.innerText),
    headings: [...document.querySelectorAll("h2")].slice(0, 2).map((h) => h.textContent),
    download: document.querySelector<HTMLElement>("section[aria-labelledby=results] dd")!.innerText,
    made: document.querySelectorAll("main img, main script").length,
  });
  const want = { status: BROKEN, buttons: ["Start test"], headings: ["All the numbers", "Speed over time (Mbps)"], download: "–", made: 0 };
  assert.deepEqual(await p.eval(read), want, "opened with a cut-off link");
  const broken = ["#r=", "#r=<img src=x onerror=alert(1)>", `${good}_Kitchen`, `${good}%20`, good.replace("_480_", "_1e5_"), good.replace("_480_", "_-480_"), good.replace("_480_", "_1000001_"), good.replace("#r=1_", "#r=2_"), `#r=${"9".repeat(200_000)}`];
  for (const h of broken) {
    assert.notEqual(h, good);
    // A good one between, so that nothing of it may stay behind.
    const [fine, bad] = await visit(p, [good, h], read);
    assert.equal(fine!.download, "480 Mbps", `before ${h.slice(0, 80)}`);
    assert.deepEqual(bad, want, h.slice(0, 80));
  }
  await start(p);
  assert.equal(await p.eval(() => location.href), `${b.base}/`);
  await p.click("Stop", TEST);
  assert.equal(await status(p), "Test stopped.");
  await p.close();
});

test("a link forged to match the time of a saved test isn't passed off as that test", async () => {
  const mine = entry(AT, { download: 480 });
  const forged = entry(AT, { download: 3 });
  const p = await b.page({ open: [], path: `/${toHash(forged)}`, storage: { "speedtest.history": history([mine]) } });
  const heading = await p.text("#opened");
  const download = await p.text(`${RESULTS} dd`);
  await p.close();
  // Showing the true numbers would be fine too.
  assert.notDeepEqual([heading, download], ["Saved result", "3.0 Mbps"]);
});

test("where copying is blocked, the link shown is always the result on screen", async () => {
  const [one, two] = [entry(AT, { download: 111 }), entry(AT + 1000, { download: 222, uploadPing: null })];
  const p = await b.page({ open: [], path: `/?from=<b>mail</b>${toHash(one)}`, before: 'Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new DOMException("no", "NotAllowedError")) } });' });
  for (const e of [one, two]) {
    await visit(p, [toHash(e)], () => 0);
    assert.equal(await p.count(LINK), 0, "not before it is asked for");
    assert.equal(await shareSays(p), "");
    await p.click("Copy link", TEST);
    await p.until((s) => document.querySelector(s), LINK);
    assert.equal(await shareSays(p), "Copy the link below.");
    // Focus selects all of it, ready to copy; the visitor's own query stays out.
    assert.equal(await p.eval((s) => {
      const i = document.querySelector<HTMLInputElement>(s)!;
      i.focus();
      return i.value.slice(i.selectionStart!, i.selectionEnd!);
    }, LINK), `${b.base}/${toHash(e)}`);
  }
  await p.close();
});

test("a share that fails is explained, and one the visitor cancels isn't", async () => {
  const e = entry(AT, {}, "Secret room");
  const p = await b.page({
    open: ["history"],
    path: `/${toHash(e)}`, storage: { "speedtest.history": history([e]) },
    before: `window.__shared = []; window.__fail = "NotAllowedError";
      Object.defineProperty(navigator, "share", { value: async (d) => { window.__shared.push(d); if (window.__fail) throw new DOMException("x", window.__fail); } });`,
  });
  await p.click("Share…", TEST);
  assert.equal(await shareSays(p), "Sharing didn't work. Try copying the link.");
  await p.eval(() => void ((window as any).__fail = ""));
  await p.click("Share…", TEST);
  assert.equal(await shareSays(p), "", "the old error is gone");
  await p.eval(() => void ((window as any).__fail = "AbortError"));
  await p.click("Share…", TEST);
  assert.equal(await shareSays(p), "", "cancelling isn't an error");
  assert.deepEqual(await p.eval(() => (window as any).__shared), Array(3).fill({ title: "Speed test result", url: `${b.base}/${toHash(e)}` }));
  await p.close();
});

test("an image that can't be made is explained, and the earliest and latest times give safe file names", async () => {
  const LAST = 36 ** 9 - 1; // the latest a link can hold
  const p = await b.page({
    open: ["history"],
    before: `window.__files = []; window.__noImage = true;
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (this.download) window.__files.push(this.download); else click.call(this); };
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, ...rest) { if (window.__noImage) done(null); else toBlob.call(this, done, ...rest); };`,
  });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
  const save = async (at: number) => {
    await visit(p, [toHash(entry(at))], () => 0);
    await p.click("Save image", TEST);
    return p.until((s) => [...document.querySelectorAll<HTMLElement>(`${s} [role=status]`)].at(-1)!.innerText, TEST);
  };
  assert.equal(await save(AT), "The image couldn't be created.");
  assert.deepEqual(await p.eval(() => (window as any).__files), []);
  await p.eval(() => void ((window as any).__noImage = false));
  for (const at of [0, Date.UTC(2026, 11, 31, 20), LAST]) assert.equal(await save(at), "Image created. Check your downloads.", `${at}`);
  assert.deepEqual(await p.eval(() => (window as any).__files), [
    "speed-test-1970-01-01-0530.png", // India is 5.5 hours ahead of UTC
    "speed-test-2027-01-01-0130.png",
    `speed-test-${new Date(LAST + 5.5 * 3_600_000).toISOString().slice(0, 16).replace("T", "-").replace(":", "")}.png`,
  ]);
  await p.close();
});

test("a half-damaged plan keeps its good half, and junk typed over it clears only that", async () => {
  const p = await b.page({ open: [], storage: { "speedtest.plan": { download: "<b>500</b>", upload: 100, extra: [1] } } });
  const now = async () => [await planLine(p), ...await p.eval((s) => [...document.querySelectorAll<HTMLInputElement>(s)].map((i) => i.value), PLAN)];
  assert.deepEqual(await now(), ["Your plan: 100 Mbps up", "", "100"]);
  for (const [typed, line, saved] of [
    ["1e3", "Your plan: 1,000 Mbps down, 100 Mbps up", 1000],
    ["1e999", "Your plan: 100 Mbps up", 0],
    ["0.5", "Your plan: 0.50 Mbps down, 100 Mbps up", 0.5],
    ["12abc", "Your plan: 100 Mbps up", 0],
    ["1000000", "Your plan: 1,000,000 Mbps down, 100 Mbps up", 1_000_000],
    ["0", "Your plan: 100 Mbps up", 0],
  ] as const) {
    await p.fill(PLAN, typed);
    assert.equal(await planLine(p), line, typed);
    assert.deepEqual(await p.saved("speedtest.plan"), { download: saved, upload: 100 }, typed);
  }
  await p.close();
});

test("a plan outside the allowed range isn't shown as the visitor's plan", async () => {
  const p = await b.page({ open: [] });
  const wrong: string[] = [];
  for (const typed of ["-5", "-0.01", "1000001", "1e300"]) {
    await p.fill(PLAN, typed);
    const shown = await planLine(p);
    await p.reload();
    const kept = await planLine(p);
    if (shown !== kept) wrong.push(`${typed}: "${shown}", but "${kept}" after a reload`);
  }
  await p.close();
  assert.deepEqual(wrong, []);
});
