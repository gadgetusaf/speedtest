// Broken, forged and oversized input to the page as a whole: saved data, links, files, names, and storage that refuses.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page } from "./browser.ts";
import { found, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const DAY = 86_400_000;
const T = 1_790_000_000_000; // a fixed time in 2026
const PING = "12,11,17,1,0,20";
/** A saved test, written out by hand rather than by the code under test. */
const packed = (at: number, down: number | string = 480, up: number | string = 41, ping = PING) => `1_${at.toString(36)}_${down}_${up}_${ping}_n_n`;

/** The same numbers on every run. */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  const shuffle = <X>(xs: X[]) => xs.map((x) => [next(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
  return { next, int, shuffle };
}

const TEST = "section[aria-label=Test]";
const HISTORY = "section[aria-labelledby=history]";
const NOT_SAVED = "This browser won't let the page save anything, so these will be gone when you close it.";
const status = (p: Page) => p.text(`${TEST} > [role=status]`);
/** The Results list: { Download: "480 Mbps", … } */
const results = (p: Page): Promise<Record<string, string>> => p.eval(() =>
  Object.fromEntries([...document.querySelectorAll<HTMLElement>("section[aria-labelledby=results] dl > div")].map((d) => [d.querySelector("dt")!.innerText.trim(), d.querySelector("dd")!.innerText.trim()])));
const NOTHING = { "Download": "–", "Upload": "–", "Ping": "–", "Ping while downloading": "–", "Ping while uploading": "–", "Jitter": "–" };
/** Download speeds in the list of tests, from the top. */
const listed = (p: Page): Promise<string[]> => p.eval(() => [...document.querySelectorAll("a[data-at]")].map((a) => a.closest("tr")!.querySelector("td")!.innerText.trim()));
const headings = (p: Page): Promise<string[]> => p.eval(() => [...document.querySelectorAll("h2")].map((h) => h.innerText.trim()));
const planLine = (p: Page) => p.text("section[aria-labelledby=results] summary");
const hash = (p: Page): Promise<string> => p.eval(() => location.hash);

/** Follows a link to this page while it is open. */
const follow = async (p: Page, to: string) => {
  await p.eval((to) => new Promise<void>((ok) => {
    if (location.hash === to) return ok();
    addEventListener("hashchange", () => ok(), { once: true });
    location.hash = to;
  }), to);
  await p.settle();
};
/** Saves something from another window of the site, so the browser itself tells the page. */
const elsewhere = async (p: Page, key: string, value: string) => {
  await p.eval((key, value) => new Promise<void>((ok) => {
    let f = document.querySelector<HTMLIFrameElement>("iframe#elsewhere");
    if (!f) {
      f = document.createElement("iframe");
      f.id = "elsewhere";
      f.hidden = true;
      document.body.append(f);
    }
    addEventListener("storage", () => ok(), { once: true });
    f.contentWindow!.localStorage.setItem(key, value);
  }), key, value);
  await p.settle();
};
const start = async (p: Page) => {
  await p.eval((s) => document.querySelector<HTMLElement>(`${s} button`)!.click(), TEST);
  await p.settle();
};
/** What the page says about the result on screen, in one go. */
const reading = (p: Page): Promise<{ status: string; results: Record<string, string>; shared: boolean; text: string }> => p.eval((s) => ({
  status: document.querySelector<HTMLElement>(`${s} > [role=status]`)!.innerText,
  results: Object.fromEntries([...document.querySelectorAll<HTMLElement>("section[aria-labelledby=results] dl > div")].map((d) => [d.querySelector("dt")!.innerText.trim(), d.querySelector("dd")!.innerText.trim()])),
  shared: [...document.querySelectorAll("h2")].some((h) => h.innerText.trim() === "Shared result"),
  text: document.querySelector("main")!.textContent!,
}), TEST);
/** Runs a whole test with this outcome. */
const measure = async (p: Page, r: object) => {
  await start(p);
  await p.tell("engine", { type: "done", result: r });
  await p.until((s) => document.querySelector<HTMLElement>(`${s} button`)!.innerText === "Run again", TEST);
};

test("damage to everything saved at once leaves the page as for a new visitor", async () => {
  const p = await b.page();
  const damage = {
    "nothing at all": "", "cut off": '["1_mjq2k1c0_94.2_18.1_22,21,30', "null": "null", "a number": "42", "text": '"history"', "not JSON": "undefined",
    "nested too deeply": "[".repeat(100_000),
    "wrong types": '{"id":5,"made":"x","outages":{},"hours":[null,[1],"a"],"download":"500","upload":[50],"length":3,"0":"history"}',
  };
  for (const [name, value] of Object.entries(damage)) {
    await p.eval((v) => { for (const k of ["history", "crowded", "plan", "watches", "finder", "open"]) localStorage.setItem(`speedtest.${k}`, v); }, value);
    await p.reload();
    assert.deepEqual({
      status: await status(p), results: await results(p), plan: await planLine(p), listed: await listed(p),
      empty: (await p.text(HISTORY)).includes("Tests you run will be listed here, saved only in this browser."),
      open: await p.eval(() => [...document.querySelectorAll("section[aria-labelledby] > details[open] h2")].map((h) => h.id)),
      found: await p.eval(() => /Remove results/.test(document.querySelector("section[aria-labelledby=finder]")!.textContent!)),
    }, { status: "Takes 15 to 25 seconds.", results: NOTHING, plan: "Compare with the plan you pay for", listed: [], empty: true, open: ["history"], found: false }, name);
  }
  await p.close();
});

test("a partly damaged list keeps every readable test once, newest first", async () => {
  const p = await b.page();
  const { int, shuffle } = seeded(1);
  const junk = [
    null, 7, {}, [packed(T)], "", "1", packed(T).slice(0, 20), packed(T).replace("1_", "2_"), packed(T, "NaN"), packed(T, -5), packed(T, "1e3"), packed(T, 1_000_001),
    packed(T, 480, 41, "12,13,17,1,0,20"), packed(T, 480, 41, "12,11,17,1,21,20"), packed(T, 480, 41, "0,0,0,0,0,0"), packed(T, 480, 41, "n"), `${packed(T)}_a_b`, packed(-T), packed(36 ** 9),
  ];
  for (let round = 0; round < 40; round++) {
    // Each has its own speed, to tell them apart in the list.
    const good = Array.from({ length: 1 + int(9) }, (_, i) => ({ at: T + (int(1000) * 10 + i) * 60_000, down: 100 + round * 10 + i }));
    const texts = good.map((g) => packed(g.at, g.down));
    const saved = JSON.stringify(shuffle<unknown>([...texts, texts[0], ...shuffle(junk).slice(0, 1 + int(junk.length))]));
    await elsewhere(p, "speedtest.history", saved);
    assert.deepEqual(await listed(p), good.toSorted((a, b) => b.at - a.at).map((g) => `${g.down}`), `round ${round}: ${saved}`);
  }
  await p.close();
});

test("a link that was cut off or changed says so, and shows nothing from it", async () => {
  const p = await b.page();
  const whole = `#r=${packed(T)}`;
  const broken = [
    ...Array.from({ length: whole.length - 3 }, (_, i) => whole.slice(0, i + 3)), // every place it could be cut
    `${whole}_%3Cimg%20src%3Dx%3E`, `${whole}_You%20won`, `${whole}_`.concat("x_y"), whole.replace("480", "-480"), whole.replace("480", "Infinity"), whole.replace("480", "0x1F"),
    whole.replace("480", "٤٨٠"), whole.replace("480", "9999999"), whole.replace("480", "4%200"), whole.replace(",20_", ",0_"), whole.replace("12,11", "10,11"), "#r=__proto__", "#r=%00", `#r=${"1_".repeat(50_000)}`,
  ];
  for (const link of broken) {
    await follow(p, link);
    const { text: _, ...seen } = await reading(p);
    assert.deepEqual(seen, { status: "That link doesn't contain a readable result. It may have been cut off.", results: NOTHING, shared: false }, link.slice(0, 200));
  }
  await follow(p, whole);
  assert.equal((await results(p)).Download, "480 Mbps", "the whole link works");
  await p.close();
});

test("any readable link shows its own numbers, each in its own place", async () => {
  const p = await b.page();
  const { next, int } = seeded(2);
  const near = (text: string | undefined, unit: string, value: number, what: string) => {
    const m = text?.match(/^([\d,]+(?:\.\d+)?) (\w+)$/);
    assert.equal(m?.[2], unit, `${what}: "${text}"`);
    const shown = +m![1]!.replaceAll(",", "");
    // Whole numbers when large, one decimal below that, and two for speeds under 1.
    const off = value >= (unit === "ms" ? 9.95 : 99.95) ? 0.501 : unit === "Mbps" && value < 1 ? 0.00501 : 0.0501;
    assert.ok(Math.abs(shown - value) <= off, `${what}: shows ${text} for ${value}`);
  };
  const size = (max: number) => +(max ** next()).toFixed(2);
  for (let i = 0; i < 50; i++) {
    const [down, up] = i === 0 ? [0, 0] : i === 1 ? [1_000_000, 1_000_000] : [size(1e6), size(1e6)];
    const pings = Array.from({ length: 3 }, () => (i === 0 ? { mid: 0, jitter: 0 } : i === 1 ? { mid: 100_000, jitter: 100_000 } : { mid: size(9e4), jitter: size(9e4) }));
    const link = `#r=1_${int(1e13).toString(36)}_${down}_${up}_${pings.map((q) => `${q.mid},0,100000,${q.jitter},0,20`).join("_")}`;
    await follow(p, link);
    const { results: r, text } = await reading(p);
    near(r.Download, "Mbps", down!, `Download of ${link}`);
    near(r.Upload, "Mbps", up!, `Upload of ${link}`);
    near(r.Ping, "ms", pings[0]!.mid, `Ping of ${link}`);
    near(r["Ping while downloading"], "ms", pings[1]!.mid, `Ping while downloading of ${link}`);
    near(r["Ping while uploading"], "ms", pings[2]!.mid, `Ping while uploading of ${link}`);
    near(r.Jitter, "ms", pings[0]!.jitter, `Jitter of ${link}`);
    assert.doesNotMatch(text, /NaN|Infinity|undefined|Invalid Date/, link);
  }
  await p.close();
});

test("a test started from a broken link removes it from the address and shows its own result", async () => {
  const p = await b.page({ path: "/?from=chat#r=1_garbage" });
  await start(p);
  assert.equal(await status(p), "Measuring ping…");
  assert.equal(await p.eval(() => location.pathname + location.search + location.hash), "/?from=chat");
  await p.tell("engine", { type: "done", result: result({ download: 321 }) });
  await p.until(() => document.querySelectorAll("[data-at]").length === 1);
  assert.equal((await results(p)).Download, "321 Mbps");
  assert.match(await status(p), /^Fast enough for several 4K streams/);
  await p.close();
});

test("a damaged code in a link is refused without asking the server, and leaves the address", async () => {
  const p = await b.page({ open: [], before: `window.asked = []; const f = window.fetch; window.fetch = (...a) => (window.asked.push(String(a[0])), f(...a));` });
  for (const code of ["", "ABCD", "0123456789ABCDEFG", "0123456789ABCDE*", "<img src=x onerror=pwned=1>", "../../../../test?", "%30".repeat(16), "０123456789ABCDEF", "9".repeat(100_000)]) {
    await follow(p, `#move=${code}`);
    const name = code.slice(0, 40);
    assert.equal(await p.text("section[aria-labelledby=move] .body > div > [role=status]"), "That link's code is damaged. Scan it again, or type the code.", name);
    assert.equal(await hash(p), "", name);
    await p.eval(() => { for (const d of document.querySelectorAll("details")) d.open = false; });
  }
  assert.deepEqual(await p.eval(() => (window as any).asked.filter((u: string) => u.includes("/api/"))), []);
  await p.close();
});

test("odd names are kept as plain text, tidied, and never put in the test's link", async () => {
  const p = await b.page({ storage: { "speedtest.history": [packed(T)] } });
  await p.eval(() => document.querySelector<HTMLElement>("a[data-at]")!.click());
  await p.until(() => !!document.querySelector("input[list=names]"));
  const names: [typed: string, kept: string][] = [
    ["<img src=x onerror=pwned=1>", "<img src=x onerror=pwned=1>"], ["{@html 1}&lt;b&gt;", "{@html 1}&lt;b&gt;"], ["a_b%5F%_", "a_b%5F%_"], ["__proto__", "__proto__"], ['=1+1","x', '=1+1","x'],
    ["  Up \t stairs\u00a0 ", "Up stairs"], ["🛋️".repeat(31), "🛋️".repeat(15)], ["😀".repeat(31), "😀".repeat(30)], ["half \ud83d", "half \ufffd"], ["مطبخ", "مطبخ"], [" \t\u3000 ", ""],
  ];
  for (const [typed, kept] of names) {
    await p.fill("input[list=names]", typed);
    const name = JSON.stringify(typed);
    const [saved] = await p.saved<string[]>("speedtest.history");
    assert.equal(decodeURIComponent(saved!.split("_")[7] ?? ""), kept, `saved for ${name}`);
    const row = await p.eval(() => {
      const a = document.querySelector("a[data-at]")!;
      return { name: a.parentElement!.textContent!.slice(a.textContent!.length), link: a.getAttribute("href"), inside: document.querySelectorAll("a[data-at] ~ * *").length };
    });
    assert.deepEqual(row, { name: kept, link: `#r=${packed(T)}`, inside: 0 }, `row for ${name}`);
  }
  assert.equal(await p.eval(() => typeof (window as any).pwned), "undefined");
  await p.close();
});

test("with storage blocked altogether, tests still run and are listed, with a warning", async () => {
  const p = await b.page({
    open: null,
    before: `for (const k of ["localStorage", "sessionStorage"]) Object.defineProperty(window, k, { get() { throw new DOMException("denied", "SecurityError"); } });`,
  });
  await p.eval(() => { for (const d of document.querySelectorAll<HTMLDetailsElement>("details.layer")) d.open = true; });
  assert.equal(await status(p), "Takes 15 to 25 seconds.");
  await measure(p, result({ download: 111, crowded: true }));
  await p.skew(60_000);
  await measure(p, result({ download: 222 }));
  assert.deepEqual(await listed(p), ["222", "111"]);
  await p.fill("input[list=names]", "Attic");
  await p.fill("section[aria-labelledby=results] label:first-child input", "444");
  assert.equal(await planLine(p), "Your plan: 444 Mbps down");
  const text = await p.text(HISTORY);
  assert.ok(text.includes(NOT_SAVED), text);
  assert.match(text, /222[\s\S]*Other tests were running[\s\S]*111/, "the first test keeps its mark");
  assert.match(text, /Attic/);
  await p.eval(() => document.querySelector<HTMLElement>("#wifi")!.click());
  assert.equal(await p.eval(() => document.querySelector("#wifi")!.closest("details")!.open), true);
  await p.close();
});

/** Refuses to save `key` while window.full is true, like a browser out of space. */
const FULL = (key: string) => `window.full = true; const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) { if (window.full && k === ${JSON.stringify(key)}) throw new DOMException("full", "QuotaExceededError"); return set.call(this, k, v); };`;

test("tests made while storage was full are saved once there is room", async () => {
  const p = await b.page({ storage: { "speedtest.history": [packed(T, 100)] }, before: FULL("speedtest.history") });
  await measure(p, result({ download: 222 }));
  assert.deepEqual(await listed(p), ["222", "100"]);
  assert.ok((await p.text(HISTORY)).includes(NOT_SAVED), "warns");
  assert.deepEqual(await p.saved("speedtest.history"), [packed(T, 100)], "what was saved is untouched");
  await p.eval(() => void ((window as any).full = false));
  await p.skew(60_000);
  await measure(p, result({ download: 333 }));
  assert.ok(!(await p.text(HISTORY)).includes(NOT_SAVED), "no longer warns");
  await p.reload();
  await p.eval(() => void ((window as any).full = false));
  assert.deepEqual(await listed(p), ["333", "222", "100"]);
  await p.close();
});

test("a test that couldn't be saved stays listed when another tab saves something", async () => {
  const p = await b.page({ storage: { "speedtest.history": [packed(T, 100)] }, before: FULL("speedtest.history") });
  try {
    await measure(p, result({ download: 222 }));
    assert.deepEqual(await listed(p), ["222", "100"]);
    await elsewhere(p, "speedtest.open", '["wifi"]');
    assert.deepEqual(await listed(p), ["222", "100"], "after another tab opened a row");
  } finally {
    await p.close();
  }
});

test("an edited link to one of your own tests isn't shown as your saved result", async () => {
  const p = await b.page({ storage: { "speedtest.history": [`${packed(T)}_Desk`] } });
  try {
    await follow(p, `#r=${packed(T, 3)}`); // the link you shared, with 480 changed to 3
    const shows = { saved: (await headings(p)).includes("Saved result"), download: (await results(p)).Download };
    // Either their numbers as theirs, or your numbers as yours.
    assert.notDeepEqual(shows, { saved: true, download: "3.0 Mbps" });
  } finally {
    await p.close();
  }
});

test("plan speeds that mean nothing clear that direction only", async () => {
  const p = await b.page();
  const field = "section[aria-labelledby=results] label:first-child input";
  await p.fill("section[aria-labelledby=results] label:nth-child(2) input", "50");
  for (const typed of ["0", "", "abc", "1e400", "-0"]) {
    await p.fill(field, "1e3");
    assert.equal(await planLine(p), "Your plan: 1,000 Mbps down, 50.0 Mbps up", `before "${typed}"`);
    await p.fill(field, typed);
    assert.equal(await planLine(p), "Your plan: 50.0 Mbps up", `"${typed}"`);
    assert.deepEqual(await p.saved("speedtest.plan"), { download: 0, upload: 50 }, `"${typed}"`);
  }
  await p.close();
});

test("an impossible plan speed isn't shown as your plan, only to be gone later", async () => {
  const p = await b.page();
  try {
    const wrong: string[] = [];
    for (const typed of ["-5", "2000000"]) {
      await p.fill("section[aria-labelledby=results] label:first-child input", typed);
      const now = await planLine(p);
      await p.reload();
      const later = await planLine(p);
      if (now !== later) wrong.push(`${typed}: "${now}", and after a reload "${later}"`);
    }
    assert.deepEqual(wrong, []);
  } finally {
    await p.close();
  }
});

test("why a test failed is shown as plain text, and the saved tests stay", async () => {
  const p = await b.page({ storage: { "speedtest.history": [packed(T, 100)] } });
  const wait = (time: string) => `The server can't run a test right now. Try again in about ${time}.`;
  const failed = (why: string) => `The test couldn't finish (${why}). Check your connection and try again.`;
  const html = "<img src=x onerror=pwned=1>";
  const cases: [answer: object, says: string][] = [
    [{ message: html }, failed(html)],
    [{ message: "&lt;b&gt; {1+1} \u0000😀" }, failed("&lt;b&gt; {1+1} \u0000😀")],
    [{ message: "x", refusal: { reason: html, retryAfter: 60 } }, wait("1 minute")],
    [{ message: "x", refusal: { reason: "constructor", retryAfter: 7200 } }, wait("2 hours")],
  ];
  for (const [answer, says] of cases) {
    await start(p);
    await p.tell("engine", { type: "progress", progress: { phase: "download", value: 77, t: 100 } });
    await p.tell("engine", { type: "error", ...answer });
    await p.until((s) => document.querySelector<HTMLElement>(`${s} button`)!.innerText === "Run again", TEST);
    const name = JSON.stringify(answer);
    assert.equal(await p.eval((s) => document.querySelector(`${s} > [role=status]`)!.textContent, TEST), says, name);
    assert.deepEqual(await results(p), NOTHING, name);
    assert.deepEqual(await p.saved("speedtest.history"), [packed(T, 100)], name);
  }
  assert.equal(await p.eval(() => typeof (window as any).pwned), "undefined");
  await p.close();
});

test("a new result reads the same now, from the list, and after a reload", async () => {
  const p = await b.page();
  const { next } = seeded(3);
  const ping = (mid: number) => ({ median: mid, min: mid * 0.9, max: mid * 1.7 + 20, jitter: mid * next(), spikes: 1, count: 23 });
  // Just below where the number of decimals changes, then anything.
  const edges = [[0, 0, 0], [0.9951, 99.9451, 9.9451], [99.9451, 0.9951, 9.9499], [1e6, 1e6, 5e4], [1 / 3, 2 / 3, 1e-9]];
  for (let i = 0; i < 15; i++) {
    const [down, up, mid] = edges[i] ?? [1e4 ** next(), 1e3 ** next(), 1e3 ** next()];
    const raw = { ping: ping(mid!), download: down, upload: up, downloadPing: i % 3 ? ping(mid! + 5) : null, uploadPing: i % 4 ? ping(mid! + 9) : null };
    await p.skew(60_000);
    await measure(p, raw);
    const { text: _, ...live } = await reading(p);
    await p.eval(() => document.querySelector<HTMLElement>("a[data-at]")!.click());
    await p.until(() => location.hash !== "");
    await p.settle();
    const again = async (how: string) => {
      const { text: _, ...now } = await reading(p);
      assert.deepEqual(now, live, `${how}: ${JSON.stringify(raw)}`);
    };
    await again("from the list");
    if (i >= edges.length) continue;
    await p.reload();
    await again("after a reload");
  }
  await p.close();
});

test("marks for busy servers survive junk among them, and a new one saves only real tests", async () => {
  const p = await b.page({ storage: {
    "speedtest.history": [packed(T, 200), packed(T - DAY, 100)],
    "speedtest.crowded": `[null, "${T}", ${T}.5, -1, 1e999, {"at":${T}}, [${T}], ${T - DAY}, ${T - DAY}, 5]`,
  } });
  const marked = () => p.eval(() => [...document.querySelectorAll("a[data-at]")].flatMap((a) => (/Other tests were running/.test(a.parentElement!.textContent!) ? a.closest("tr")!.querySelector("td")!.innerText : [])));
  assert.deepEqual(await marked(), ["100"]);
  await measure(p, result({ download: 300, crowded: true }));
  assert.deepEqual(await marked(), ["300", "100"]);
  const newest = await p.eval(() => +document.querySelector<HTMLElement>("a[data-at]")!.dataset.at!);
  assert.deepEqual((await p.saved<number[]>("speedtest.crowded")).sort((a, b) => a - b), [T - DAY, newest]);
  await p.close();
});

test("a saved test with nothing to compare its speeds with still says what it is", async () => {
  const p = await b.page({ storage: { "speedtest.history": [packed(T, 0, 0), packed(T - DAY, 0, 0), packed(T - 2 * DAY, 0, 0)] } });
  try {
    await follow(p, `#r=${packed(T, 0, 0)}`);
    assert.equal(await p.text("section[aria-labelledby=opened] p:nth-of-type(2)"), "This is one of your earlier tests.");
  } finally {
    await p.close();
  }
});

test("a backup whose problem finder results don't fit says they weren't saved", async () => {
  const p = await b.page({ before: FULL("speedtest.finder") });
  try {
    const hours = [{ at: T, watched: 3_600_000, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 2, internetPing: 12 }];
    const finder = JSON.parse(found({ id: "home", made: T + 3_600_000, outages: [], hours }));
    await p.upload(`${HISTORY} input[type=file]`, JSON.stringify({ app: "speedtest", version: 1, tests: [], finder }));
    await p.until((s) => document.querySelector(`${s} .body > [role=status]`)!.textContent!.trim() !== "", HISTORY);
    assert.equal(await p.saved("speedtest.finder"), null);
    assert.match(await p.text("main"), /(couldn't|won't let the page) save/, await p.text(`${HISTORY} .body > [role=status]`));
  } finally {
    await p.close();
  }
});
