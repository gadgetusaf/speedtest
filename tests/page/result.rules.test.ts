// What the page promises about one result: the gauge, the chart, what the result
// means, its name, the plan, and sharing it. Both sides of every limit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Latency, Result } from "../../engine/types.ts";
import { fromHash, toHash } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const AT = Date.UTC(2026, 2, 4, 20, 5);
const ping = (median: number, more: Partial<Latency> = {}): Latency => ({ median, min: median, max: median, jitter: 1, spikes: 0, count: 20, ...more });
/** A result whose ping is the same idle and busy, so only what is given stands out. */
const steady = (more: Partial<Result> = {}) => result({ ping: ping(10), downloadPing: ping(10), uploadPing: ping(10), ...more });

/** Opens a result the way a link does. */
async function show(p: Page, r: Result): Promise<void> {
  const hash = toHash({ at: AT, result: r });
  await p.eval((h) => new Promise<void>((done) => {
    if (location.hash === h) return done();
    addEventListener("hashchange", () => setTimeout(done, 0), { once: true });
    location.hash = h;
  }), hash);
}
/** The visible text under a heading, without the heading. */
const under = (p: Page, heading: string) => p.eval((h) => {
  const e = [...document.querySelectorAll("h3")].find((x) => x.textContent === h);
  return e ? e.parentElement!.innerText.slice(h.length).trim() : null;
}, heading);
/** { "Streaming": ["Good", "Room for…"], … } */
const ratings = (p: Page): Promise<Record<string, string[]>> => p.eval(() => {
  const h = [...document.querySelectorAll("h3")].find((x) => x.textContent === "Good enough for…")!;
  return Object.fromEntries([...h.parentElement!.querySelectorAll("li")].map((li) => {
    const [name, ...rest] = [...li.children].map((c) => c.textContent!.trim());
    return [name, rest];
  }));
});
const status = (p: Page) => p.text("section[aria-label=Test] [role=status]");
const progress = (p: Page, phase: string, value: number, seconds = 0) =>
  p.tell("engine", { type: "progress", progress: { phase, value, t: seconds * 1000 } });
const CHART = "section[aria-labelledby=over-time]";
const saidBy = (p: Page) => p.eval((s) => document.querySelector<HTMLElement>(`${s} [role=status]`)?.innerText.split("\n").map((x) => x.trim()).filter(Boolean).join(" ") || null, CHART);

test("the grade, the delay and who is blamed, on both sides of every limit", async () => {
  const p = await b.page();
  const seen = () => p.eval(() => {
    const box = [...document.querySelectorAll("h3")].find((x) => x.textContent === "Busy-ping grade")!.parentElement!;
    const [letter, added] = [...box.querySelectorAll("p")].map((x) => x.innerText.trim());
    const bold = [...box.querySelectorAll("li")].filter((x) => +getComputedStyle(x).fontWeight >= 600).map((x) => x.textContent);
    return [letter, added, bold.join()];
  });
  for (const [added, letter, words] of [
    [0, "A+", "No delay added"], [0.99, "A+", "No delay added"], [1, "A+", "+1.0 ms when busy"],
    [4.99, "A+", "+5.0 ms when busy"], [5, "A", "+5.0 ms when busy"],
    [29, "A", "+29 ms when busy"], [30, "B", "+30 ms when busy"],
    [59, "B", "+59 ms when busy"], [60, "C", "+60 ms when busy"],
    [199, "C", "+199 ms when busy"], [200, "D", "+200 ms when busy"],
    [399, "D", "+399 ms when busy"], [400, "F", "+400 ms when busy"], [1234, "F", "+1,234 ms when busy"],
  ] as const) {
    await show(p, steady({ downloadPing: ping(10 + added), uploadPing: ping(10 + added) }));
    assert.deepEqual(await seen(), [letter, words, letter], `${added} ms added`);
  }
  // One direction is blamed only if it is clearly worse: the other adds under 70% as much.
  for (const [down, up, words] of [
    [110, 80, "+100 ms when busy"], [110, 79, "+100 ms while downloading"],
    [80, 110, "+100 ms when busy"], [79, 110, "+100 ms while uploading"],
    [110, null, "+100 ms while downloading"], [null, 110, "+100 ms while uploading"],
    [5, 4, "No delay added"],
  ] as const) {
    await show(p, steady({ downloadPing: down === null ? null : ping(down), uploadPing: up === null ? null : ping(up) }));
    assert.equal((await seen())[1], words, `ping ${down} while downloading, ${up} while uploading`);
  }
  await p.close();
});

