// Repeat the test, and the Wi-Fi check, given bad data, bad clocks and browsers that refuse things.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Result } from "../../engine/types.ts";
import { load } from "../../web/record.ts";
import { browser, type Page, type PageOptions } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

const MINUTE = 60_000;
const REPEAT = "section[aria-labelledby=repeat]";
const WIFI = "section[aria-labelledby=wifi]";
const LIMIT = 'input[aria-label="Alert limit, Mbps"]';
const ALERT = `${REPEAT} input[type=checkbox]`;
const ROOM = `${WIFI} input:not([type=radio])`;
const HISTORY = "speedtest.history";
const CHECK = "speedtest.wifi-check";
const ENTER = "Enter a limit to get alerts.";
const AGAIN = "Start a new check";

/** Holds back the page's one-second timers, so that only `beat` runs them. */
const HELD = `{
  const set = window.setInterval.bind(window), clear = window.clearInterval.bind(window), held = new Map(); let id = 1e6;
  window.setInterval = (f, ms, ...a) => { if (ms !== 1000) return set(f, ms, ...a); held.set(++id, f); return id; };
  window.clearInterval = (i) => { if (!held.delete(i)) clear(i); };
  window.__beat = () => [...held.values()].forEach((f) => f());
}`;
/** Notifications that are allowed, and are kept in __notes. */
const ALLOWED = `window.__notes = []; window.Notification = class { static permission = "granted"; constructor(title) { __notes.push(title); } };
  navigator.serviceWorker.getRegistration = async () => undefined;`;

const open = (o: PageOptions = {}, before = "") => b.page({ ...o, before: HELD + before });
const beat = (p: Page) => p.eval(() => { (window as any).__beat(); return new Promise<void>((r) => setTimeout(r, 0)); });
const started = (p: Page) => p.eval(() => (window as any).__workers.engine.length as number);
const buttons = (p: Page, inside: string) => p.eval((s) =>
  [...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].map((e) => `${e.innerText}${e.disabled ? " (off)" : ""}`), inside);
const field = (p: Page, s: string) => p.eval((s) => document.querySelector<HTMLInputElement>(s)!.value, s);

/** Answers the test that is running. */
const answer = (p: Page, message: unknown) => p.eval(async (message) => {
  const w = window as any;
  const redrawn = () => new Promise((r) => setTimeout(r, 0));
  for (let i = 0; w.__workers.engine.at(-1)?.ended !== false; i++) {
    if (i > 200) throw new Error("No test is running to answer");
    await redrawn();
  }
  w.__workers.engine.at(-1).tell(message);
  w.__skew += 1000; // tests are told apart by when they finished
  await redrawn();
}, message);
const finish = (p: Page, more: Partial<Result> = {}) => answer(p, { type: "done", result: result(more) });
const fail = (p: Page, message = "no reply") => answer(p, { type: "error", message });

/** Tests one spot of the Wi-Fi check, twice. */
async function spot(p: Page, button: string, ...downloads: [number, number]) {
  await p.click(button, WIFI);
  for (const download of downloads) await finish(p, { download });
}
/** What the Wi-Fi check concluded. */
const verdict = (p: Page) => p.eval((s) => document.querySelector<HTMLElement>(`${s} ol ~ [role=status]`)!.innerText.split(/\n+/).filter(Boolean), WIFI);

function random(seed: number) {
  return (max: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * max);
  };
}
/** Gives the page each history in turn, as another tab would, and reads something after each. */
const throughStorage = (p: Page, all: string[], read: () => unknown) => p.eval(`(async () => {
  const out = [];
  for (const h of ${JSON.stringify(all)}) {
    localStorage.setItem("${HISTORY}", h);
    window.dispatchEvent(new StorageEvent("storage"));
    await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); });
    out.push((${read})());
  }
  return out;
})()`) as Promise<any[]>;

