// Order, time and failure: checks and plans that are saved, reloaded, interrupted,
// changed or repeated, and what the page shows after each.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import type { Result } from "../../engine/index.ts";
import { cleanPlan, loadPlan, NO_PLAN, type Plan, planText, savePlan } from "../../web/plan.ts";
import { type Entry, load, save } from "../../web/record.ts";
import { dataText } from "../../web/repeat.ts";
import { type Check, loadCheck, NEW_CHECK, saveCheck, wifiVerdict } from "../../web/wifi.ts";

const ping = { median: 12, min: 10, max: 15, jitter: 1, spikes: 0, count: 20 };
const result = (download: number, upload = 20): Result => ({ ping, download, upload, downloadPing: null, uploadPing: null });
const entry = (at: number, download: number, upload = 20): Entry => ({ at, result: result(download, upload) });

/** Storage that remembers, as a browser's does. */
function memory() {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
const holding = (text: string | null) => ({ getItem: () => text, setItem: () => assert.fail("loading must not write") });
const full = () => { throw new DOMException("full", "QuotaExceededError"); };
const blocked = { getItem: () => { throw new DOMException("blocked", "SecurityError"); }, setItem: full };
/** What a value looks like in storage. */
function textOf(write: (s: ReturnType<typeof memory>) => void): string {
  const s = memory();
  write(s);
  return [...s.kept.values()].join();
}

const FULL: Check = { cable: false, room: "Attic", near: [1000, 2000], far: [3000, 4000] };
const PLAN: Plan = { download: 500, upload: 20 };

// ---- The check in storage

test("a reload after any step of a check brings back that step", () => {
  const store = memory();
  const steps: [string, Partial<Check>][] = [
    ["cable chosen", { cable: true }], ["first test", { near: [1000] }], ["first spot done", { near: [1000, 2000] }],
    ["room named", { room: "Attic" }], ["third test", { far: [3000] }], ["all done", { far: [3000, 4000] }],
    ["first spot tested again", { near: [] }], ["new check", NEW_CHECK],
  ];
  let check = NEW_CHECK;
  for (const [step, change] of steps) {
    check = { ...check, ...change };
    saveCheck(store, check);
    assert.deepEqual(loadCheck(store), check, step);
  }
});

test("a check cut off anywhere while being saved starts afresh", () => {
  const text = textOf((s) => saveCheck(s, FULL));
  for (let n = 0; n < text.length; n++) assert.deepEqual(loadCheck(holding(text.slice(0, n))), NEW_CHECK, `cut after ${n} characters`);
});

test("a check starts afresh when storage can't be read", () => {
  assert.deepEqual(loadCheck(blocked), { cable: false, room: "", near: [], far: [] });
});

test("damage to one spot leaves the other spot's tests", () => {
  assert.deepEqual(loadCheck(holding('{"cable":true,"room":"Attic","near":[1000,2000],"far":"gone"}')), { cable: true, room: "Attic", near: [1000, 2000], far: [] });
  assert.deepEqual(loadCheck(holding('{"cable":true,"room":"Attic","near":null,"far":[3000,4000]}')), { cable: true, room: "Attic", near: [], far: [3000, 4000] });
});

test("damaged times don't take the place of good ones", () => {
  assert.deepEqual(loadCheck(holding('{"near":["1000",null,1000,{},2000],"far":[false,3000]}')), { ...NEW_CHECK, near: [1000, 2000], far: [3000] });
});

test("a check never comes back with more tests than a spot takes", () => {
  assert.deepEqual(loadCheck(holding('{"near":[1,2,3],"far":[4,5,6,7]}')), { ...NEW_CHECK, near: [1, 2], far: [4, 5] });
});

test("tests keep their order when the clock went back between them", () => {
  const store = memory();
  const check = { ...FULL, near: [9000, 1000], far: [8000, 500] };
  saveCheck(store, check);
  assert.deepEqual(loadCheck(store), check);
});

test("only a real yes means the first spot was on a cable", () => {
  for (const cable of ['"false"', '"true"', "1", "{}", "null"]) assert.equal(loadCheck(holding(`{"cable":${cable}}`)).cable, false, cable);
});

test("an untidy room name is tidied on reload, and stays put on the next", () => {
  const store = memory();
  saveCheck(store, { ...FULL, room: `  Top\n floor  🛏️${"x".repeat(40)}` });
  const once = loadCheck(store);
  assert.equal(once.room, `Top floor 🛏️${"x".repeat(18)}`);
  saveCheck(store, once);
  assert.deepEqual(loadCheck(store), once);
});

test("a full store is reported when saving a check, and the older one survives", () => {
  const store = memory();
  saveCheck(store, FULL);
  assert.throws(() => saveCheck({ ...store, setItem: full }, NEW_CHECK), { name: "QuotaExceededError" });
  assert.deepEqual(loadCheck(store), FULL);
});

test("plan, check and history share a store without overwriting each other", () => {
  const writes: [string, (s: ReturnType<typeof memory>) => unknown][] = [
    ["plan", (s) => savePlan(s, PLAN)], ["check", (s) => saveCheck(s, FULL)], ["history", (s) => save(s, [entry(1000, 480)])],
  ];
  for (const order of [writes, writes.toReversed()]) {
    const store = memory();
    for (const [, write] of order) write(store);
    const said = order.map(([name]) => name).join(", ");
    assert.deepEqual(loadPlan(store), PLAN, said);
    assert.deepEqual(loadCheck(store), FULL, said);
    assert.deepEqual(load(store), [entry(1000, 480)], said);
  }
});

// ---- The plan in storage

test("each change to a plan replaces the one before, down to none", () => {
  const store = memory();
  for (const plan of [PLAN, { download: 0, upload: 20 }, { download: 0.5, upload: 0 }, NO_PLAN]) {
    savePlan(store, plan);
    assert.deepEqual(loadPlan(store), plan, JSON.stringify(plan));
  }
});

test("a plan cut off anywhere while being saved counts as none", () => {
  const text = textOf((s) => savePlan(s, PLAN));
  for (let n = 0; n < text.length; n++) assert.deepEqual(loadPlan(holding(text.slice(0, n))), NO_PLAN, `cut after ${n} characters`);
});

test("there is no plan when storage can't be read", () => {
  assert.deepEqual(loadPlan(blocked), { download: 0, upload: 0 });
});

test("a full store is reported when saving a plan, and the older one survives", () => {
  const store = memory();
  savePlan(store, PLAN);
  assert.throws(() => savePlan({ ...store, setItem: full }, NO_PLAN), { name: "QuotaExceededError" });
  assert.deepEqual(loadPlan(store), PLAN);
});

test("damage to one direction of a plan leaves the other", () => {
  assert.deepEqual(loadPlan(holding('{"download":"500","upload":20}')), { download: 0, upload: 20 });
  assert.deepEqual(loadPlan(holding('{"download":500}')), { download: 500, upload: 0 });
});

test("a cleaned plan is a copy, so later changes to the source don't reach it", () => {
  const source = { download: 500, upload: 20, note: "from a file" };
  const plan = cleanPlan(source);
  source.download = 1;
  assert.deepEqual(plan, PLAN);
});

test("the plan line follows each change to the plan", () => {
  const r = result(250, 20);
  const said = [PLAN, { download: 1000, upload: 20 }, { download: 1000, upload: 0 }, NO_PLAN, PLAN].map((p) => planText(r, p));
  const first = "You got 50% of the download speed and 100% of the upload speed you pay for.";
  assert.deepEqual(said, [first, "You got 25% of the download speed and 100% of the upload speed you pay for.", "You got 25% of the download speed you pay for.", null, first]);
});

test("a direction that moved nothing is 0% of the plan, not left out", () => {
  assert.equal(planText(result(500, 0), PLAN), "You got 100% of the download speed and 0% of the upload speed you pay for.");
});

// ---- The verdict

const verdict = (near: Result[], far: Result[], check: Partial<Check> = {}, plan = NO_PLAN) => wifiVerdict(near, far, { ...NEW_CHECK, room: "Attic", ...check }, plan);
const TIP = "Try moving the router closer or into the open, or add a mesh unit or access point near that room.";
const ASK = "Enter your plan's speeds under “All the numbers” to see whether your provider delivers them.";

test("there is no verdict until both spots are finished, whichever is short", () => {
  for (const near of [0, 1, 2]) for (const far of [0, 1, 2]) {
    const v = verdict(Array(near).fill(result(500)), Array(far).fill(result(100)));
    assert.equal(v !== null, near === 2 && far === 2, `${near} near, ${far} far`);
  }
});

test("the order of the tests at a spot doesn't change the verdict", () => {
  const [a, b, c, d] = [result(480, 30), result(520, 40), result(90, 12), result(110, 10)];
  const want = {
    headline: "Your Wi-Fi loses speed on the way to “Attic”.",
    notes: ["Download is 80% lower there: 100 Mbps, against 500 by the router.", "Upload is 69% lower there: 11.0 Mbps, against 35.0 by the router.", TIP, ASK],
  };
  for (const near of [[a, b], [b, a]]) for (const far of [[c, d], [d, c]]) {
    assert.deepEqual(verdict(near, far), want, [...near, ...far].map((r) => r.download).join());
  }
});

test("the verdict leaves its tests, check and plan alone, so asking twice agrees", () => {
  const near = Object.freeze([result(520), result(480)]) as Result[];
  const far = Object.freeze([result(110), result(90)]) as Result[];
  const check = Object.freeze({ ...FULL });
  const plan = Object.freeze({ ...PLAN });
  const first = wifiVerdict(near, far, check, plan);
  assert.equal(first?.headline, "Your Wi-Fi loses speed on the way to “Attic”.");
  assert.deepEqual(wifiVerdict(near, far, check, plan), first);
  assert.deepEqual([...near, ...far].map((r) => r.download), [520, 480, 110, 90]);
});

test("a plan entered after the check changes only the last note", () => {
  const [near, far] = [[result(500), result(500)], [result(490), result(495)]];
  const same = "Distance from the router isn't what's slowing you down there.";
  const lasts: [Plan, string][] = [
    [NO_PLAN, ASK],
    [PLAN, "You got close to your plan's speed by the router, so your provider looks fine."],
    [{ download: 1000, upload: 40 }, "Even by the router you got 50% of your plan's download speed and 50% of your plan's upload speed. To see whether that's your provider, repeat the first step on a cable."],
  ];
  for (const [plan, last] of lasts) {
    assert.deepEqual(verdict(near, far, {}, plan), { headline: "“Attic” is about as fast as beside the router.", notes: [same, last] }, JSON.stringify(plan));
  }
});

test("repeating the check on a cable turns the advice to the provider", () => {
  const spots = [[result(200), result(200)], [result(195), result(195)]] as const;
  assert.deepEqual(verdict([...spots[0]], [...spots[1]], { cable: true, room: "" }, PLAN), {
    headline: "“Other room” is about as fast as the cable.",
    notes: ["Wi-Fi isn't what's slowing you down there.", "Even on the cable you got 40% of your plan's download speed. That points to your provider or the router itself, though this site's server can also be the limit."],
  });
});

test("a room as fast as the router's worst moment is not a clear loss", () => {
  assert.deepEqual(verdict([result(200), result(100)], [result(100), result(100)]), {
    headline: "The tests varied too much to tell.", notes: ["Pause other downloads and streams, then test both spots again.", ASK],
  });
});

test("one bad moment in the room is not a clear loss either", () => {
  assert.equal(verdict([result(500), result(500)], [result(10), result(500)])?.headline, "The tests varied too much to tell.");
});

test("uploads that varied don't hide a clear loss of download", () => {
  assert.deepEqual(verdict([result(500, 40), result(500, 10)], [result(250, 12), result(250, 12)]), {
    headline: "Your Wi-Fi loses speed on the way to “Attic”.", notes: ["Download is 50% lower there: 250 Mbps, against 500 by the router.", TIP, ASK],
  });
});

test("the bigger loss is named first", () => {
  const notes = verdict([result(500, 40), result(500, 40)], [result(350, 10), result(350, 10)])?.notes;
  assert.deepEqual(notes?.slice(0, 2), ["Upload is 75% lower there: 10.0 Mbps, against 40.0 by the router.", "Download is 30% lower there: 350 Mbps, against 500 by the router."]);
});

test("a room where nothing got through has lost everything", () => {
  assert.equal(verdict([result(500), result(500)], [result(0), result(0)], { cable: true })?.notes[0], "Download is 100% lower there: 0.00 Mbps, against 500 on the cable.");
});

test("a loss of exactly a fifth counts as a loss", () => {
  assert.equal(verdict([result(100), result(100)], [result(80), result(80)])?.headline, "Your Wi-Fi loses speed on the way to “Attic”.");
});

// ---- Data used by repeating

test("the estimate follows the interval: 48, 24 or 12 tests in 12 hours", () => {
  const said = [15, 30, 60, 15].map((m) => dataText(result(400, 100), m));
  const text = (total: string) => `At your last speeds, that's up to 660 MB a test, or ${total} over 12 hours.`;
  assert.deepEqual(said, [text("32 GB"), text("16 GB"), text("7.9 GB"), text("32 GB")]);
});

test("tests too small to count still add up over the hours", () => {
  assert.match(dataText(result(1, 1), 15), /under 10 MB a test, or 130 MB over 12 hours\.$/);
});

// ---- What the page shows after a reload. Rendered by Svelte without a browser.

const base = new URL("../../web/", import.meta.url);
/** As the address of a module, with the components that it uses. */
function address(name: string): string {
  const { js } = compile(readFileSync(new URL(name, base), "utf8"), { generate: "server", filename: name });
  // A data: module has no folder, so its imports need whole addresses.
  const code = js.code.replace(/(from\s+|import\s+)(['"])([^'"]+)\2/g, (_, how: string, q: string, to: string) =>
    `${how}${q}${to.endsWith(".svelte") ? address(to) : to.startsWith(".") ? new URL(to, base).href : import.meta.resolve(to)}${q}`);
  return `data:text/javascript,${encodeURIComponent(code).replaceAll("'", "%27")}`;
}
const component = async (name: string) => (await import(address(name))).default;
const [WifiCheck, Repeat, PlanForm] = await Promise.all(["WifiCheck.svelte", "Repeat.svelte", "PlanForm.svelte"].map(component));
const html = (what: unknown, props: object) => render(what as Parameters<typeof render>[0], { props }).body.replace(/<!--.*?-->/g, "");
const plain = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
/** Each button's words, and whether it can be pressed. */
const buttons = (page: string) => [...page.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)].map((m) => `${plain(m[2]!)}${/\s(disabled|aria-disabled="true")/.test(m[1]!) ? " (off)" : ""}`);

const HISTORY = [entry(4000, 110), entry(3000, 90), entry(2000, 520), entry(1000, 480)];
/** The Wi-Fi check as it opens with `storage` as the browser's session. */
function open(storage: PropertyDescriptor, props: object = {}): string {
  const old = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, ...storage });
  try {
    return html(WifiCheck, { entries: HISTORY, crowded: new Set(), plan: NO_PLAN, busy: false, message: "", run: async () => null, stop() {}, report() {}, ...props });
  } finally {
    if (old) Object.defineProperty(globalThis, "sessionStorage", old);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
}
const reload = (check: Partial<Check>, props: object = {}) => {
  const value = memory();
  saveCheck(value, { ...NEW_CHECK, ...check });
  return open({ value }, props);
};
const [AGAIN, NEAR, FAR, RESET] = ["Test this spot again", "I'm there, test it", "I'm in the room, test it", "Start a new check"];
const LOST = "Your Wi-Fi loses speed on the way to “Attic”.";

test("page: reloading at each point offers the right next step", () => {
  const cases: [string, Partial<Check>, string[]][] = [
    ["nothing yet", {}, [NEAR, `${FAR} (off)`]],
    ["half of the first spot", { near: [1000] }, [NEAR, `${FAR} (off)`, RESET]],
    ["first spot done", { near: [1000, 2000] }, [AGAIN, FAR, RESET]],
    ["half of the room", { near: [1000, 2000], far: [3000] }, [AGAIN, FAR, RESET]],
    ["all done", FULL, [AGAIN, AGAIN, RESET]],
  ];
  for (const [when, check, want] of cases) assert.deepEqual(buttons(reload(check)), want, when);
});

test("page: a finished check shows its verdict again, where screen readers hear it", () => {
  const status = reload(FULL).split('<div role="status">')[1];
  assert.ok(status, "no status region");
  assert.ok(plain(status).startsWith(`${LOST} Download is 80% lower there: 100 Mbps, against 500 by the router. ${TIP} ${ASK}`), plain(status));
});

test("page: deleting a test from the history takes back the verdict and the step", () => {
  const page = reload(FULL, { entries: HISTORY.filter((e) => e.at !== 1000) });
  assert.ok(!page.includes(LOST), "verdict still shown");
  assert.deepEqual(buttons(page), [NEAR, `${AGAIN} (off)`, RESET]);
});

test("page: tests are found by time, even if the clock went back during the check", () => {
  // The room was tested last, but the clock says it was first.
  const entries = [entry(9000, 520), entry(8000, 480), entry(2000, 110), entry(1000, 90)];
  assert.match(plain(reload({ room: "Attic", near: [8000, 9000], far: [1000, 2000] }, { entries })), /Download is 80% lower there: 100 Mbps, against 500 by the router\./);
});

test("page: the check opens when the browser blocks its storage", () => {
  const fresh = open({ value: memory() });
  assert.equal(open({ value: blocked }), fresh, "reading fails");
  assert.equal(open({ get: () => blocked.getItem() }), fresh, "even naming it fails");
});

test("page: while another test runs, no spot can start but the verdict stays", () => {
  const page = reload(FULL, { busy: true });
  assert.deepEqual(buttons(page), [`${AGAIN} (off)`, `${AGAIN} (off)`, RESET]);
  assert.ok(page.includes(LOST), "verdict gone");
});

test("page: how the first spot was connected is locked once it has a test", () => {
  const locked = (page: string) => /<fieldset[^>]*\sdisabled/.test(page);
  assert.deepEqual([{}, { near: [1000] }, FULL].map((c) => locked(reload(c))), [false, true, true]);
});

test("page: the room's name comes back, safely, and is locked once it has a test", () => {
  const box = (c: Partial<Check>) => {
    const [, value, rest] = reload({ room: '"><b>Den', near: [1000, 2000], ...c }).match(/Room name\s*<input value="([^"]*)"([^>]*)>/) ?? [];
    return [value?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"'), /\sdisabled/.test(rest ?? "")];
  };
  assert.deepEqual([box({}), box({ far: [3000] })], [['"><b>Den', false], ['"><b>Den', true]]);
});

test("page: a reload on a cable still says to unplug it before the room", () => {
  const hint = "Unplug the cable first, so this one uses Wi-Fi.";
  assert.deepEqual([true, false].map((cable) => plain(reload({ cable, near: [1000, 2000] })).includes(hint)), [true, false]);
});

test("page: the data estimate covers all four tests, and waits for a first one", () => {
  // 400 + 100 Mbps for 10.5 s is 0.65625 GB.
  assert.match(plain(reload({}, { entries: [entry(1000, 400, 100)] })), /about a minute\. At your last speeds, all of it uses up to 2\.6 GB\./);
  assert.doesNotMatch(plain(reload({}, { entries: [] })), /last speeds/);
});

const repeat = (props: object) => html(Repeat, { recent: [entry(1000, 400, 100)], crowded: new Set(), plan: NO_PLAN, running: false, blocked: false, run: async () => null, active: false, report() {}, ...props });

test("page: repeating can always be stopped, but not started during a test", () => {
  const state = (active: boolean, blocked: boolean) => buttons(repeat({ active, blocked, running: blocked }));
  assert.deepEqual([state(false, false), state(false, true), state(true, true)], [["Start repeating"], ["Start repeating (off)"], ["Stop repeating"]]);
});

test("page: repeating estimates its data before it starts, once there is a test", () => {
  const says = (props: object) => plain(repeat(props)).includes(dataText(result(400, 100), 30));
  assert.deepEqual([says({}), says({ active: true, running: true }), says({ recent: [] })], [true, false, false]);
});

test("page: the plan form shows the plan that was saved, and blanks for none", () => {
  const form = (plan: Plan) => {
    const store = memory();
    savePlan(store, plan);
    const page = html(PlanForm, { plan: loadPlan(store), onchange() {} });
    return [plain(page.match(/<summary[^>]*>(.*?)<\/summary>/s)?.[1] ?? ""), ...[...page.matchAll(/<input[^>]*>/g)].map((m) => m[0].match(/\svalue="([^"]*)"/)?.[1] ?? "")];
  };
  assert.deepEqual(form(PLAN), ["Your plan: 500 Mbps down, 20.0 Mbps up", "500", "20"]);
  assert.deepEqual(form({ download: 0, upload: 20 }), ["Your plan: 20.0 Mbps up", "", "20"]);
  assert.deepEqual(form(NO_PLAN), ["Compare with the plan you pay for", "", ""]);
});