test("nothing is claimed about being busy when it wasn't measured, or the site hides it", async () => {
  const hide = `document.addEventListener("readystatechange", () => { document.querySelector("meta[name=busy-ping]").content = "hide"; }, { once: true });`;
  const explained = async (p: Page) => {
    await show(p, steady({ uploadPing: ping(900) }));
    await p.click("How this is worked out");
    return (await p.text("section[aria-labelledby=diagnosis] details ul")).split("\n").map((s) => s.trim()).filter(Boolean);
  };
  const usual = await b.page();
  const lines = await explained(usual);
  assert.equal(lines[0], "The grade is the ping added while downloading or uploading, whichever is worse: A+ under 5, A under 30, B under 60, C under 200, D under 400, F from 400 ms.");
  assert.ok(lines.includes("Video calls look for 4 Mbps each way, and a busy ping under 150 ms (fair up to 300)."), lines.join("\n"));
  await show(usual, steady({ uploadPing: null }));
  assert.equal(await under(usual, "What to try"), "Nothing to fix. Your connection is fast, steady and holds up when busy.", "one direction measured");
  await show(usual, steady({ downloadPing: null, uploadPing: null }));
  assert.equal(await under(usual, "Busy-ping grade"), "Not graded: ping couldn't be measured while the connection was busy.");
  assert.equal(await under(usual, "What to try"), "This test found nothing to fix. Your connection is fast and steady.");
  assert.equal((await ratings(usual))["Online games"]![1], "Ping is low when idle.");
  assert.equal(await status(usual), "Fast enough for several 4K streams at once.");
  await usual.close();

  const p = await b.page({ before: hide });
  const hidden = await explained(p);
  assert.equal(hidden[0], "Ping can't be measured fairly here while your connection is busy, so calls and games are rated on speed and idle ping alone.");
  assert.ok(hidden.includes("Video calls look for 4 Mbps each way, and a ping under 150 ms (fair up to 300)."), hidden.join("\n"));
  assert.ok(hidden.includes("Games look for 3 Mbps down, 1 up, and a ping under 50 ms (fair up to 150)."), hidden.join("\n"));
  assert.equal(await under(p, "Busy-ping grade"), null);
  assert.deepEqual(Object.values(await ratings(p)).map((r) => r[0]), ["Good", "Good", "Good"]);
  assert.doesNotMatch(await p.text("section[aria-labelledby=results]"), /while (down|up)loading|900/);
  await p.close();
});