// Each test has its own page and storage, so some can run at once.
describe("hostile input", { concurrency: 4 }, () => {
test("a limit that isn't a usable number asks for one, and marks nothing", async () => {
  const p = await open({ storage: { [HISTORY]: history([entry(Date.now() - HOUR)]) } }, ALLOWED);
  await p.fill(ALERT, true);
  await p.click("Start repeating", REPEAT);
  for (const typed of ["", "-0", "1e999", "fast"]) {
    await p.fill(LIMIT, "100");
    assert.ok(!(await p.text(REPEAT)).includes(ENTER), `100 is a limit, before "${typed}"`);
    await p.fill(LIMIT, typed);
    assert.ok((await p.text(REPEAT)).includes(ENTER), `"${typed}" should ask for a limit`);
    assert.equal(await field(p, LIMIT), "", `the field after "${typed}"`);
    await beat(p);
    await finish(p, { download: 0.5 });
    assert.ok(!(await p.text(REPEAT)).includes("Below your limit"), `"${typed}" marked a test`);
    await p.skew(30 * MINUTE);
  }
  assert.deepEqual(await p.eval("__notes"), []);
  await p.close();
});

test("a negative limit asks for a usable one", async () => {
  const p = await open({}, ALLOWED);
  try {
    await p.fill(ALERT, true);
    await p.fill(LIMIT, "-50");
    assert.ok((await p.text(REPEAT)).includes(ENTER), "-50 should ask for a limit");
  } finally {
    await p.close();
  }
});

test("the suggested limit is 70% of the middle of the ten newest tests, whatever they are", async () => {
  const pick = random(71);
  const now = Date.now();
  const cases = Array.from({ length: 150 }, () => {
    const most = [2, 30, 1000, 1_000_000][pick(4)]!;
    return Array.from({ length: 1 + pick(14) }, () => (pick(6) ? pick(most + 1) : 0));
  });
  const p = await open();
  const shown = await throughStorage(p, cases.map((c) => history(c.map((download, i) => entry(now - (i + 1) * HOUR, { download })))),
    () => document.querySelector<HTMLInputElement>('input[aria-label="Alert limit, Mbps"]')!.value);
  cases.forEach((c, i) => {
    const s = c.slice(0, 10).sort((x, y) => x - y);
    const middle = (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
    const want = middle * 0.7;
    const got = +shown[i];
    const near = want >= 10 ? 0.5 : 0.05;
    assert.ok(Math.abs(got - want) <= near + 1e-6, `newest first ${c}: suggested "${shown[i]}", not about ${want}`);
    assert.equal(shown[i] === "", want < 0.05, `newest first ${c}: "${shown[i]}"`);
  });
  await p.close();
});

test("slow tests are marked and repeating goes on when notifying fails or hangs", async () => {
  for (const [how, code] of [
    ["throws", `window.Notification = class { static permission = "granted"; constructor() { throw new TypeError("Illegal constructor"); } }; navigator.serviceWorker.getRegistration = async () => undefined;`],
    ["never answers", `window.Notification = class { static permission = "granted"; }; navigator.serviceWorker.getRegistration = () => new Promise(() => {});`],
  ] as const) {
    const p = await open({}, code);
    await p.fill(ALERT, true);
    await p.fill(LIMIT, "100");
    await p.click("Start repeating", REPEAT);
    for (const download of [7, 100, 8]) { // at the limit isn't below it
      await beat(p);
      await finish(p, { download });
      await p.skew(30 * MINUTE);
    }
    const text = await p.text(REPEAT);
    assert.match(text, /Below your limit: [^;]+, 7\.0 Mbps; [^;]+, 8\.0 Mbps\n/, how);
    assert.match(text, / 3 tests done\.$/m, how);
    await p.close();
  }
});

test("turning alerts off while the browser still asks leaves no word about blocking", async () => {
  const p = await open({}, `window.Notification = class { static permission = "default"; static requestPermission() { return new Promise((r) => (window.__reply = r)); } };`);
  try {
    await p.fill(ALERT, true);
    await p.fill(ALERT, false);
    await p.eval(() => (window as any).__reply("denied"));
    await p.settle();
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(s)!.checked, ALERT), false);
    assert.doesNotMatch(await p.text(REPEAT), /blocking notifications/);
  } finally {
    await p.close();
  }
});

test("with storage full, repeated tests are still counted, marked and listed", async () => {
  const p = await open({ storage: { [HISTORY]: history([entry(Date.now() - HOUR, {}, "Before")]) } },
    `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };`);
  await p.fill(ALERT, true);
  await p.fill(LIMIT, "50");
  await p.click("Start repeating", REPEAT);
  for (const download of [31, 32]) {
    await beat(p);
    await finish(p, { download });
    await p.skew(30 * MINUTE);
  }
  assert.match(await p.text(REPEAT), /, 31\.0 Mbps; [^;]+, 32\.0 Mbps\n[^]* 2 tests done\./);
  assert.equal(await p.count("[data-at]"), 3);
  assert.match(await p.text("section[aria-labelledby=history]"), /This browser won't let the page save anything/);
  await p.close();
});

test("after a long sleep one test runs, not all that were missed, and none past 12 hours", async () => {
  const p = await open();
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p);
  await p.skew(5 * HOUR);
  for (let i = 0; i < 3; i++) await beat(p);
  await finish(p);
  for (let i = 0; i < 3; i++) await beat(p);
  assert.equal(await started(p), 2, "tests run after sleeping 5 hours");
  await p.skew(1000 * HOUR);
  for (let i = 0; i < 3; i++) await beat(p);
  assert.equal(await started(p), 2, "tests run after sleeping past the end");
  assert.match(await p.text(REPEAT), /^Finished after 12 hours\. 2 tests done\.$/m);
  assert.deepEqual(await buttons(p, REPEAT), ["Start repeating"]);
  await p.close();
});

test("a clock that is set back doesn't hold up the next test", async () => {
  const p = await open();
  try {
    await p.click("Start repeating", REPEAT);
    await beat(p);
    await finish(p);
    await p.skew(-24 * HOUR); // the device's clock was a day ahead, and was put right
    await beat(p);
    await p.skew(31 * MINUTE);
    await beat(p);
    assert.equal(await started(p), 2, "tests started, 31 minutes after the first");
  } finally {
    await p.close();
  }
});

test("a clock that is set back doesn't make repeating go on past 12 hours", async () => {
  const p = await open();
  try {
    await p.click("Start repeating", REPEAT);
    await beat(p);
    await finish(p);
    await p.skew(-24 * HOUR);
    await beat(p);
    await p.skew(12 * HOUR + MINUTE);
    await beat(p);
    assert.match(await p.text(REPEAT), /^Finished after 12 hours\. 1 test done\.$/m);
  } finally {
    await p.close();
  }
});

test("tests that fail are counted apart, and their messages are only text", async () => {
  const p = await open();
  const nasty = `<img src=x onerror="window.__hit=1">`;
  await p.click("Start repeating", REPEAT);
  const says = ["0 tests done, 1 couldn't run.", "1 test done, 1 couldn't run.", "1 test done, 2 couldn't run."];
  for (const [i, end] of [() => fail(p, nasty), () => finish(p), () => fail(p, nasty)].entries()) {
    await beat(p);
    await end();
    assert.ok((await p.text(REPEAT)).includes(`. ${says[i]}`), `after ${i + 1}: ${await p.text(REPEAT)}`);
    await p.skew(30 * MINUTE);
  }
  assert.equal(await p.text(".meter [role=status]"), `The test couldn't finish (${nasty}). Check your connection and try again.`);
  assert.equal(await p.eval("document.querySelectorAll('main img').length + (window.__hit ?? 0)"), 0);
  await p.close();
});

/** The saved tests, as the page's own code reads them. */
async function savedTests(p: Page) {
  const text = await p.eval((k) => localStorage.getItem(k), HISTORY);
  return load({ getItem: () => text, setItem() {} });
}
/** Repeats once, names that test, repeats again, and says what the second one was saved as. */
async function carried(p: Page, name: string) {
  await p.click("Start repeating", REPEAT);
  await beat(p);
  await finish(p, { download: 301 });
  await p.fill(".meter input[list=names]", name);
  await p.skew(30 * MINUTE);
  await beat(p);
  await finish(p, { download: 302 });
  await p.click("Stop repeating", REPEAT);
  return (await savedTests(p)).find((e) => e.result.download === 302)!.name;
}

test("a saved test from the future doesn't lend its name to repeated ones", async () => {
  const p = await open({ storage: { [HISTORY]: history([entry(Date.now() + 1000 * HOUR, {}, "Office")]) } });
  try {
    assert.equal(await carried(p, "Kitchen"), "Kitchen");
  } finally {
    await p.close();
  }
});

test("a room name of any characters is shown as text and saved whole", async () => {
  const p = await open();
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  const names: [string, string][] = [
    ["<img src=x onerror=__hit=1>", "<img src=x onerror=__hit=1>"],
    [`  50%_%5F&lt; \t\u00a0 "],[" ${family} `, `50%_%5F&lt; "],[" ${family}`],
    ["\u{1F600}".repeat(40), "\u{1F600}".repeat(30)],
    ["\ud83dNook", "\ufffdNook"],
    [" \u3000 ", "Other room"],
  ];
  for (const [typed, want] of names) {
    await p.fill(ROOM, typed);
    await spot(p, "I'm there, test it", 100, 100);
    await spot(p, "I'm in the room, test it", 50, 50);
    assert.equal((await verdict(p))[0], `Your Wi-Fi loses speed on the way to “${want}”.`, JSON.stringify(typed));
    assert.deepEqual((await savedTests(p)).slice(0, 3).map((e) => e.name), [want, want, "By the router"], JSON.stringify(typed));
    await p.click(AGAIN, WIFI);
  }
  assert.equal(await p.eval("document.querySelectorAll('main img').length + (window.__hit ?? 0)"), 0);
  await p.close();
});

test("a saved check that is unreadable starts afresh", async () => {
  const p = await open();
  for (const saved of ["", "{", '{"cable":true,"room":"Attic"', "null", "7", '"near"', "[[1,2],[3,4]]", '{"cable":"true","room":["Attic"],"near":{"0":1,"length":2},"far":"12"}', '{"cable":1,"room":7,"near":["1","2"],"far":[null,[3]]}']) {
    await p.eval((k, v) => sessionStorage.setItem(k, v), CHECK, saved);
    await p.reload();
    assert.deepEqual(await buttons(p, WIFI), ["I'm there, test it", "I'm in the room, test it (off)"], saved);
    assert.equal(await field(p, ROOM), "", saved);
    assert.equal(await p.eval((s) => document.querySelector<HTMLInputElement>(`${s} input[type=radio]:checked`)!.parentElement!.innerText.trim(), WIFI), "Beside it, on Wi-Fi", saved);
  }
  await p.close();
});

test("a saved check keeps 30 characters of the room, and two real times for each spot", async () => {
  const at = Date.now() - HOUR;
  const tests = [100, 100, 10, 60, 60, 900].map((download, i) => entry(at + i * MINUTE, { download, upload: 40 }));
  const [n1, n2, n3, f1, f2, f3] = tests.map((e) => e.at);
  const p = await open({
    storage: { [HISTORY]: history(tests) },
    session: { [CHECK]: { cable: false, room: "W".repeat(200_000), near: ["x", n1, null, { at: n3 }, n2, n3], far: [`${f3}`, f1, [f3], f2, f3] } },
  });
  assert.deepEqual((await verdict(p)).slice(0, 2), [`Your Wi-Fi loses speed on the way to “${"W".repeat(30)}”.`, "Download is 40% lower there: 60.0 Mbps, against 100 by the router."]);
  await p.close();
});

test("a check whose tests aren't in the list asks for them again", async () => {
  const at = Date.now() - HOUR;
  const p = await open({
    storage: { [HISTORY]: history([entry(at), entry(at + MINUTE)]) },
    session: { [CHECK]: { cable: false, room: "Den", near: [at, at + MINUTE], far: [-1, 0.5] } },
  });
  assert.deepEqual(await buttons(p, WIFI), ["Test this spot again", "I'm in the room, test it", AGAIN]);
  assert.deepEqual(await verdict(p), []);
  await throughStorage(p, ['["1_broken'], () => 0); // another tab damages the list
  assert.deepEqual(await buttons(p, WIFI), ["I'm there, test it", "I'm in the room, test it (off)", AGAIN]);
  await p.click(AGAIN, WIFI);
  assert.deepEqual(await buttons(p, WIFI), ["I'm there, test it", "I'm in the room, test it (off)"]);
  await p.close();
});

test("the Wi-Fi check works to the end when nothing can be saved", async () => {
  for (const [how, code] of [
    ["blocked", `Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("no", "SecurityError"); } });`],
    ["full", `Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };`],
  ] as const) {
    const p = await open({}, code);
    await p.fill(ROOM, "Attic");
    await spot(p, "I'm there, test it", 200, 200);
    await spot(p, "I'm in the room, test it", 50, 50);
    assert.deepEqual((await verdict(p)).slice(0, 2), ["Your Wi-Fi loses speed on the way to “Attic”.", "Download is 75% lower there: 50.0 Mbps, against 200 by the router."], how);
    await p.close();
  }
});

test("a failed spot shows the reason as text, and starts over with two tests", async () => {
  const p = await open();
  const nasty = `<img src=x onerror="window.__hit=1">`;
  await spot(p, "I'm there, test it", 900, 900);
  await p.click("Test this spot again", WIFI);
  await finish(p, { download: 100 });
  await fail(p, nasty);
  assert.ok((await p.text(WIFI)).includes(`The test couldn't finish (${nasty}). Check your connection and try again.`), await p.text(WIFI));
  assert.equal(await p.eval("document.querySelectorAll('main img').length + (window.__hit ?? 0)"), 0);
  assert.deepEqual(await buttons(p, WIFI), ["I'm there, test it", "I'm in the room, test it (off)", AGAIN]);
  await spot(p, "I'm there, test it", 80, 80);
  await spot(p, "I'm in the room, test it", 40, 40);
  assert.equal((await verdict(p))[1], "Download is 50% lower there: 40.0 Mbps, against 80.0 by the router.");
  await p.close();
});

test("the longest room name fits on a phone", async () => {
  const at = Date.now() - HOUR;
  const p = await open({
    width: 320,
    storage: { [HISTORY]: history([500, 500, 5, 5].map((download, i) => entry(at + i * MINUTE, { download }))) },
    session: { [CHECK]: { cable: true, room: "W".repeat(30), near: [at, at + MINUTE], far: [at + 2 * MINUTE, at + 3 * MINUTE] } },
  });
  try {
    assert.equal(await p.eval("document.documentElement.scrollWidth"), 320, "width of the page");
  } finally {
    await p.close();
  }
});

test("verdicts agree with the speeds, for any speeds from zero up", async () => {
  const pick = random(2026);
  const at = Date.now() - HOUR;
  const plan = { download: 400, upload: 40 };
  const speeds = () => { const most = [3, 100, 1000, 1_000_000][pick(4)]!; return () => (pick(8) ? pick(most + 1) : 0); };
  const cases = Array.from({ length: 200 }, () => {
    const pair = () => { const s = speeds(); return [s(), s(), s(), s()]; }; // near, near, far, far
    return { download: pair(), upload: pair() };
  });
  const p = await open({
    storage: { "speedtest.plan": plan },
    session: { [CHECK]: { cable: false, room: "Den", near: [at, at + 1], far: [at + 2, at + 3] } },
  });
  const shown = await throughStorage(p, cases.map((c) => history([0, 1, 2, 3].map((i) => entry(at + i, { download: c.download[i], upload: c.upload[i] })))),
    () => document.querySelector<HTMLElement>("section[aria-labelledby=wifi] ol ~ [role=status]")!.innerText.split(/\n+/).filter(Boolean));
  let checked = 0;
  cases.forEach((c, i) => {
    const parts = (["download", "upload"] as const).map((key) => {
      const [n1, n2, f1, f2] = c[key] as [number, number, number, number];
      const [near, far] = [n1 + n2, f1 + f2]; // twice the usual speed
      return { name: key === "download" ? "Download" : "Upload", key, near, far, edge: 5 * (near - far) === near && near > 0, slower: 5 * (near - far) > near, clear: Math.max(f1, f2) < Math.min(n1, n2) };
    });
    if (parts.some((x) => x.edge)) return; // exactly a fifth lower could go either way
    checked++;
    const lost = parts.filter((x) => x.slower && x.clear);
    const headline = lost.length ? "Your Wi-Fi loses speed on the way to “Den”."
      : parts.some((x) => x.slower) ? "The tests varied too much to tell."
      : "“Den” is about as fast as beside the router.";
    const input = JSON.stringify(c);
    const [title, ...notes] = shown[i] as string[];
    assert.equal(title, headline, input);
    assert.doesNotMatch(notes.join(), /NaN|Infinity|undefined|null|-\d/, input);
    const drops = notes.flatMap((n) => n.match(/^(Download|Upload) is (\d+)% lower there/)?.slice(1).join(" ") ?? []);
    assert.deepEqual(drops.sort(), lost.map((x) => `${x.name} ${Math.round((1 - x.far / x.near) * 100)}`).sort(), input);
    const under = (share: number) => parts.filter((x) => x.near / 2 / plan[x.key] < share).map((x) => `${Math.round((x.near / 2 / plan[x.key]) * 100)}% of your plan's ${x.key} speed`).join(" and ");
    assert.ok(notes.at(-1)!.startsWith(under(0.7) ? `Even by the router you got ${under(0.7)}.` : under(0.9) ? `You got ${under(0.9)} by the router.` : "You got close to your plan's speed by the router"), `${input}: ${notes.at(-1)}`);
  });
  assert.ok(checked > 150, `only ${checked} were checked`);
  await p.close();
});
});
