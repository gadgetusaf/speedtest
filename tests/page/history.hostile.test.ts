// The list of tests and the comparison, given damaged, hostile and extreme data.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Entry, encode, MAX_ENTRIES, tidyName } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 5, 15, 12);
const LIST = "section[aria-labelledby=history]";
const STATUS = `${LIST} p[role=status]`;
const FILE = `${LIST} input[type=file]`;
const KEY = "speedtest.history";
const NOT_OURS = "That file isn't a backup from this site, or it's damaged. Nothing was changed.";
const NOT_SAVED = "This browser won't let the page save anything, so these will be gone when you close it.";

/** Keeps what the page would download, instead of downloading it. */
const CATCH = `window.__files = [];
  URL.createObjectURL = (blob) => { window.__files.push(blob); return "blob:kept"; };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (!this.download) click.call(this); };`;
/** Storage that is full while __full is true. */
const FULL = `window.__full = true; const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) { if (window.__full) throw new DOMException("full", "QuotaExceededError"); set.call(this, k, v); };`;

const start = (entries: Entry[], more: PageOptions = {}) => b.page({ ...more, storage: { [KEY]: history(entries), ...more.storage } });
const file = (tests: unknown[], more: object = {}) => JSON.stringify({ app: "speedtest", version: 1, tests, ...more });
const listed = (p: Page) => p.eval(() => [...document.querySelectorAll<HTMLElement>("[data-at]")].map((a) => Number(a.dataset.at)));
/** What each row says: when, its name and other notes, then its cells. */
const rows = (p: Page) => p.eval(() => [...document.querySelectorAll("[data-at]")].map((a) => ({
  at: Number((a as HTMLElement).dataset.at),
  notes: [...a.parentElement!.querySelectorAll("span")].map((s) => s.textContent),
  cells: [...a.closest("tr")!.querySelectorAll("td")].slice(0, -1).map((c) => c.textContent),
})));
const status = async (p: Page) => (await p.text(STATUS)).replace(/\s+/g, " ").trim();
/** Picks a file, and waits until the page is done with it and has emptied the field. */
async function restore(p: Page, content: string) {
  await p.upload(FILE, content);
  await p.until((s) => document.querySelector<HTMLInputElement>(s)!.files!.length === 0, FILE);
  await p.settle();
}
const lastFile = (p: Page) => p.eval(() => (window as any).__files.at(-1).text() as Promise<string>);
const names = (p: Page) => p.eval(() => {
  const t = [...document.querySelectorAll("table")].find((t) => t.querySelector("th")?.textContent === "Typical result");
  return [...(t?.querySelectorAll("tbody tr") ?? [])].map((r) => [r.querySelector("th")!.textContent, r.querySelector("td:last-child")!.textContent]);
});
/** The comparison: the picked times, and its table or what it says instead. */
const compared = (p: Page) => p.eval(async () => {
  const d = [...document.querySelectorAll("details")].findLast((d) => d.querySelector("summary")!.textContent === "Compare two tests")!;
  if (!d.open) { // it is filled only once it opens
    d.querySelector("summary")!.click();
    await new Promise((r) => setTimeout(r, 50));
  }
  const pick = (name: string) => Number([...d.querySelectorAll("label")].find((l) => l.textContent!.startsWith(name))!.querySelector("select")!.value);
  return {
    before: pick("Before"), after: pick("After"),
    rows: [...d.querySelectorAll("tbody tr")].map((r) => [...r.children].map((c) => c.textContent!.replace(/\s+/g, " ").trim())),
    says: [...d.querySelectorAll("[role=status] > p")].map((x) => x.textContent),
  };
});
const choose = (p: Page, which: "Before" | "After", at: number) => p.eval((which, at) => {
  const s = [...document.querySelectorAll("label")].find((l) => l.textContent!.startsWith(`${which} `) && l.querySelector("select"))!.querySelector("select")!;
  s.value = String(at);
  s.dispatchEvent(new Event("change", { bubbles: true }));
  return new Promise<void>((r) => setTimeout(r, 0));
}, which, at);
/** As when another tab saved this. */
const otherTab = async (p: Page, key: string, value: string) => {
  await p.eval((key, value) => {
    (window as any).__full = false;
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: value, storageArea: localStorage }));
  }, key, value);
  await p.settle();
};