test("speed decides what the connection is good enough for", async () => {
  const p = await b.page();
  const HD = "Fine for HD. 4K needs about 15 Mbps.";
  for (const [download, level, why] of [
    [4.99, "Poor", "Video may buffer or drop in quality. HD needs about 5 Mbps."], [5, "Fair", HD], [14.99, "Fair", HD],
    [15, "Good", "Room for one 4K stream."], [29.99, "Good", "Room for one 4K stream."],
    [30, "Good", "Room for about 2 4K streams at once."], [164.99, "Good", "Room for about 10 4K streams at once."],
    [165, "Good", "Room for more than 10 4K streams at once."],
  ] as const) {
    await show(p, steady({ download }));
    assert.deepEqual((await ratings(p)).Streaming, [level, why], `${download} Mbps down`);
  }
  for (const [download, upload, level, why] of [
    [100, 1.49, "Poor", "Upload is too slow for reliable video. Audio should still work."],
    [100, 1.5, "Fair", "Works, but upload is tight for a sharp picture."],
    [3.99, 100, "Fair", "Works, but download is tight for a sharp picture."],
    [1.49, 100, "Poor", "Download is too slow for reliable video. Audio should still work."],
    [4, 4, "Good", "Enough speed for HD both ways, with little delay."],
  ] as const) {
    await show(p, steady({ download, upload }));
    assert.deepEqual((await ratings(p))["Video calls"], [level, why], `${download} down, ${upload} up`);
  }
  for (const [download, upload, level] of [[2.99, 50, "Poor"], [50, 0.99, "Poor"], [3, 1, "Good"]] as const) {
    await show(p, steady({ download, upload }));
    assert.equal((await ratings(p))["Online games"]![0], level, `${download} down, ${upload} up`);
  }
  await p.close();
});

test("ping limits are the ones the page explains", async () => {
  const p = await b.page();
  const wrong: string[] = [];
  // "a busy ping under 150 ms (fair up to 300)", "a busy ping under 50 ms (fair up to 150)"
  for (const [name, busy, level] of [
    ["Online games", 49.9, "Good"], ["Online games", 50, "Fair"], ["Online games", 150, "Fair"], ["Online games", 151, "Poor"],
    ["Video calls", 149, "Good"], ["Video calls", 150, "Fair"], ["Video calls", 300, "Fair"], ["Video calls", 301, "Poor"],
  ] as const) {
    await show(p, steady({ uploadPing: ping(busy) }));
    const got = (await ratings(p))[name]![0];
    if (got !== level) wrong.push(`${name} at ${busy} ms: ${got}, not ${level}`);
  }
  await p.close();
  assert.deepEqual(wrong, []);
});

test("pings that spike count from 1 in 20, and slow speed comes before the other advice", async () => {
  const p = await b.page();
  const titles = () => p.eval(() => [...document.querySelectorAll("section[aria-labelledby=diagnosis] ol:not([aria-hidden]) b")].map((x) => x.textContent));
  const spiky = (spikes: number) => ping(10, { spikes, max: 180 });
  await show(p, steady({ downloadPing: spiky(2) }));
  assert.equal(await under(p, "What to try"), "Nothing to fix. Your connection is fast, steady and holds up when busy.", "2 of 60 spiked");
  await show(p, steady({ downloadPing: spiky(3) }));
  assert.deepEqual(await titles(), ["Try a network cable, or move closer to the router"], "3 of 60 spiked");
  assert.match((await under(p, "What to try"))!, /\n3 of 60 pings spiked, which often means weak or crowded Wi-Fi\./);
  assert.deepEqual((await ratings(p))["Video calls"], ["Fair", "Fast enough, but expect short freezes: ping jumps as high as 180 ms."]);
  // 4.99 is too slow for HD, so speed is the main problem; 5 is only below 4K.
  const router = ["Look for “Smart Queue” or “QoS” in your router's settings", "Pause uploads during calls and games"];
  const speed = "Compare your download with the plan you pay for";
  await show(p, steady({ download: 4.99, uploadPing: ping(70) }));
  assert.deepEqual(await titles(), [speed, ...router], "4.99 Mbps");
  await show(p, steady({ download: 5, uploadPing: ping(70) }));
  assert.deepEqual(await titles(), [...router, speed], "5 Mbps");
  await p.close();
});

test("a connection too laggy for games when busy isn't said to hold up when busy", async () => {
  const p = await b.page();
  await show(p, steady({ ping: ping(140), downloadPing: ping(195), uploadPing: ping(195) }));
  const games = (await ratings(p))["Online games"];
  const [advice, headline] = [await under(p, "What to try"), await status(p)];
  await p.close();
  assert.deepEqual(games, ["Poor", "Usable on its own, but ping hits 195 ms when the connection is busy."]);
  assert.doesNotMatch(advice!, /holds up when busy/);
  assert.doesNotMatch(headline, /stays responsive when busy/);
});

