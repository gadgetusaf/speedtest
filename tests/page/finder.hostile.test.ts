// The problem finder row with damaged, hostile, extreme and old data.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions } from "./browser.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const H = 3_600_000;
const DAY = 24 * H;
const T = Date.UTC(2027, 0, 15, 8);
const ROW = "section[aria-labelledby=finder]";
const KEY = "speedtest.finder";
const NOT_OURS = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";
const UNSAVED = "This browser couldn't save them, so they'll be gone when you close the page.";
const TAKEN = /^Results added\.$/;
const REPLACED = "These results are from another finder, so they replaced the ones here.";

type Odd = Record<string, unknown>;
const hour = (n: number, more: Odd = {}) => ({ at: T + n * H, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, ...more });
const outage = (at: number, seconds: number, fault = "line", more: Odd = {}) => ({ start: T + at, end: T + at + seconds * 1000, fault, ...more });
const results = (more: Odd = {}) => ({ app: "speedtest-finder", version: 1, id: "ABC", made: T + 3 * H, outages: [outage(H, 65)], hours: [hour(0), hour(1), hour(2)], ...more });
const file = (more: Odd = {}) => JSON.stringify(results(more));
/** As the page saves it. Written out here, as people have this in their browsers. */
const stored = (more: Odd = {}) => {
  const { id, made, outages, hours } = results(more);
  return { id, made, outages, hours: (hours as Odd[]).map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing]) };
};