/** The same "random" numbers every time. */
function seeded(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n), of: <X>(xs: readonly X[]) => xs[Math.floor(next() * xs.length)]! };
}

test("readable tests survive next to damaged, old and repeated ones", async () => {
  const [a, c, d] = [entry(T, {}, "Desk"), entry(T - HOUR), entry(T - 2 * HOUR)];
  const good = encode(a, true);
  const saved = [
    encode(d, true), 7, null, "", good.slice(0, -30), `0${good.slice(1)}`, { at: T + 1, result: a.result }, [good], good.replace("480", "NaN"),
    good.replace("480", "-480"), good.replace("480", "1e5"), encode(c, true), good, good,
  ];
  const p = await b.page({ storage: { [KEY]: saved } });
  assert.deepEqual(await listed(p), [a.at, c.at, d.at], "newest first, each once");
  await p.eval((at) => document.querySelector(`[data-at="${at}"]`)!.closest("tr")!.querySelector("button")!.click(), c.at);
  await p.settle();
  assert.deepEqual(await p.saved(KEY), [good, encode(d, true)], "saved after deleting one");
  await p.close();
});

test("saved data of the wrong kind leaves an empty list that still works", async () => {
  const p = await b.page();
  for (const bad of ["", "{", "null", "true", "12", '"text"', "{}", '{"length":3}', "[[[]]]", '["1_"', "\u0000", "\ud83c"]) {
    await p.eval((k, v) => localStorage.setItem(k, v), KEY, bad);
    await p.reload();
    const buttons = await p.eval((s) => [...document.querySelectorAll(`${s} .body button`)].map((x) => x.textContent), LIST);
    assert.deepEqual(buttons, ["Restore a backup"], `buttons with ${JSON.stringify(bad)}`);
    assert.equal(await p.text(`${LIST} .body p`), "Tests you run will be listed here, saved only in this browser.", JSON.stringify(bad));
  }
  await restore(p, file([encode(entry(T))]));
  assert.equal(await status(p), "Added 1 test. Undo");
  assert.deepEqual(await p.saved(KEY), [encode(entry(T))]);
  await p.close();
});

test("markup in names is shown as text everywhere", async () => {
  const [img, end] = ["<img src onerror=pwned=1>", "</option></select><b>x</b>"];
  const p = await start([entry(T, {}, img), entry(T - HOUR, {}, end), entry(T - 2 * HOUR, {}, "&lt;i&gt;&amp;")]);
  assert.deepEqual((await rows(p)).map((r) => r.notes), [[img], [end], ["&lt;i&gt;&amp;"]]);
  assert.deepEqual((await names(p)).map((n) => n[0]).sort(), ["&lt;i&gt;&amp;", end, img].sort());
  await p.click("Compare two tests");
  const options = await p.eval(() => [...document.querySelectorAll("label")].filter((l) => l.textContent!.startsWith("Before ")).flatMap((l) => [...l.querySelectorAll("option")].map((o) => o.textContent!)));
  assert.equal(options.length, 3);
  for (const [i, name] of [img, end, "&lt;i&gt;&amp;"].entries()) assert.ok(options[i]!.endsWith(`, ${name}: 480 / 41.0 Mbps`), `option ${i}: ${options[i]}`);
  assert.equal(await p.count(`${LIST} :is(img, b, script)`), 0);
  assert.equal(await p.eval(() => "pwned" in window), false);
  await p.close();
});

test("names that JavaScript objects already have are grouped like any other", async () => {
  const odd = ["__proto__", "constructor", "toString", "0"];
  const p = await start(odd.flatMap((n, i) => Array.from({ length: i + 1 }, (_, k) => entry(T - i * HOUR - k, { download: 400 - i * 100 }, n))));
  assert.deepEqual(await names(p), [["__proto__", "1"], ["constructor", "2"], ["toString", "3"], ["0", "4"]]);
  await p.close();
});