/** The big words on the gauge, and how far each ring is filled, 0 to 1 (null: not drawn). */
const gauge = (p: Page) => p.eval(() => {
  const svg = document.querySelector("section[aria-label=Test] svg")!;
  const rings = [...svg.querySelectorAll<SVGPathElement>("path[pathLength]")];
  return {
    words: [...svg.querySelectorAll("text")].slice(-3).map((t) => t.textContent).join(" "),
    rings: rings.map((r) => (r.getAttribute("opacity") === "0" ? null : +(1 - +r.getAttribute("stroke-dashoffset")! / 100).toFixed(4))),
  };
});

test("the gauge follows a test from ready to done, and starts over when stopped", async () => {
  const p = await b.page();
  const is = async (words: string, rings: (number | null)[], when: string) => assert.deepEqual(await gauge(p), { words, rings }, when);
  await is("Ready 0 Mbps", [null, null], "before");
  await p.click("Start test");
  await is("Ping – ms", [null, null], "before the first ping");
  await progress(p, "ping", 9.94);
  await is("Ping 9.9 ms", [null, null], "ping");
  await progress(p, "download", 0);
  await is("Download 0.00 Mbps", [null, null], "download starts");
  await progress(p, "download", 100, 1);
  await is("Download 100 Mbps", [0.5, null], "download");
  await progress(p, "upload", 5, 1);
  await is("Upload 5.0 Mbps", [0.5, 0.125], "upload keeps the download ring");
  await p.click("Stop");
  await is("Ready 0 Mbps", [null, null], "stopped");
  await p.click("Run again");
  await p.tell("engine", { type: "done", result: steady({ download: 250, upload: 10 }) });
  await is("Download 250 Mbps", [0.625, 0.25], "done");
  await p.close();
});

test("a ring ends at its number on the dial, and grows for lines beyond 2.5G", async () => {
  const p = await b.page();
  /** Degrees between the end of each ring and a number on the dial, seen from the middle. */
  const off = (label: string) => p.eval((label) => {
    const svg = document.querySelector("section[aria-label=Test] svg")!;
    const texts = [...svg.querySelectorAll("text")];
    const t = texts.slice(0, -3).find((x) => x.textContent === label);
    if (!t) return `no ${label} on the dial: ${texts.map((x) => x.textContent)}`;
    return Math.max(...[...svg.querySelectorAll<SVGPathElement>("path[pathLength]")].map((ring) => {
      const at = (f: number) => ring.getPointAtLength(ring.getTotalLength() * f);
      const [a, m, z] = [at(0), at(0.5), at(1)];
      // The middle is straight below the top, as far from it as from the ring's start.
      const cx = (a.x + z.x) / 2, h = a.y - m.y, r = (h * h + (a.x - m.x) ** 2) / (2 * h), cy = m.y + r;
      const tip = at(1 - +ring.getAttribute("stroke-dashoffset")! / 100);
      const angle = (x: number, y: number) => (Math.atan2(x - cx, cy - y) * 180) / Math.PI;
      return Math.abs(angle(tip.x, tip.y) - angle(+t.getAttribute("x")!, +t.getAttribute("y")!));
    }));
  }, label);
  for (const [mbps, label] of [[5, "5"], [10, "10"], [50, "50"], [100, "100"], [250, "250"], [500, "500"], [1000, "1G"], [2500, "2.5G"], [5000, "5G"], [10000, "10G"], [40000, "10G"]] as const) {
    await show(p, steady({ download: mbps, upload: mbps }));
    const degrees = await off(label);
    assert.ok(typeof degrees === "number" && degrees < 1, `${mbps} Mbps is ${degrees} degrees from "${label}"`);
  }
  await p.close();
});

