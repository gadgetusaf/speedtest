// What the list of tests and "Compare two tests" promise: every branch, and both sides of every limit.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MAX_FILE } from "../../web/backup.ts";
import { type Entry, encode } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const LIST = "section[aria-labelledby=history]";
const COMPARE = `${LIST} details details`;
const T = Date.UTC(2026, 5, 15, 9, 30); // June 15, 2026
const ping = (median: number, jitter = 1) => ({ median, min: median, max: median, jitter, spikes: 0, count: 20 });
/** `n` tests an hour apart, newest first; the newest is at T. */
const many = (n: number) => Array.from({ length: n }, (_, i) => entry(T - i * HOUR));
const at = (i: number) => T - i * HOUR;

/** The page with these tests, in English and UTC whatever this computer uses. */
async function list(entries: Entry[], { storage, ...o }: PageOptions = {}, zone = "UTC"): Promise<Page> {
  const p = await b.page({ open: ["history"], ...o, storage: { "speedtest.history": history(entries), ...storage } });
  await p.send("Emulation.setTimezoneOverride", { timezoneId: zone });
  await p.send("Emulation.setLocaleOverride", { locale: "en-US" });
  await p.reload(); // the language and zone count from the next opening
  return p;
}

const plain = (s: string) => s.replace(/\s+/g, " ").trim();
/** The times in the list, top to bottom. */
const times = (p: Page) => p.eval((l) => [...document.querySelectorAll<HTMLElement>(`${l} a[data-at]`)].map((a) => +a.dataset.at!), LIST);
/** Visible buttons of the list, but not the ones in its rows. */
const buttons = (p: Page) => p.eval((l) => [...document.querySelectorAll<HTMLElement>(`${l} button`)]
  .filter((x) => x.checkVisibility() && !x.closest("table")).map((x) => x.innerText.trim()), LIST);
/** Visible cells of each table within `inside`, row by row. */
const tables = (p: Page, inside: string) => p.eval((s) => [...document.querySelectorAll<HTMLTableElement>(`${s} table`)].filter((t) => t.checkVisibility())
  .map((t) => [...t.rows].map((r) => [...r.cells].filter((c) => c.checkVisibility()).map((c) => c.innerText.replace(/\s+/g, " ").trim()))), inside);
/** What the list last said, such as "Deleted 1 test. Undo". */
const said = async (p: Page) => plain(await p.eval((l) => [...document.querySelectorAll<HTMLElement>(`${l} [role=status]`)].filter((x) => !x.closest("details details details")).at(-1)!.innerText, LIST));
const focused = (p: Page) => p.eval(() => { const e = document.activeElement as HTMLElement; return e.dataset.at ? +e.dataset.at : e.innerText.trim(); });
const day = (hour: string) => `Delete test from Jun 15, 2026, ${hour}`;
/** The page's labels hold a narrow space that is awkward to type. */
const drop = async (p: Page, label: string) => {
  const real = await p.eval((l) => [...document.querySelectorAll("button")].map((x) => x.getAttribute("aria-label") ?? "").find((x) => x.replace(/\s/g, " ") === l), label);
  assert.ok(real, `no "${label}" button`);
  await p.click(real, LIST);
};
const pick = (p: Page, label: "Before" | "After", when: number) => p.fill(`${COMPARE} label:nth-of-type(${label === "Before" ? 1 : 2}) select`, `${when}`);
const picked = (p: Page) => p.eval((s) => [...document.querySelectorAll<HTMLSelectElement>(`${s} select`)].map((x) => +x.value), COMPARE);
/** Remembers downloads instead of saving them. */
const CATCH = `window.__files = []; { const blobs = new Map(); const make = URL.createObjectURL;
  URL.createObjectURL = (x) => { const u = make.call(URL, x); blobs.set(u, x); return u; };
  HTMLAnchorElement.prototype.click = function () { window.__files.push({ name: this.download, blob: blobs.get(this.href) }); }; }`;
const files = (p: Page) => p.eval(() => Promise.all((window as any).__files.map(async (f: any) => ({ name: f.name, type: f.blob.type, text: await f.blob.text() }))));