test("files that aren't backups are refused and change nothing", async () => {
  const p = await start([entry(T, {}, "Desk"), entry(T - HOUR)]);
  const was = await p.eval((k) => localStorage.getItem(k), KEY);
  const whole = file([encode(entry(T - 5 * HOUR))]);
  const files = {
    empty: "", "cut off": whole.slice(0, -2), "null": "null", number: "1", text: '"speedtest"', list: `[${whole}]`, "a later version": whole.replace('"version":1', '"version":2'),
    "version as text": whole.replace('"version":1', '"version":"1"'), "another app": whole.replace("speedtest", "speedtests"),
    "no tests": '{"app":"speedtest","version":1}', "tests as an object": '{"app":"speedtest","version":1,"tests":{"length":1}}', CSV: "time_utc,download_mbps\r\n", binary: "\u0000\u0001PK\u0003\ufffd",
  };
  for (const [what, content] of Object.entries(files)) {
    // Something else is said in between, so an old message can't pass for a new one.
    await restore(p, file([]));
    assert.equal(await status(p), "Nothing new to add.", `before ${what}`);
    await restore(p, content);
    assert.equal(await status(p), NOT_OURS, what);
    assert.deepEqual(await listed(p), [T, T - HOUR], what);
    assert.equal(await p.eval((k) => localStorage.getItem(k), KEY), was, what);
  }
  await p.close();
});

test("a partly damaged backup adds what it can and counts the rest", async () => {
  const mine = entry(T, { download: 100 }, "Mine");
  const p = await start([mine]);
  const theirs = entry(T, { download: 900 }, "Theirs");
  const fresh = [entry(T + HOUR, {}, "New"), entry(T - HOUR)];
  await restore(p, file([encode(theirs, true), "junk", encode(fresh[1]!, true), { at: 1 }, null, encode(fresh[0]!, true), encode(fresh[0]!, true).slice(0, 20)], {
    plan: { download: "<b>", upload: -5 }, crowded: "all", watches: { 0: {} }, finder: [[]],
  }));
  assert.equal(await status(p), "Added 2 tests. 1 test is already here. 4 tests couldn't be read. Undo");
  assert.deepEqual((await rows(p)).map((r) => [r.at, r.notes, r.cells[0]]), [[T + HOUR, ["New"], "480"], [T, ["Mine"], "100"], [T - HOUR, [], "480"]]);
  assert.deepEqual(await p.saved(KEY), [fresh[0]!, mine, fresh[1]!].map((e) => encode(e, true)));
  await p.close();
});

test("a file may have 5,000,000 bytes, and one byte more is refused unread", async () => {
  const p = await start([entry(T)]);
  const give = (text: string, size: number) => p.eval((s, text, size) => {
    const input = document.querySelector<HTMLInputElement>(s)!;
    const f = new File([text, " ".repeat(size - text.length)], "backup.json");
    const read = f.text.bind(f);
    (window as any).__read = 0;
    const d = new DataTransfer();
    d.items.add(f);
    input.files = d.files;
    input.files[0]!.text = () => { (window as any).__read++; return read(); };
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, FILE, text, size);
  await give(file([encode(entry(T - HOUR))]), 5_000_001);
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText.trim(), STATUS);
  assert.equal(await status(p), NOT_OURS);
  assert.equal(await p.eval(() => (window as any).__read), 0, "times read");
  await give(file([encode(entry(T - HOUR))]), 5_000_000);
  await p.until(() => document.querySelectorAll("[data-at]").length === 2);
  assert.equal(await status(p), "Added 1 test. Undo");
  await p.close();
});