test("the table has the reading nearest each second, if there is one within half a second", async () => {
  const p = await b.page();
  await p.click("Start test");
  for (const [s, v] of [[0, 777], [0.75, 0.5], [1.25, 9.94], [2.5, 99.95], [3.75, 1434.9], [4.125, 20]] as const) await progress(p, "download", v, s);
  for (const [s, v] of [[1, 3], [5.375, 0], [10, 8]] as const) await progress(p, "upload", v, s);
  await p.click("Show as a table");
  const table = await p.eval((s) => [...document.querySelectorAll<HTMLTableRowElement>(`${s} tr`)].map((r) => [...r.cells].map((c) => c.innerText.trim()).join(" | ")), CHART);
  assert.deepEqual(table, [
    "Second | Download (Mbps) | Upload (Mbps)",
    "1 | 0.50 | 3.0", // two are equally near: the first
    "2 | 100 | –", // 2.5 is exactly half a second away
    "3 | 100 | –", // and the 3.75 is farther
    "4 | 20.0 | –", // 4.125 is nearer than 3.75
    "5 | – | 0.00", // a reading of nothing isn't a missing one
    "6 | – | –", "7 | – | –", "8 | – | –", "9 | – | –", "10 | – | 8.0",
  ]);
  await p.close();
});

test("arrow keys read the chart half a second at a time, and stop at its ends", async () => {
  const p = await b.page();
  await p.click("Start test");
  for (const s of [0.125, 0.5, 1, 9.5, 10]) await progress(p, "download", s * 10, s);
  await progress(p, "upload", 7, 1);
  await p.eval((s) => document.querySelector<SVGElement>(`${s} svg`)!.focus(), CHART);
  assert.equal(await saidBy(p), null, "nothing is read before a key is pressed");
  const press = async (key: string, times = 1) => { for (let i = 0; i < times; i++) await p.key(key); return saidBy(p); };
  assert.equal(await press("ArrowRight"), "0.5 s 5.0 Download 7.0 Upload");
  assert.equal(await press("ArrowRight"), "1.0 s 10.0 Download 7.0 Upload");
  assert.equal(await press("ArrowLeft", 3), "0.0 s 1.3 Download", "the start");
  assert.equal(await press("ArrowRight", 5), null, "2.5 s has no reading near it");
  assert.equal(await press("ArrowRight", 17), "10.0 s 100 Download", "the end");
  assert.equal(await press("ArrowLeft"), "9.5 s 95.0 Download", "going past the end isn't counted");
  assert.equal(await press("Escape"), null, "Escape");
  assert.equal(await press("ArrowRight"), "0.5 s 5.0 Download 7.0 Upload", "starts over after Escape");
  await p.eval(() => (document.activeElement as HTMLElement).blur());
  await p.settle();
  assert.equal(await saidBy(p), null, "left with Tab");
  await p.close();
});

test("pointing at a time on the chart reads that time, and the box stays inside", async () => {
  const p = await b.page();
  await p.click("Start test");
  for (const s of [0.125, 4, 10]) await progress(p, "download", 100 + s * 8, s);
  await p.eval((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), CHART);
  const label = (text: string) => p.eval((s, text) => {
    const r = [...document.querySelectorAll(`${s} svg text`)].findLast((t) => t.textContent === text)!.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y - 60 };
  }, CHART, text);
  const point = async (at: { x: number; y: number }) => { await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at }); await p.settle(); return saidBy(p); };
  const inside = () => p.eval((s) => {
    const [box, svg] = ["[role=status]", "svg"].map((q) => document.querySelector(`${s} ${q}`)!.getBoundingClientRect());
    return box!.left >= svg!.left && box!.right <= svg!.right;
  }, CHART);
  for (const [text, says] of [["0 s", "0.0 s 101 Download"], ["4", "4.0 s 132 Download"], ["10", "10.0 s 180 Download"]] as const) {
    assert.equal(await point(await label(text)), says, `at ${text}`);
    assert.ok(await inside(), `the box at ${text} sticks out`);
  }
  assert.equal(await point(await label("8")), null, "no reading near 8 s");
  await point(await label("4"));
  assert.equal(await point({ x: 2, y: 2 }), null, "the pointer left");
  await p.close();
});