/** One kind of space, as Intl uses several. */
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
async function open(o: PageOptions = {}): Promise<Page> {
  const p = await b.page({ open: ["finder"], ...o, before: `{
    const show = Date.prototype.toLocaleString;
    Date.prototype.toLocaleString = function (l, o) { return show.call(this, "en-US", { ...o, timeZone: "UTC" }); };
    const day = Date.prototype.toLocaleDateString;
    Date.prototype.toLocaleDateString = function (l, o) { return day.call(this, "en-US", { ...o, timeZone: "UTC" }); };
  } ${o.before ?? ""}` });
  return p;
}
const body = async (p: Page) => plain(await p.text(`${ROW} .body`));
const said = async (p: Page) => plain(await p.text(`${ROW} [role=status]`));
const raw = (p: Page) => p.eval((k) => localStorage.getItem(k), KEY);
/** Picks a file and waits until the page has dealt with it, which it shows by emptying the field. */
async function pick(p: Page, content: string, pad = 0): Promise<void> {
  const done = await p.eval(async (row, content, pad) => {
    const e = document.querySelector<HTMLInputElement>(`${row} input[type=file]`)!;
    const d = new DataTransfer();
    d.items.add(new File([content, " ".repeat(pad)], "results.json"));
    e.files = d.files;
    e.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 400 && e.files!.length; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 0));
    return e.files!.length === 0;
  }, ROW, content, pad);
  assert.ok(done, `the page never finished with ${content.slice(0, 80)}`);
}
const period = (p: Page, days: number) => p.fill(`${ROW} select`, `${days}`);
/** The rows of the list of outages, or of hours with trouble. */
const table = (p: Page, heading: string) => p.eval((row, heading) => {
  const t = [...document.querySelectorAll<HTMLTableElement>(`${row} table`)].find((t) => t.tHead!.rows[0]!.cells[0]!.textContent === heading);
  return t ? [...t.tBodies[0]!.rows].map((r) => [...r.cells].map((c) => c.textContent!.replace(/\s+/g, " ").trim())) : [];
}, ROW, heading);
/** Shapes in the timeline that are outside it or have no real size. */
const astray = (p: Page) => p.eval((row) => {
  const svg = document.querySelector(`${row} svg[role=img]`);
  if (!svg) return ["no timeline"];
  const width = Number(svg.getAttribute("width"));
  return [...svg.querySelectorAll("rect")].flatMap((r) => {
    const [x, w] = [r.getAttribute("x"), r.getAttribute("width")].map(Number) as [number, number];
    // Only the gray lines, which have no title, may run over by their least width.
    return x >= 0 && w >= 3 && x + w <= width + (r.querySelector("title") ? 0.01 : 3.01) ? [] : [`${r.outerHTML} in ${width}`];
  });
}, ROW);
/** Repeatable random numbers, 0 to 1. */
function dice(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test("files that aren't the finder's change nothing", async () => {
  const p = await open();
  await pick(p, file());
  const kept = await raw(p);
  const rest = async () => plain((await body(p)).replace(await said(p), ""));
  const shown = await rest();
  const bad: Record<string, string> = {
    "empty": "", "web page": "<!doctype html><title>Not found</title>", "null": "null", "list": `[${file()}]`,
    "version as text": file({ version: "1" }), "newer version": file({ version: 2 }), "the site's own backup": file({ app: "speedtest" }),
    "endless date": file().replace(`"made":${T + 3 * H}`, `"made":1e999`), "negative date": file({ made: -1 }), "date past the calendar": file({ made: 8.64e15 + 1 }),
    "no id": file({ id: "" }), "long id": file({ id: "a".repeat(65) }), "id with a line break": file({ id: "ABC\n" }), "id in other letters": file({ id: "АВС" }),
    "outages as object": file({ outages: { length: 1 } }), "hours all broken": file({ hours: [hour(0, { rounds: "1800" }), null, [hour(1)]] }),
    "all in __proto__": `{"__proto__":${file()}}`, "UTF-16": [...file()].join("\0"),
  };
  const random = dice(11);
  for (let i = 0; i < 10; i++) {
    const at = Math.floor(random() * file().length);
    bad[`cut off after ${at}`] = file({ id: "NEW" }).slice(0, at);
  }
  for (const [name, content] of Object.entries(bad)) {
    await pick(p, file()); // so that the message is new each time
    assert.equal(await said(p), "Results updated.", name);
    await pick(p, content);
    assert.equal(await said(p), NOT_OURS, name);
    assert.equal(await raw(p), kept, name);
    assert.equal(await rest(), shown, name);
  }
  await p.close();
});

test("the first results are called added, also after a bad file", async () => {
  const p = await open();
  await pick(p, "{");
  const first = await said(p);
  await pick(p, file());
  const second = await said(p);
  await p.close();
  assert.equal(first, NOT_OURS);
  assert.equal(second, "Results added.");
});

test("a damaged file doesn't take away the undo of a removal", async () => {
  const p = await open({ storage: { [KEY]: stored() } });
  await p.click("Remove results", ROW);
  assert.equal(await raw(p), null);
  await pick(p, file().slice(0, 100));
  assert.equal(await said(p), `${NOT_OURS} Undo`);
  await p.click("Undo", ROW);
  assert.match(await body(p), /Watched for 3 h: 1 outage, 1 min 5 s in total\. 1 from the line or provider\./);
  assert.deepEqual(await p.saved(KEY), stored());
  await p.close();
});

test("the size limit counts bytes, and is exact", async () => {
  const p = await open();
  const size = 5_000_000;
  const good = file();
  await pick(p, good, size + 1 - good.length);
  assert.equal(await said(p), NOT_OURS, "one byte too many");
  await pick(p, good, size - good.length);
  assert.match(await said(p), TAKEN, "exactly the limit");
  // 2 bytes a letter: too big, though it has only half as many letters.
  const wide = file({ note: "é".repeat(size / 2) });
  await pick(p, wide);
  assert.equal(await said(p), NOT_OURS, "too many bytes in few letters");
  await p.close();
});

test("a file that can't be read is reported, and the next one works", async () => {
  const p = await open({ before: `{
    const read = Blob.prototype.text; let first = true;
    Blob.prototype.text = function () { if (!first) return read.call(this); first = false; return Promise.reject(new DOMException("gone", "NotReadableError")); };
  }` });
  await pick(p, file());
  assert.equal(await said(p), NOT_OURS);
  await pick(p, file());
  assert.match(await said(p), TAKEN);
  await p.close();
});

test("a file saved again by an editor, with a mark in front and emoji inside, still opens", async () => {
  const p = await open();
  await pick(p, `\ufeff${JSON.stringify(results({ note: "👩‍👩‍👧 \u202e \ud800" }), null, "\t").replaceAll("\n", "\r\n")}\r\n`);
  assert.match(await said(p), TAKEN);
  assert.deepEqual(await p.saved(KEY), stored());
  await p.close();
});

test("markup in a file or in saved data is neither shown, run nor kept", async () => {
  const evil = `"><img src=x onerror="window.hit=1"><script>window.hit=1</script>`;
  const more = {
    [evil]: evil, outages: [outage(H, 65, "home", { offline: evil, vpn: evil, note: evil }), outage(2 * H, 5, evil), outage(2 * H + 1, 5, "constructor")],
    hours: [hour(0, { note: evil }), hour(1, { routerPing: evil }), hour(2, { steps: [[evil, 0, 0], [1, 0, 0], [1, 0, 0]] })],
  };
  const clean = [["Jan 15, 2027, 9:00 AM", "At home: this computer's Wi-Fi or cable, or the router", "1 min 5 s"]];
  const check = async (p: Page, how: string) => {
    assert.deepEqual(await table(p, "Started"), clean, how);
    assert.match(await body(p), /Watched for 2 h: 1 outage, 1 min 5 s in total\. 1 at home\./, how);
    assert.equal(await p.eval((row) => document.querySelectorAll(`${row} :is(img, script)`).length, ROW), 0, how);
    assert.equal(await p.eval("window.hit"), undefined, how);
  };
  const p = await open();
  await pick(p, file(more));
  await check(p, "file");
  assert.doesNotMatch((await raw(p))!, /img|script|constructor/);
  await p.close();
  const q = await open({ storage: { [KEY]: { ...stored(more), [evil]: evil } } });
  await check(q, "saved");
  await q.close();
});

test("damaged saved data counts as none, and can be replaced", async () => {
  const p = await open();
  const bad: Record<string, string> = {
    "not JSON": "{", "cut off": JSON.stringify(stored()).slice(0, -20), "number": "5", "text": `"${"x".repeat(50)}"`, "no hours": JSON.stringify({ ...stored(), hours: undefined }),
    "id is an object": JSON.stringify({ ...stored(), id: {} }), "date as text": JSON.stringify({ ...stored(), made: "2027-01-15" }), "outages gone": JSON.stringify({ ...stored(), outages: null }),
  };
  for (const [name, value] of Object.entries(bad)) {
    await p.eval((k, v) => localStorage.setItem(k, v), KEY, value);
    await p.reload();
    assert.match(await body(p), /How to get it Open its results$/, name);
  }
  await pick(p, file());
  assert.match(await said(p), TAKEN);
  assert.deepEqual(await p.saved(KEY), stored());
  await p.close();
});

test("saved hours of an older finder stay beside a newer one's, and broken ones are left out", async () => {
  const old = stored({ hours: [hour(0), hour(1), hour(2)] });
  const p = await open({ storage: { [KEY]: { ...old, hours: [...old.hours, [T + 3 * H], [T + 4 * H, "x"], 7, null, { at: T }] } } });
  const label = () => p.eval((row) => document.querySelector(`${row} svg[role=img]`)!.getAttribute("aria-label"), ROW);
  assert.match(await body(p), /Watched for 3 h: 1 outage,/);
  assert.equal(await label(), "Timeline of outages by where the problem was. The lists below have each one.");
  assert.deepEqual(await table(p, "Hour from"), []);
  await pick(p, file({ made: T + 5 * H, hours: [hour(3, { providerPing: 8, steps: [[1800, 0, 0], [1800, 90, 0], [1800, 90, 0]] })] }));
  assert.equal(await said(p), "Results updated.");
  assert.match(await body(p), /Watched for 4 h: 1 outage,.* In 1 of 1 hour at least 1% of pings got lost: 1 on the line to the provider\. In none of 1 hour at least 5% of pings took 60 ms longer than usual\./);
  assert.equal(await label(), "Timeline of outages, lost pings and slow pings by where the problem was. The lists below have each one.");
  assert.deepEqual(await table(p, "Hour from"), [["Jan 15, 2027, 11:00 AM", "On the line to the provider", "5.0% lost"]]);
  await p.close();
});

test("with storage blocked, results show and the page says they won't last", async () => {
  const p = await open({ before: `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });` });
  await p.eval((row) => { document.querySelector<HTMLDetailsElement>(`${row} details`)!.open = true; }, ROW);
  await pick(p, file());
  const text = await said(p);
  assert.ok(TAKEN.test(text.replace(` ${UNSAVED}`, "")) && text.endsWith(UNSAVED), text);
  assert.match(await body(p), /Watched for 3 h: 1 outage,/);
  await pick(p, file({ id: "OTHER" }));
  assert.equal(await said(p), `${REPLACED} ${UNSAVED} Undo`);
  await p.close();
});

/** Leaves room for only a few letters more. */
const fillUp = (p: Page) => p.eval(() => {
  let all = "";
  for (let n = 2 ** 23; n >= 1; n /= 2) {
    try { localStorage.setItem("full", all + "x".repeat(n)); all += "x".repeat(n); } catch { /* Too much. */ }
  }
});
test("with storage full, another finder's results show but the saved ones stay", async () => {
  const p = await open({ storage: { [KEY]: stored() } });
  await fillUp(p);
  await pick(p, file({ id: "OTHER", outages: [], hours: Array.from({ length: 50 }, (_, i) => hour(i)), made: T + 50 * H }));
  assert.equal(await said(p), `${REPLACED} ${UNSAVED} Undo`);
  assert.match(await body(p), /Watched for 2 days 2 h: no outages\./);
  assert.deepEqual(await p.saved(KEY), stored());
  await p.reload();
  assert.match(await body(p), /Watched for 3 h: 1 outage,/);
  await p.close();
});

test("undoing a removal says so if the results couldn't be saved again", async () => {
  const p = await open({ storage: { [KEY]: stored() } });
  await p.click("Remove results", ROW);
  await fillUp(p); // another tab, say
  await p.click("Undo", ROW);
  const [text, kept] = [await body(p), await raw(p)];
  await p.close();
  assert.match(text, /Watched for 3 h: 1 outage,/);
  assert.equal(kept, null);
  assert.match(text, /couldn't save/);
});

test("the first and last moments of the calendar are drawn and dated", async () => {
  const p = await open();
  const end = 8.64e15;
  await pick(p, file({ made: end, outages: [{ start: 0, end, fault: "unclear" }], hours: [hour(0, { at: 0 }), hour(0, { at: end - H })] }));
  await period(p, 0);
  assert.deepEqual(await table(p, "Started"), [["Jan 1, 1970, 12:00 AM", "Unclear: your router doesn't answer pings", "100000000 days"]]);
  assert.match(await body(p), /Results up to Sep 13, 275760, 12:00 AM, saved only in this browser\./);
  assert.deepEqual(await astray(p), []);
  assert.doesNotMatch(await body(p), /Invalid|NaN|Infinity|undefined/);
  await p.close();
});

test("nothing but zeros gives words, not broken numbers", async () => {
  const p = await open();
  await pick(p, file({ made: 0, outages: [{ start: 0, end: 0, fault: "dns" }], hours: [hour(0, { at: 0, watched: 0, rounds: 1, router: 0, provider: 0, routerPing: 0, internetPing: 0, providerPing: 0, steps: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] })] }));
  const text = await body(p);
  assert.match(text, /Nothing was watched in this period\./);
  assert.ok(text.endsWith("The router didn't answer reliably, so problems at home may be listed as unclear. The provider's first step didn't answer reliably, so problems there are listed as after your router. Results up to Jan 1, 1970, 12:00 AM, saved only in this browser."), text);
  assert.deepEqual(await table(p, "Started"), [["Jan 1, 1970, 12:00 AM", "Name lookups (DNS)", "1 s"]]);
  assert.deepEqual(await astray(p), []);
  await p.close();
});

test("a clock far ahead empties the short periods, and Everything still has it all", async () => {
  const p = await open();
  await pick(p, file({ made: T + 5000 * DAY }));
  for (const days of [30, 1, 7]) {
    await period(p, days);
    assert.match(await body(p), /Nothing was watched in this period\. Results up to Sep 23, 2040, 8:00 AM,/, `${days} days`);
    assert.equal(await p.count(`${ROW} :is(table, svg[role=img])`), 0, `${days} days`);
  }
  await period(p, 0);
  assert.match(await body(p), /Watched for 3 h: 1 outage, 1 min 5 s in total\./);
  assert.equal((await table(p, "Started")).length, 1);
  await p.close();
});

test("the same moment twice is listed once, as the file last had it", async () => {
  const p = await open();
  const lost = (n: number) => ({ steps: [[1800, 0, 0], [1800, n, 0], [1800, n, 0]], providerPing: 8 });
  await pick(p, file({ outages: [outage(H, 5, "home"), outage(0, 9, "dns"), outage(H, 65, "line")], hours: [hour(1, lost(900)), hour(0), hour(1, lost(180)), hour(0)] }));
  assert.match(await said(p), TAKEN);
  assert.deepEqual(await table(p, "Started"), [["Jan 15, 2027, 9:00 AM", "Modem, line or provider", "1 min 5 s"], ["Jan 15, 2027, 8:00 AM", "Name lookups (DNS)", "9 s"]]);
  assert.deepEqual(await table(p, "Hour from"), [["Jan 15, 2027, 9:00 AM", "On the line to the provider", "10% lost"]]);
  assert.match(await body(p), /Watched for 2 h: 2 outages, 1 min 14 s in total\./);
  await p.close();
});

test("far too many outages and hours are cut to the newest, and listed in parts", async () => {
  const p = await open();
  const hours = Array.from({ length: 2500 }, (_, i) => hour(i, { providerPing: 8, steps: [[1800, 0, 0], [1800, 90, 0], [1800, 90, 0]] }));
  await pick(p, file({ made: T + 2500 * H, hours, outages: Array.from({ length: 2300 }, (_, i) => outage(i * H, 1 + (i % 50))) }));
  await period(p, 0);
  assert.match(await body(p), /Watched for 91 days: 2000 outages,/);
  const latest = await table(p, "Started");
  assert.deepEqual([latest.length, latest[0]![2]], [8, "50 s"]);
  await p.click("Show all 2000", ROW);
  const all = await table(p, "Started");
  // The oldest one left is number 300 of 0 to 2299: 12.5 days after the first.
  assert.deepEqual([all.length, all.at(-1)], [2000, ["Jan 27, 2027, 8:00 PM", "Modem, line or provider", "1 s"]]);
  await p.click("Show latest 8", ROW);
  assert.deepEqual(await table(p, "Started"), latest);
  await p.click("Hours with lost or slow pings", ROW);
  assert.equal((await table(p, "Hour from")).length, 100);
  assert.match(await body(p), /These are the latest 100 of 2184\./);
  await p.close();
});

test("any mix of good and broken entries: the good ones are listed, drawn and there after a reload", async () => {
  const p = await open({ width: 360 });
  const random = dice(2027);
  const any = <V,>(of: V[]) => of[Math.floor(random() * of.length)]!;
  const faults = ["home", "line", "outside", "beyond", "unclear", "dns", "site"];
  for (let i = 0; i < 30; i++) {
    const good = Array.from({ length: Math.floor(random() * 9) }, (_, n) => outage(n * DAY + Math.floor(random() * DAY), Math.floor(random() * 2e5), any(faults), any([{}, { vpn: true }, { offline: true }])));
    const broken = Array.from({ length: 6 }, () => {
      const o: Odd = outage(Math.floor(random() * 9 * DAY), 5);
      o[any(["start", "end", "fault"])] = any<unknown>([null, "", "1", -1, 8.65e15, true, [], {}, "HOME"]);
      return o;
    });
    const hours = Array.from({ length: 1 + Math.floor(random() * 40) }, (_, n) => hour(n * 5 + Math.floor(random() * 5) + random() / 2, { watched: Math.floor(random() * H) + 1000 }));
    const bad = [hour(1, { lost: 1801 }), hour(2, { watched: -1 }), hour(3, { rounds: 0 }), hour(4, { at: null })];
    const content = file({ id: `F${i}`, made: T + any([0, 4 * DAY, 9 * DAY]), outages: [...good, ...broken].sort(() => random() - 0.5), hours: [...bad, ...hours] });
    const which = `file ${i}: ${content}`;
    await pick(p, content);
    await period(p, 0);
    const times = good.map((o) => o.start).sort((a, b) => b - a);
    const saved = await p.saved(KEY);
    assert.deepEqual(saved.outages.map((o: Odd) => o.start).reverse(), times, which);
    assert.deepEqual(saved.hours.map((h: number[]) => h[0]), hours.map((h) => h.at), which);
    assert.equal((await table(p, "Started")).length, Math.min(8, good.length), which);
    assert.match(await body(p), good.length ? new RegExp(`: ${good.length} outages?, `) : /: no outages\./, which);
    assert.deepEqual(await astray(p), [], which);
    if (i % 6 === 0) {
      const text = (await body(p)).replace(/Remove results .*?(?=Watched)/, "");
      await p.reload();
      await period(p, 0);
      assert.equal((await body(p)).replace(/Remove results .*?(?=Watched)/, ""), text, which);
    }
  }
  await p.close();
});