test("a file that can't be opened is reported, and can be picked again", async () => {
  const p = await start([entry(T)], { before: "const text = Blob.prototype.text; window.__broken = true; Blob.prototype.text = function () { return window.__broken ? Promise.reject(new DOMException('gone', 'NotReadableError')) : text.call(this); };" });
  const backup = file([encode(entry(T - HOUR))]);
  await p.upload(FILE, backup);
  await p.until((s) => document.querySelector<HTMLElement>(s)!.innerText.trim(), STATUS);
  assert.equal(await status(p), "That file couldn't be opened. Nothing was changed.");
  assert.deepEqual(await listed(p), [T]);
  // With the file still in the field, picking it again would do nothing.
  assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.files!.length, FILE), 0, "files left in the field");
  await p.eval(() => { (window as any).__broken = false; });
  await restore(p, backup);
  assert.equal(await status(p), "Added 1 test. Undo");
  await p.close();
});

test("with storage blocked, tests can be restored, deleted and brought back", async () => {
  const p = await b.page({ before: "Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('no', 'SecurityError'); } });" });
  await restore(p, file([entry(T, {}, "Desk"), entry(T - HOUR)].map((e) => encode(e, true))));
  assert.equal(await status(p), "Added 2 tests. This browser couldn't save them, so they'll be gone when you close the page. Undo");
  assert.ok((await p.text(LIST)).includes(NOT_SAVED), "says that nothing is saved");
  await p.click("Delete all", LIST);
  assert.deepEqual(await listed(p), []);
  assert.equal(await status(p), "Deleted 2 tests. Undo");
  assert.equal(await p.eval(() => document.activeElement?.textContent), "Undo");
  await p.click("Undo", LIST);
  assert.deepEqual((await rows(p)).map((r) => [r.at, r.notes]), [[T, ["Desk"]], [T - HOUR, []]]);
  assert.equal(await p.eval(() => (document.activeElement as HTMLElement).dataset.at), String(T), "focus is on the test that came back");
  await p.close();
});

test("when storage is full the page says so, and saves everything once there is room", async () => {
  const p = await start([entry(T)], { before: FULL });
  await restore(p, file([encode(entry(T - HOUR)), encode(entry(T - 2 * HOUR))]));
  assert.deepEqual(await listed(p), [T, T - HOUR, T - 2 * HOUR]);
  assert.ok((await p.text(LIST)).includes(NOT_SAVED), "says that it isn't saved");
  assert.deepEqual(await p.saved(KEY), [encode(entry(T))], "what was saved is untouched");
  await p.eval(() => { (window as any).__full = false; });
  await restore(p, file([encode(entry(T - 3 * HOUR))]));
  assert.deepEqual(await p.saved(KEY), [0, 1, 2, 3].map((i) => encode(entry(T - i * HOUR))));
  assert.ok(!(await p.text(LIST)).includes(NOT_SAVED), "the warning is gone");
  await p.close();
});

test("picking a wrong file after deleting everything doesn't take Undo away", async () => {
  const p = await start([entry(T), entry(T - HOUR)]);
  await p.click("Delete all", LIST);
  await restore(p, "not a backup");
  const said = await status(p);
  const undo = await p.eval((s) => [...document.querySelectorAll(`${s} button`)].some((x) => x.textContent === "Undo"), LIST);
  await p.close();
  assert.ok(said.startsWith(NOT_OURS), said);
  assert.ok(undo, `no Undo; the page says: ${said}`);
});

test("another tab that ruins the saved tests doesn't break an open comparison", async () => {
  const all = [0, 1, 2, 3].map((i) => entry(T - i * HOUR, { download: 100 * (i + 1) }));
  const p = await start(all);
  await p.click("Compare two tests");
  await choose(p, "Before", all[3]!.at);
  await choose(p, "After", all[2]!.at);
  assert.deepEqual((await compared(p)).rows[0], ["Download", "400 Mbps", "300 Mbps", "▼ Worse:25% slower"]);
  // One picked test is now unreadable: the other stays, against the newest.
  await otherTab(p, KEY, JSON.stringify([...all.slice(0, 3).map((e) => encode(e)), encode(all[3]!).slice(5)]));
  const left = await compared(p);
  assert.deepEqual([left.before, left.after], [all[0]!.at, all[2]!.at]);
  await otherTab(p, KEY, JSON.stringify([encode(all[1]!)]));
  assert.deepEqual(await listed(p), [all[1]!.at]);
  assert.equal(await p.eval(() => [...document.querySelectorAll("summary")].some((s) => s.textContent === "Compare two tests")), false, "nothing to compare one test with");
  await otherTab(p, KEY, "{broken");
  assert.deepEqual(await listed(p), []);
  await p.close(); // fails if the page threw
});