test("the chart's scale fits the fastest reading, and warm-up is marked where there is room", async () => {
  const p = await b.page();
  const labels = () => p.eval((s) => [...document.querySelectorAll(`${s} svg text`)].map((t) => t.textContent), CHART);
  const seconds = ["0 s", "2", "4", "6", "8", "10"];
  assert.deepEqual(await labels(), ["warm-up", "0", ...seconds], "empty");
  await p.click("Start test");
  await progress(p, "download", 0.9, 1);
  assert.deepEqual(await labels(), ["warm-up", "0", "0.25", "0.5", "0.75", "1", ...seconds], "0.9 Mbps");
  await progress(p, "upload", 3900, 1);
  assert.deepEqual(await labels(), ["warm-up", "0", "1,000", "2,000", "3,000", "4,000", ...seconds], "upload is the faster one");
  await progress(p, "upload", 38000, 2);
  assert.deepEqual(await labels(), ["warm-up", "0", "10K", "20K", "30K", "40K", ...seconds], "38,000 Mbps");
  // The first 2 seconds don't count, so the shade ends at 2.
  const gap = await p.eval((s) => {
    const two = [...document.querySelectorAll(`${s} svg text`)].find((t) => t.textContent === "2")!.getBoundingClientRect();
    return Math.abs(document.querySelector(`${s} svg rect`)!.getBoundingClientRect().right - (two.x + two.width / 2));
  }, CHART);
  assert.ok(gap < 1.5, `the shade ends ${gap} px from 2 s`);
  await p.resize(375);
  await p.until((s) => ![...document.querySelectorAll(`${s} svg text`)].some((t) => t.textContent === "warm-up"), CHART);
  await p.close();
});

test("a copied link has the result, but not its name or the rest of the address", async () => {
  const mine = entry(AT, { download: 94.26, upload: 0.5 }, "Secret room");
  const p = await b.page({
    path: `/?from=mail${toHash(mine)}`, storage: { "speedtest.history": history([mine]) },
    before: `window.copied = []; window.refuse = false;
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { if (window.refuse) throw new Error("no"); window.copied.push(t); } } });`,
  });
  await p.click("Copy link");
  await p.until(() => document.body.innerText.includes("Link copied."));
  assert.equal(await p.count("[aria-label='Link to this result']"), 0);
  const [link] = await p.eval(() => (window as any).copied);
  const { name: _, ...unnamed } = mine;
  assert.ok(link.startsWith(`${b.base}/#`), link);
  assert.deepEqual(fromHash(new URL(link).hash), unnamed);
  // Where copying isn't allowed, the link is there to copy by hand.
  await p.eval(() => ((window as any).refuse = true));
  await p.click("Copy link");
  await p.until(() => document.body.innerText.includes("Copy the link below."));
  assert.deepEqual(await p.eval(() => {
    const e = document.querySelector<HTMLInputElement>("[aria-label='Link to this result']")!;
    e.focus();
    return [e.value, e.readOnly, e.value.slice(e.selectionStart!, e.selectionEnd!)];
  }), [link, true, link]);
  await p.close();

  const other = await b.page({ path: link.slice(b.base.length), storage: { "speedtest.plan": { download: 1000, upload: 0 } } });
  assert.equal(await other.text("#opened"), "Shared result");
  assert.match(await other.text("section[aria-labelledby=results]"), /94\.3 Mbps[^]*0\.50 Mbps/);
  // It's someone else's: not to be named here, nor held against this person's plan.
  assert.equal(await other.count("input[list=names]"), 0, "a name field");
  assert.doesNotMatch(await other.text("section[aria-labelledby=results]"), /you pay for|Your plan/);
  await other.close();
});