// A few pages at a time, each with its own storage, as opening them is most of the work.
describe("the list of tests", { concurrency: 3 }, () => {

test("what is offered depends on having no test, one, or two", async () => {
  const note = "Saved only in this browser. Clearing your browsing data removes them, and Safari may after a week without a visit, so back up any you want to keep.";
  for (const [n, says, offers, charts, compares] of [
    [0, "Tests you run will be listed here, saved only in this browser.", ["Restore a backup"], 0, 0],
    [1, note, ["Export CSV", "Back up", "Restore a backup", "Delete all"], 0, 0],
    [2, note, ["Export CSV", "Back up", "Restore a backup", "Delete all"], 1, 1],
  ] as const) {
    const p = await list(many(n));
    assert.equal(plain(await p.text(`${LIST} p`)), says, `${n} tests`);
    assert.deepEqual(await buttons(p), offers, `${n} tests`);
    assert.equal(await p.count(`${LIST} [role=img][aria-label^="Download and upload speed"]`), charts, `chart with ${n} tests`);
    assert.equal(await p.count(`${COMPARE} > summary`), compares, `compare with ${n} tests`);
    await p.close();
  }
});

test("the list shows 10, then 100 more at a time, and the button says how many", async () => {
  const more = (bs: string[]) => bs.filter((x) => x.startsWith("Show"));
  for (const [n, says] of [[10, []], [11, ["Show all 11"]], [110, ["Show all 110"]], [111, ["Show 100 more of 111"]], [1011, ["Show 100 more of 1,011"]]] as const) {
    const p = await list(many(n));
    assert.deepEqual([(await times(p)).length, more(await buttons(p))], [10, says], `${n} tests`);
    if (n === 11) {
      await p.click("Show all 11", LIST);
      await drop(p, day("9:30 AM"));
      assert.deepEqual([(await times(p)).length, more(await buttons(p))], [10, []], "deleting down to 10 leaves nothing to show or hide");
    }
    if (n === 111) {
      await p.click("Show 100 more of 111", LIST);
      assert.deepEqual([(await times(p)).length, more(await buttons(p))], [110, ["Show all 111", "Show latest 10"]]);
      await p.click("Show all 111", LIST);
      assert.deepEqual(await times(p), many(111).map((e) => e.at));
      assert.deepEqual(more(await buttons(p)), ["Show latest 10"]);
      await p.click("Show latest 10", LIST);
      assert.deepEqual([await times(p), more(await buttons(p))], [many(10).map((e) => e.at), ["Show 100 more of 111"]]);
    }
    await p.close();
  }
});

test("a row shows the test's own numbers, name and warning, and dashes for what wasn't measured", async () => {
  const p = await list([
    entry(at(0), { download: 1234.5, upload: 0.94, ping: ping(9.94), downloadPing: ping(20), uploadPing: ping(69.94) }, "Desk"),
    entry(at(1), { download: 99.94, upload: 99.95, ping: ping(9.95), downloadPing: null, uploadPing: null }),
  ], { storage: { "speedtest.crowded": [at(1)] } });
  assert.deepEqual((await tables(p, LIST))[0], [
    ["Test", "Down Mbps", "Up Mbps", "Ping ms", "Busy ping ms", "Grade", "Delete"],
    ["Jun 15, 2026, 9:30 AM Desk", "1,235", "0.94", "9.9", "70", "C", ""], // 60 added is no longer a B
    ["Jun 15, 2026, 8:30 AM Other tests were running", "99.9", "100", "10", "–", "–", ""],
  ]);
  await p.close();
});

test("a phone leaves out the pings and units but keeps the grade", async () => {
  const p = await list(many(1), { width: 390 });
  const [head, row] = (await tables(p, LIST))[0]!;
  assert.deepEqual(head, ["Test", "Down", "Up", "Grade", "Delete"]);
  assert.deepEqual(row, ["Jun 15, 2026, 9:30 AM", "480", "41.0", "A", ""]);
  await p.close();
});

test("a site that hides busy ping shows neither it nor the grade, in both tables", async () => {
  // As the server's -hide-busy-ping writes it into the page.
  const hide = `new MutationObserver(() => { const m = document.querySelector('meta[name="busy-ping"]'); if (m && m.content !== "hide") m.content = "hide"; }).observe(document, { childList: true, subtree: true });`;
  const p = await list([entry(at(0), {}, "Desk"), entry(at(1), { download: 90 }, "Attic")], { before: hide });
  assert.deepEqual((await tables(p, LIST)).slice(0, 2), [
    [["Typical result", "Down Mbps", "Up Mbps", "Tests"], ["Desk", "480", "41.0", "1"], ["Attic", "90.0", "41.0", "1"]],
    [["Test", "Down Mbps", "Up Mbps", "Ping ms", "Delete"], ["Jun 15, 2026, 9:30 AM Desk", "480", "41.0", "12", ""], ["Jun 15, 2026, 8:30 AM Attic", "90.0", "41.0", "12", ""]],
  ]);
  await p.click("Compare two tests", LIST);
  assert.deepEqual((await tables(p, COMPARE))[0]!.slice(1).map((r) => r[0]), ["Download", "Upload", "Ping", "Jitter"]);
  await p.close();
});

test("names are compared from the second name on, fastest first, by their typical test", async () => {
  const kitchen = [100, 900, 200].map((download, i) => entry(at(i), { download, upload: 10 + i, downloadPing: null, uploadPing: null }, "Kitchen"));
  const one = await list([...kitchen, entry(at(3))]);
  assert.equal((await tables(one, LIST)).length, 1, "one name has nothing to be compared with");
  assert.doesNotMatch(await one.text(LIST), /By name|All tests/);
  await one.close();
  const two = await list([...kitchen, entry(at(3)), entry(at(4), { download: 300 }, "Desk"), entry(at(5), { download: 400 }, "Desk")]);
  assert.deepEqual((await tables(two, LIST))[0], [
    ["Typical result", "Down Mbps", "Up Mbps", "Busy ping ms", "Tests"],
    ["Desk", "350", "41.0", "25", "2"],
    ["Kitchen", "200", "11.0", "–", "3"],
  ]);
  assert.deepEqual(await two.eval((l) => [...document.querySelectorAll(`${l} h3`)].map((h) => h.textContent), LIST), ["By name", "All tests"]);
  await two.close();
});

test("a busy server doesn't make a place look slow", async () => {
  const p = await list([
    entry(at(0), { download: 20 }, "Desk"), entry(at(1), { download: 400 }, "Desk"), entry(at(2), { download: 300 }, "Attic"),
  ], { storage: { "speedtest.crowded": [at(0)] } });
  assert.deepEqual((await tables(p, LIST))[0]!.slice(1).map((r) => [r[0], r[1], r.at(-1)]), [["Desk", "400", "1"], ["Attic", "300", "1"]]);
  assert.match(plain(await p.text(LIST)), /1 test made while others were testing is left out here\./);
  await p.close();
});

test("going back to the latest ten keeps the button in view", async () => {
  const p = await b.page({ storage: { "speedtest.history": history(many(110)) } });
  await p.resize(375, 600);
  await p.click("Show all 110", LIST);
  await p.eval((l) => [...document.querySelectorAll(`${l} button`)].find((x) => x.textContent === "Show latest 10")!.scrollIntoView({ block: "center" }), LIST);
  await p.click("Show latest 10", LIST);
  assert.equal(await focused(p), "Show all 110");
  const { top, bottom } = await p.eval(() => { const r = document.activeElement!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
  await p.close();
  assert.ok(top >= 0 && bottom <= 600, `${top} to ${bottom}`);
});

test("a row's link opens that test, marks only it, and never holds its name", async () => {
  const p = await list([entry(at(0), {}, "Desk"), entry(at(1), { download: 77 }, "Secret"), entry(at(2))]);
  const marked = () => p.eval(() => [...document.querySelectorAll<HTMLElement>("[data-at][aria-current=true]")].map((a) => +a.dataset.at!));
  assert.deepEqual(await marked(), []);
  await p.eval((t) => document.querySelector<HTMLElement>(`[data-at="${t}"]`)!.click(), at(1));
  await p.until(() => location.hash !== "");
  await p.settle();
  assert.deepEqual(await marked(), [at(1)]);
  assert.equal(await p.eval(() => location.hash), `#r=${encode(entry(at(1), { download: 77 }))}`);
  assert.match(await p.text("section[aria-labelledby=opened]"), /^Saved result/);
  // Deleting it closes it too.
  await drop(p, day("8:30 AM"));
  assert.equal(await p.eval(() => location.hash), "");
  assert.equal(await p.count("section[aria-labelledby=opened]"), 0);
  assert.deepEqual(await marked(), []);
  await p.close();
});

test("deleting says how many, offers Undo at once, and Undo brings back exactly what was there", async () => {
  const all = [entry(at(0), {}, "Desk"), entry(at(1), { download: 77 }, "Attic"), entry(at(2))];
  const before = JSON.parse(history(all));
  for (const [button, message, left, back] of [
    [day("8:30 AM"), "Deleted 1 test. Undo", [at(0), at(2)], at(1)],
    ["Delete all", "Deleted 3 tests. Undo", [], at(0)],
  ] as const) {
    const p = await list(all, { storage: { "speedtest.crowded": [at(1)] } });
    if (button === "Delete all") await p.click(button, LIST);
    else await drop(p, button);
    assert.equal(await said(p), message);
    assert.equal(await focused(p), "Undo", message);
    assert.deepEqual(await times(p), left, message);
    assert.equal((await p.saved("speedtest.history")).length, left.length, message);
    await p.click("Undo", LIST);
    assert.deepEqual(await p.saved("speedtest.history"), before, message);
    assert.deepEqual(await times(p), all.map((e) => e.at), message);
    assert.equal(await focused(p), back, `focus after undoing "${message}"`);
    assert.equal(await said(p), "", message);
    assert.match(await p.text(`${LIST} tr:has([data-at="${at(1)}"])`), /Attic\s+Other tests were running/, message);
    await p.close();
  }
});

test("Undo adds only tests that haven't come back by themselves, and keeps newer changes", async () => {
  const p = await list([entry(at(1), {}, "Old name"), entry(at(2)), entry(at(3))]);
  await p.click("Delete all", LIST);
  // Another tab adds a test, and one of the deleted ones under a new name.
  const other = [entry(at(0)), entry(at(1), {}, "New name")];
  await p.eval((h) => { localStorage.setItem("speedtest.history", h); dispatchEvent(new StorageEvent("storage")); }, history(other));
  await p.settle();
  await p.click("Undo", LIST);
  assert.deepEqual(await p.saved("speedtest.history"), JSON.parse(history([...other, entry(at(2)), entry(at(3))])));
  await p.close();
});

test("Undo moves focus to the newest row if the test it brings back is further down than the list shows", async () => {
  const p = await list(many(11));
  await drop(p, day("12:30 AM")); // the tenth
  await p.eval((h) => { localStorage.setItem("speedtest.history", h); dispatchEvent(new StorageEvent("storage")); },
    history([entry(T + HOUR), ...many(11).filter((e) => e.at !== at(9))]));
  await p.settle();
  await p.click("Undo", LIST);
  assert.equal((await p.saved("speedtest.history")).length, 12);
  assert.ok(!(await times(p)).includes(at(9)), "it is on row 11, out of sight");
  assert.equal(await focused(p), T + HOUR);
  await p.close();
});

test("restoring and deleting replace each other's message, and the latest can be undone", async () => {
  const p = await list([entry(at(0))]);
  const backup = (entries: Entry[]) => JSON.stringify({ app: "speedtest", version: 1, tests: entries.map((e) => encode(e, true)) });
  const restore = (entries: Entry[]) => p.upload(`${LIST} input[type=file]`, backup(entries));
  await restore(many(2));
  assert.equal(await said(p), "Added 1 test. 1 test is already here. Undo");
  await restore(many(4));
  assert.equal(await said(p), "Added 2 tests. 2 tests are already here. Undo");
  assert.equal(await p.eval((l) => document.querySelector<HTMLInputElement>(`${l} input[type=file]`)!.files!.length, LIST), 0, "the same file can be picked again");
  await drop(p, day("9:30 AM"));
  assert.equal(await said(p), "Deleted 1 test. Undo");
  await restore(many(4));
  assert.equal(await said(p), "Added 1 test. 3 tests are already here. Undo");
  assert.deepEqual(await times(p), many(4).map((e) => e.at));
  await p.close();
});

test("picking a wrong file after deleting doesn't take Undo away", async () => {
  const p = await list(many(2));
  await p.click("Delete all", LIST);
  await p.upload(`${LIST} input[type=file]`, "not a backup");
  const [message, offers] = [await said(p), await buttons(p)];
  await p.close();
  assert.match(message, /^That file isn't a backup from this site, or it's damaged\. Nothing was changed\./);
  assert.ok(offers.includes("Undo"), `only offers ${offers}`);
});

test("a file is read up to the size limit and not a byte over, and one that can't be opened changes nothing", async () => {
  const p = await list([entry(at(0))]);
  const text = JSON.stringify({ app: "speedtest", version: 1, tests: [encode(entry(at(1)))] });
  const restore = async (size: number) => {
    await p.eval((s, text, size) => {
      const e = document.querySelector<HTMLInputElement>(s)!;
      const d = new DataTransfer();
      d.items.add(new File([text.padEnd(size)], "backup.json"));
      e.files = d.files;
      e.dispatchEvent(new Event("change", { bubbles: true }));
    }, `${LIST} input[type=file]`, text, size);
    await p.until((s) => document.querySelector<HTMLInputElement>(s)!.files!.length === 0, `${LIST} input[type=file]`);
    return said(p);
  };
  assert.equal(await restore(MAX_FILE + 1), "That file isn't a backup from this site, or it's damaged. Nothing was changed.");
  assert.deepEqual(await times(p), [at(0)]);
  await p.eval(() => { (window as any).__text = File.prototype.text; File.prototype.text = () => Promise.reject(new DOMException("gone", "NotFoundError")); });
  assert.equal(await restore(1000), "That file couldn't be opened. Nothing was changed.");
  assert.deepEqual(await times(p), [at(0)]);
  await p.eval(() => { File.prototype.text = (window as any).__text; });
  assert.equal(await restore(MAX_FILE), "Added 1 test. Undo");
  assert.deepEqual(await times(p), [at(0), at(1)]);
  await p.close();
});

test("the CSV and the backup hold every test, not just the rows shown, in files named by local time", async () => {
  const all = many(12);
  all[11] = entry(at(11), {}, "Attic");
  // 20:05 on January 9 in UTC is 05:05 the next day in Tokyo.
  const clock = `window.__skew = ${Date.UTC(2027, 0, 9, 20, 5, 10)} - Date.now();`;
  const p = await list(all, { before: CATCH + clock, storage: { "speedtest.crowded": [at(11)] } }, "Asia/Tokyo");
  await p.click("Export CSV", LIST);
  await p.click("Back up", LIST);
  const [csv, backup] = await files(p);
  assert.deepEqual([csv.name, csv.type], ["speed-tests-2027-01-10-0505.csv", "text/csv"]);
  const lines = csv.text.trimEnd().split("\r\n");
  assert.deepEqual(lines.slice(1).map((l: string) => l.split(",")[0]), all.map((e) => new Date(e.at).toISOString()));
  assert.ok(/,"Attic",yes,,,\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,UTC\+09:00,$/.test(lines[12]), lines[12]);
  assert.ok(/,,,,,[\d-]+ [\d:]+,UTC\+09:00,$/.test(lines[1]), lines[1]);
  assert.deepEqual([backup.name, backup.type], ["speed-tests-backup-2027-01-10-0505.json", "application/json"]);
  const { tests, crowded } = JSON.parse(backup.text);
  assert.deepEqual([tests, crowded], [JSON.parse(history(all)), [at(11)]]);
  await p.close();
});

test("comparing starts with the two newest, and says better or worse in words too", async () => {
  const p = await list([
    entry(at(0), { download: 150, upload: 20, ping: ping(30, 1) }, "Cable"),
    entry(at(1), { download: 100, upload: 40, ping: ping(20, 9) }),
    entry(at(2), { download: 1, upload: 1 }),
  ]);
  await p.click("Compare two tests", LIST);
  assert.deepEqual(await picked(p), [at(1), at(0)]);
  assert.deepEqual(await p.eval((s) => [...document.querySelectorAll(`${s} label:first-of-type option`)].map((o) => o.textContent!.replace(/\s/g, " ")), COMPARE), [
    "Jun 15, 2026, 9:30 AM, Cable: 150 / 20.0 Mbps", "Jun 15, 2026, 8:30 AM: 100 / 40.0 Mbps", "Jun 15, 2026, 7:30 AM: 1.0 / 1.0 Mbps",
  ]);
  const rows = (await tables(p, COMPARE))[0]!.map((r) => r.map((c) => c.replace(/[▲▼] ?/, "")));
  assert.deepEqual(rows, [
    ["Measure", "Before", "After", "Change"],
    ["Download", "100 Mbps", "150 Mbps", "Better: 50% faster"],
    ["Upload", "40.0 Mbps", "20.0 Mbps", "Worse: 50% slower"],
    ["Ping", "20 ms", "30 ms", "Worse: 10 ms higher"],
    ["Jitter", "9.0 ms", "1.0 ms", "Better: 8.0 ms lower"],
    ["Ping while downloading", "20 ms", "20 ms", "About the same"],
    ["Ping while uploading", "25 ms", "25 ms", "About the same"],
  ]);
  assert.match(await p.text(COMPARE), /Two single tests can differ by luck\./);
  await p.close();
});

/** The "Change" column for each before and after, without the mark for better or worse. */
async function change(pairs: (readonly [was: Entry["result"], is: Entry["result"]])[]): Promise<string[][]> {
  const p = await list(pairs.flatMap(([was, is], i) => [{ at: at(2 * i), result: is }, { at: at(2 * i + 1), result: was }]));
  await p.click("Compare two tests", LIST);
  const all: string[][] = [];
  for (const i of pairs.keys()) {
    await pick(p, "After", at(2 * i));
    await pick(p, "Before", at(2 * i + 1));
    all.push((await tables(p, COMPARE))[0]!.slice(1, 5).map((r) => r[3]!.replace(/^[▲▼] ?(Better|Worse):/, "").trim()));
  }
  await p.close();
  return all;
}
const sample = (download: number, upload: number, idle: number, jitter: number) => entry(0, { download, upload, ping: ping(idle, jitter) }).result;

test("changes under 10%, or under 3 ms, read about the same", async () => {
  const same = "About the same";
  const cases = [
    [sample(100, 100, 20, 1), sample(109.9, 90.1, 22.9, 3.9), [same, same, same, same]],
    [sample(100, 100, 20, 1), sample(110, 90, 23, 4), ["10% faster", "10% slower", "3.0 ms higher", "3.0 ms higher"]],
    [sample(100, 100, 100, 50), sample(100, 100, 109, 45), [same, same, same, "5.0 ms lower"]],
    [sample(0, 0, 100, 0), sample(5, 0, 90, 0), ["5.0 Mbps faster", same, "10 ms lower", same]], // no percentage of zero
  ] as const;
  const got = await change(cases.map(([was, is]) => [was, is] as const));
  cases.forEach(([was, is, says], i) => assert.deepEqual(got[i], says, JSON.stringify([was, is])));
});

test("a change of exactly 10% counts at any speed", async () => {
  assert.deepEqual((await change([[sample(6, 6, 20, 1), sample(6.6, 5.4, 20, 1)]]))[0]!.slice(0, 2), ["10% faster", "10% slower"]);
});

test("picking one test twice asks for two, and a picked test that is deleted gives way to the newest", async () => {
  const p = await list(many(4));
  await p.click("Compare two tests", LIST);
  await pick(p, "After", at(2));
  await pick(p, "Before", at(2));
  assert.deepEqual(await picked(p), [at(2), at(2)]);
  assert.equal(plain(await p.text(`${COMPARE} [role=status]`)), "Pick two different tests.");
  await pick(p, "Before", at(3));
  assert.equal((await tables(p, COMPARE)).length, 1);
  await drop(p, day("6:30 AM")); // the one picked as Before
  assert.deepEqual(await picked(p), [at(0), at(2)], "After stays as picked");
  await drop(p, day("7:30 AM")); // and the one picked as After
  assert.deepEqual(await picked(p), [at(1), at(0)], "the two newest");
  await p.close();
});

});