test("the comparison starts with the two newest tests even if one is dated 1970", async () => {
  const p = await start([entry(2 * HOUR), entry(HOUR), entry(0)]);
  const c = await compared(p);
  await p.close();
  assert.deepEqual([c.before, c.after, c.rows.length], [HOUR, 2 * HOUR, 6], c.says.join(" "));
});

test("speeds of zero and of a million fit in the table, chart and comparison", async () => {
  const still = { median: 0, min: 0, max: 0, jitter: 0, spikes: 0, count: 1 };
  const slow = entry(T - HOUR, { download: 0, upload: 0, ping: still, downloadPing: null, uploadPing: null });
  const fast = entry(T, { download: 1_000_000, upload: 1_000_000, ping: { median: 100_000, min: 0, max: 100_000, jitter: 100_000, spikes: 0, count: 1 }, downloadPing: null, uploadPing: null });
  const heights = (p: Page) => p.eval(() => {
    const svg = [...document.querySelectorAll("svg[role=img]")].find((s) => s.getAttribute("aria-label")!.startsWith("Download and upload speed for your last"))!;
    const lines = [...svg.querySelectorAll("line")].map((l) => Number(l.getAttribute("y1")));
    return { top: Math.min(...lines), axis: Math.max(...lines), dots: [...svg.querySelectorAll("circle")].map((c) => Number(c.getAttribute("cy"))), paths: [...svg.querySelectorAll("path")].map((x) => x.getAttribute("d")!) };
  });
  const p = await start([fast, slow]);
  assert.deepEqual((await rows(p)).map((r) => r.cells), [["1,000,000", "1,000,000", "100,000", "–", "–"], ["0.00", "0.00", "0.0", "–", "–"]]);
  assert.deepEqual((await compared(p)).rows, [
    ["Download", "0.00 Mbps", "1,000,000 Mbps", "▲ Better:1,000,000 Mbps faster"], ["Upload", "0.00 Mbps", "1,000,000 Mbps", "▲ Better:1,000,000 Mbps faster"],
    ["Ping", "0.0 ms", "100,000 ms", "▼ Worse:100,000 ms higher"], ["Jitter", "0.0 ms", "100,000 ms", "▼ Worse:100,000 ms higher"],
  ]);
  const big = await heights(p);
  assert.deepEqual(big.dots, [big.axis, big.top, big.axis, big.top], "from the axis to the top line");
  await otherTab(p, KEY, history([slow, { ...slow, at: T - 2 * HOUR }]));
  const none = await heights(p);
  assert.deepEqual(none.dots, Array(4).fill(none.axis), "all on the axis");
  for (const d of [...big.paths, ...none.paths]) assert.match(d, /^M[\d.]+ [\d.]+L[\d.]+ [\d.]+$/);
  assert.deepEqual((await compared(p)).rows.map((r) => r[3]), Array(4).fill("About the same"));
  await p.close();
});

test("a full history of 5,000 can be deleted and brought back whole", async () => {
  const all = Array.from({ length: MAX_ENTRIES }, (_, i) => entry(T - i * 1000, { download: i }));
  const p = await start(all);
  const was = await p.eval((k) => localStorage.getItem(k), KEY);
  assert.deepEqual(await listed(p), all.slice(0, 10).map((e) => e.at));
  await p.click("Show 100 more of 5,000", LIST);
  assert.equal(await p.count("[data-at]"), 110);
  await p.click("Delete all", LIST);
  assert.deepEqual(await p.saved(KEY), []);
  await p.click("Undo", LIST);
  assert.equal(await p.eval((k) => localStorage.getItem(k), KEY) === was, true, "saved as before");
  await p.close();
});