test("Share… is offered where it works, and says so only when it fails", async () => {
  const path = `/${toHash(entry(AT))}`;
  const without = await b.page({ path, before: `Object.defineProperty(navigator, "share", { value: undefined });` });
  assert.deepEqual(await without.eval(() => [...document.querySelectorAll("section[aria-label=Test] button")].map((x) => x.textContent)), ["Test my connection", "Copy link", "Save image"]);
  await without.close();

  const p = await b.page({ path, before: `window.shares = []; window.fail = "";
    Object.defineProperty(navigator, "share", { value: async (d) => { window.shares.push(d); if (window.fail) throw new DOMException("x", window.fail); } });` });
  const said = () => p.eval(() => [...document.querySelectorAll("section[aria-label=Test] [role=status]")].at(-1)!.textContent);
  const share = async (fail: string) => { await p.eval((f) => void ((window as any).fail = f), fail); await p.click("Share…"); await p.settle(); return said(); };
  assert.equal(await share("AbortError"), "", "closing the share sheet isn't a failure");
  assert.equal(await share("NotAllowedError"), "Sharing didn't work. Try copying the link.");
  assert.equal(await share(""), "", "the message goes once it works");
  assert.deepEqual((await p.eval(() => (window as any).shares))[2], { title: "Speed test result", url: b.base + path });
  await p.close();
});

test("a saved image is named after the test's own local time", async () => {
  const p = await b.page({ before: `window.files = []; window.broken = false;
    const blobs = new Map(), url = URL.createObjectURL;
    URL.createObjectURL = (b) => { const u = url.call(URL, b); blobs.set(u, b); return u; };
    HTMLAnchorElement.prototype.click = function () { window.files.push([this.download, blobs.get(this.href)]); };
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done, type) { window.broken ? done(null) : toBlob.call(this, done, type); };` });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Kolkata" });
  await show(p, steady()); // 20:05 UTC on March 4 is 1:35 on March 5 there
  await p.click("Save image");
  await p.until(() => document.body.innerText.includes("Image created. Check your downloads."));
  const file = await p.eval(async () => {
    const [name, blob] = (window as any).files[0];
    const image = await createImageBitmap(blob);
    return [(window as any).files.length, name, image.width, image.height];
  });
  assert.deepEqual(file, [1, "speed-test-2026-03-05-0135.png", 1200, 630]);
  await p.eval(() => ((window as any).broken = true));
  await p.click("Save image");
  await p.until(() => document.body.innerText.includes("The image couldn't be created."));
  assert.equal(await p.eval(() => (window as any).files.length), 1, "nothing is downloaded when it fails");
  await p.close();
});

test("a name is tidied, kept to 30 characters, suggested later, and can be removed", async () => {
  const now = Date.now();
  const all = [entry(now - HOUR), entry(now - 2 * HOUR, {}, "Attic"), entry(now - 3 * HOUR, {}, "Cable"), entry(now - 4 * HOUR, {}, "Attic")];
  const p = await b.page({ path: `/${toHash(all[0]!)}`, storage: { "speedtest.history": history(all) } });
  const FIELD = "input[list=names]";
  const names = async () => (await p.saved<string[]>("speedtest.history")).map((s) => decodeURIComponent(s.split("_")[7] ?? ""));
  const offered = () => p.eval(() => [...document.querySelectorAll<HTMLOptionElement>("#names option")].map((o) => o.value));
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.labels![0]!.innerText.trim(), FIELD), "Name this test");
  assert.deepEqual(await offered(), ["Attic", "Cable"], "each name once");
  for (const [typed, kept] of [
    ["  Kitchen \t Wi-Fi ", "Kitchen Wi-Fi"], ["x".repeat(30), "x".repeat(30)], ["y".repeat(31), "y".repeat(30)],
    [`${"z".repeat(29)}🙂🙂`, `${"z".repeat(29)}🙂`], ["a_b", "a_b"],
  ] as const) {
    await p.fill(FIELD, typed);
    assert.deepEqual(await names(), [kept, "Attic", "Cable", "Attic"], `typed "${typed}"`);
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, FIELD), kept, `the field after "${typed}"`);
  }
  assert.deepEqual(await offered(), ["a_b", "Attic", "Cable"]);
  await p.fill(FIELD, "");
  assert.deepEqual(await names(), ["", "Attic", "Cable", "Attic"], "removed");
  await p.close();
});

const PLAN = "section[aria-labelledby=results] details";
const planned = (p: Page) => p.text(`${PLAN} summary`);
const nth = (i: number) => `${PLAN} label:nth-of-type(${i}) input`;

test("the plan's row says what was entered, and the result is held against it", async () => {
  const now = Date.now();
  const mine = entry(now - HOUR, { download: 349, upload: 20 });
  const p = await b.page({ path: `/${toHash(mine)}`, storage: { "speedtest.history": history([mine]) } });
  assert.equal(await planned(p), "Compare with the plan you pay for");
  await p.click("Compare with the plan you pay for");
  await p.fill(nth(1), "500");
  assert.equal(await planned(p), "Your plan: 500 Mbps down");
  assert.match(await p.text("section[aria-labelledby=results]"), /You got 70% of the download speed you pay for\./);
  assert.match((await under(p, "What to try"))!, /You got 70% of the download you pay for/, "69.8% is under 70%");
  await p.fill(nth(2), "12.5");
  assert.equal(await planned(p), "Your plan: 500 Mbps down, 12.5 Mbps up");
  assert.match(await p.text("section[aria-labelledby=results]"), /You got 70% of the download speed and 160% of the upload speed you pay for\./);
  await p.fill(nth(1), "498.5"); // 70.01%
  assert.equal(await under(p, "What to try"), "Nothing to fix. Your connection is fast, steady and holds up when busy.");
  await p.reload();
  assert.equal(await planned(p), "Your plan: 499 Mbps down, 12.5 Mbps up");
  assert.deepEqual(await p.eval((s) => [...document.querySelectorAll<HTMLInputElement>(`${s} input`)].map((i) => i.value), PLAN), ["498.5", "12.5"]);
  await p.fill(nth(1), "");
  assert.equal(await planned(p), "Your plan: 12.5 Mbps up");
  await p.fill(nth(2), "0");
  assert.equal(await planned(p), "Compare with the plan you pay for");
  assert.deepEqual(await p.saved("speedtest.plan"), { download: 0, upload: 0 });
  await p.close();
});

test("a plan speed that can't be right isn't taken as the plan", async () => {
  const now = Date.now();
  const mine = entry(now - HOUR, { download: 10, upload: 20 });
  const p = await b.page({ path: `/${toHash(mine)}`, storage: { "speedtest.history": history([mine]) } });
  const wrong: string[] = [];
  for (const typed of ["-5", "1000001"]) {
    await p.fill(nth(1), typed);
    const [now, advice] = [await planned(p), await under(p, "What to try")];
    await p.reload();
    const later = await planned(p);
    if (now !== later) wrong.push(`${typed}: "${now}", but "${later}" after a reload`);
    if (!advice!.startsWith("Compare your download with the plan you pay for")) wrong.push(`${typed}: ${advice}`);
  }
  await p.close();
  assert.deepEqual(wrong, []);
});

test("ping says what it usually lies between, if the test measured that", async () => {
  const p = await b.page();
  const said = () => p.eval(() => document.querySelector<HTMLElement>("ul[aria-label=Speeds] .ping")?.innerText.replace(/\s+/g, " ").trim());
  await show(p, steady({ ping: ping(15, { min: 13, max: 40, count: 50, low: 14, high: 18 }) }));
  assert.equal(await said(), "Ping 15 ms usually 14 to 18");
  assert.match(await p.eval(() => document.body.innerText), /when idle\. Usually 14 to 18 ms/);
  await show(p, steady({ ping: ping(15) }));
  assert.equal(await said(), "Ping 15 ms");
  await p.close();
});