test("only tests that are here are marked as run beside others, whatever the marks hold", async () => {
  const p = await start([entry(T), entry(T - HOUR), entry(T - 2 * HOUR)], {
    before: CATCH, storage: { "speedtest.crowded": ["x", null, {}, String(T), [T], -1, T - HOUR + 0.5, T - 9 * HOUR, T - HOUR, T - HOUR] },
  });
  assert.deepEqual((await rows(p)).map((r) => r.notes), [[], ["Other tests were running"], []]);
  await p.click("Export CSV", LIST);
  assert.deepEqual((await lastFile(p)).trim().split("\r\n").slice(1).map((r) => r.split(",")[15]), ["", "yes", ""]);
  await p.click("Back up", LIST);
  assert.deepEqual(JSON.parse(await lastFile(p)).crowded, [T - HOUR]);
  await p.close();
});

/** Names with everything that has a meaning in some format, and Unicode at its worst. */
function oddNames(seed: number, n: number): string[] {
  const r = seeded(seed);
  const parts = ["_", "%", "%5F", "%zz", '"', '""', ",", ";", "\r\n", "\t", "\\", "'", "=1+1", "+", "-", "@", "<b>", "&amp;", "#r=", "\u202e", "\u200d", "\u0000", "\u2028", "\ufeff", "é", "e\u0301", "漢", "👩‍👩‍👧", "🏠", "\ud83c", "\udfe0", " ", "a", "Z", "0"];
  return Array.from({ length: n }, () => tidyName(Array.from({ length: 1 + r.int(12) }, () => r.of(parts)).join("")));
}

test("any name survives a backup, deleting everything and restoring", async () => {
  const all = oddNames(1, 300).map((n, i) => entry(T - i * HOUR, { download: i }, n));
  const p = await start(all, { before: CATCH });
  await p.click("Back up", LIST);
  const backup = await lastFile(p);
  await p.click("Delete all", LIST);
  assert.deepEqual(await p.saved(KEY), []);
  await restore(p, backup);
  assert.equal(await status(p), "Added 300 tests. Undo");
  await p.click("Show 100 more of 300", LIST);
  await p.click("Show 100 more of 300", LIST);
  await p.click("Show all 300", LIST);
  const now = await rows(p);
  assert.equal(now.length, 300);
  for (const [i, e] of all.entries()) assert.deepEqual([now[i]!.at, now[i]!.notes], [e.at, e.name ? [e.name] : []], `test ${i}, named ${JSON.stringify(e.name)}`);
  await p.close();
});

test("no name can add a row, a column or a formula to the exported file", async () => {
  const all = [...["=1+1", "+1", "-1", "@SUM(A1)", '=1,"\r\n=2'].map(tidyName), ...oddNames(2, 300)].map((n, i) => entry(T - i * HOUR, {}, n));
  const p = await start(all, { before: CATCH });
  await p.click("Export CSV", LIST);
  const text = await lastFile(p);
  // Reads the file as a spreadsheet does, by RFC 4180.
  const table: string[][] = [[""]];
  for (let i = 0, quoted = false; i < text.length; i++) {
    const c = text[i]!, row = table.at(-1)!;
    if (quoted && c === '"' && text[i + 1] === '"') { row[row.length - 1] += '"'; i++; }
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === ",") row.push("");
    else if (!quoted && text.startsWith("\r\n", i)) { table.push([""]); i++; }
    else row[row.length - 1] += c;
  }
  assert.deepEqual(table.pop(), [""], "the file ends with a line break");
  const [head, ...body] = table;
  assert.equal(body.length, all.length, "rows");
  const at = head!.indexOf("name");
  for (const [i, e] of all.entries()) {
    const name = e.name ?? "";
    assert.equal(body[i]!.length, head!.length, `columns for ${JSON.stringify(name)}`);
    // A mark before each formula, also one that only starts where a spreadsheet splits at semicolons.
    assert.equal(body[i]![at], name.replace(/(^|[;,\t]"*)(?=[=+\-@])/g, "$1'"), `name ${JSON.stringify(name)}`);
    assert.equal(body[i]![0], new Date(e.at).toISOString(), `time for ${JSON.stringify(name)}`);
  }
  await p.close();
});
