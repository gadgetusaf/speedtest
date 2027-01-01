// "My homes" from the owner's invitation to deleting a home, with the real server.
// The finder is played by this file, as server/homes.go describes it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { type Home, secrets, toLink } from "../../web/homes.ts";
import { browser, type Page, sleep } from "./browser.ts";
import { entry, history } from "./samples.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-homes-"));
const PASSWORD = "page tests only";
const OPEN = { "speedtest.open": '["homes"]' };
let on: Awaited<ReturnType<typeof browser>>;
let off: Awaited<ReturnType<typeof on.also>>;
let owner = "";
before(async () => {
  const port = await new Promise<number>((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); }); });
  owner = `http://127.0.0.1:${port}`;
  process.env.ADMIN_PASSWORD = PASSWORD;
  on = await browser("-homes=10", `-data-dir=${dir}`, "-contact=ann@example.com", `-metrics-addr=127.0.0.1:${port}`);
  delete process.env.ADMIN_PASSWORD;
  off = await on.also();
});
after(async () => {
  await on?.close();
  rmSync(dir, { recursive: true, force: true });
});

const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
async function pair(name: string) {
  const answer = await fetch(`${owner}/homes/invite`, { method: "POST", headers: { Authorization: `Basic ${btoa(`:${PASSWORD}`)}` } });
  const invite = (await answer.text()).match(/-invite=([0-9A-Z-]{19})</)![1]!;
  const raw = crypto.getRandomValues(new Uint8Array(16));
  let n = raw.reduce((s, b) => s * 256n + BigInt(b), 0n);
  let key = "";
  for (let i = 0; i < 26; i++, n >>= 5n) key = LETTERS[Number(n & 31n)] + key;
  const s = await secrets(key);
  const write = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const from = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  const seal = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode("speedtest home 1 seal") }, from, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const sha = (hex: string) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
  const put = async (kind: string, version: number, plain: Uint8Array<ArrayBuffer>) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`speedtest home 1 ${s.id} ${kind} ${version}`) }, seal, plain));
    const r = await fetch(`${on.base}/api/home/${kind}`, { method: "PUT", body: new Blob([iv, box]), headers: { "X-Home": s.id, "X-Home-Write": write, "X-Home-Version": String(version) } });
    assert.equal(r.status, 200, `${kind}: ${await r.text()}`);
  };
  const pad = (v: object) => new Uint8Array(new TextEncoder().encode(JSON.stringify(v).padEnd(1024)));
  const joined = await fetch(`${on.base}/api/home`, { method: "POST", body: JSON.stringify({ invite, write: sha(write), read: sha(s.read), delete: sha(s.remove) }), headers: { "X-Home": s.id } });
  assert.equal(joined.status, 201);
  await put("name", 1, pad({ name }));
  let version = 1;
  let results = 0;
  return {
    key, s, link: toLink("/", key),
    state: (open: object[] = [], more: object = {}) => put("state", ++version, pad({ at: Date.now(), open, results, made: results && Date.now(), ...more })),
    results: (file: object) => put("results", (results = ++version), new Uint8Array(gzipSync(JSON.stringify(file)))),
  };
}
const H = 3_600_000;
const T = Math.floor(Date.now() / H) * H - 5 * H;
const slow = { at: 0, watched: H, rounds: 1800, lost: 0, router: 1800, provider: 1800, vpn: 0, routerPing: 3, internetPing: 12, steps: [[1800, 0, 0], [1800, 0, 300], [1800, 0, 300]], use: [3600, 1000, 100, 3600, 1800, 300, 280, 5] };
const FILE = {
  app: "speedtest-finder", version: 1, id: "ABC", made: T + 4 * H, outages: [{ start: T + H, end: T + H + 65_000, fault: "line" }],
  hours: [0, 1, 2, 3].map((i) => ({ ...slow, at: T + i * H, ...(i === 3 && { use: [3600, 10, 1, 3600, 0, 300, 0, 290] }) })),
  tests: [{ at: T + H, down: 90, up: 20, ping: 12, jitter: 1, data: 5e8, home: "quiet", counter: "ok" }, { at: T + 2 * H, down: 41, up: 19, ping: 13, jitter: 1, data: 5e8, home: "busy", low: true, again: true }],
};
const homes = (p: Page) => p.text(".tool:has(#homes)");
const says = async (p: Page, text: string) => {
  await p.until((t) => document.querySelector<HTMLElement>(".tool:has(#homes)")!.innerText.includes(t), text).catch(async () => { throw new Error(`no "${text}" in ${await homes(p)}`); });
};
const saved = (p: Page) => p.saved<Home[] | null>("speedtest.homes");

test("without homes the page says nothing about them", async () => {
  const p = await off.page({ path: `/#home=${"0".repeat(26)}` });
  assert.equal(await p.count("#homes"), 0);
  assert.equal(await p.eval(() => location.hash), "");
  assert.doesNotMatch(await p.text("body"), /homes/i);
  await p.close();
});

test("a home from its link to its end", async () => {
  const f = await pair("Cabin");
  await f.state();
  const p = await on.page({ path: f.link, open: [] });
  assert.equal(await p.eval(() => location.href), `${on.base}/`); // the key leaves the address at once
  await says(p, "Add Cabin to this browser? Online, no results yet.");
  assert.equal(await saved(p), null); // not before it is wanted
  await p.click("Add this home");
  await says(p, "Home added.");
  assert.equal(await p.eval(() => document.activeElement?.textContent), "Add a home");
  await says(p, "No results yet.");
  await says(p, "The finder there doesn't say which version it is"); // as those from before 2027

  await f.results(FILE);
  await f.state([{ start: Date.now() - 60_000, fault: "line" }], { finder: "2027-03-04" });
  await p.reload();
  await says(p, "Problem at the provider since"); // also while the row is closed
  await p.eval(() => void (document.querySelector<HTMLDetailsElement>(".tool > details:has(#homes)")!.open = true));
  await p.click("Details of Cabin", ".tool:has(#homes)");
  await says(p, "In 3 of 4 slow hours your home was using most of the line.");
  const text = await homes(p);
  for (const part of ["1 outage, 1 min 5 s", "In 1 of 4 slow hours the line was slow while your home was quiet.", "The finder ran 2 speed tests.", "The finder there is from March 2027. Where to get the newest", "Modem, line or provider"]) assert.ok(text.includes(part), `no "${part}" in ${text}`);
  await p.click("Speed tests by the finder", ".tool:has(#homes)");
  assert.match(await homes(p), /Low, for the second time\. Home was using the line/);
  assert.equal(await p.saved("speedtest.finder"), null); // another home's results don't mix with the finder's here

  await p.click("Rename", ".tool:has(#homes)");
  await p.fill(".panel input", " Mum's  place ");
  await p.click("Save name", ".panel");
  assert.match(await p.text(".tool:has(#homes) h3"), /Mum's place/);
  await p.click("Share this home", ".tool:has(#homes)");
  assert.equal((await p.text(".panel .link")).trim(), `${on.base}/#home=${f.key}`);
  assert.equal(await p.count(".panel svg[role=img]"), 1);
  await p.click("Done", ".panel");

  await p.click("Remove from this browser", ".tool:has(#homes)");
  await p.click("Keep it", ".panel");
  assert.equal((await saved(p))!.length, 1);
  await p.click("Remove from this browser", ".tool:has(#homes)");
  await p.click("Remove", ".panel");
  await says(p, "Mum's place was removed from this browser.");
  assert.equal(await saved(p), null);

  // Typed in, as in the app on an iPhone, and then deleted for all.
  await p.click("Add a home");
  await p.fill(".tool:has(#homes) form input", f.key.toLowerCase());
  await p.click("Find the home");
  await says(p, "Add Cabin to this browser?");
  await p.click("Add this home");
  await says(p, "Home added.");
  await p.click("Delete this home for everyone", ".tool:has(#homes)");
  assert.match(await p.text(".panel"), /can't be undone/);
  await p.click("Delete for everyone", ".panel");
  await says(p, "Cabin was deleted for everyone.");
  assert.deepEqual(readdirSync(join(dir, "homes")).filter((x) => x.startsWith(f.s.id)), []);
  await p.close();
});

test("moving to another device says that homes stay behind, but only to those who have any", async () => {
  const LEFT = /Your homes aren't included\. Open each home's link on the other device\./;
  const MOVE = "section[aria-labelledby=move]";
  const storage = { "speedtest.open": '["move"]', "speedtest.history": history([entry(Date.now() - 3_600_000)]) };
  const none = await on.page({ storage });
  assert.match(await none.text(MOVE), /Copies your tests, names, plan/);
  assert.doesNotMatch(await none.text(MOVE), LEFT);
  await none.close();
  const p = await on.page({ storage: { ...storage, "speedtest.homes": JSON.stringify([{ key: "0".repeat(26), name: "Cabin", seen: {} }]) } });
  assert.match(await p.text(MOVE), LEFT);
  await p.click("Send from this device", MOVE);
  assert.match(await p.text(MOVE), LEFT);
  await p.click("Cancel", MOVE);
  p.errors = p.errors.filter((e) => !/api\/home/.test(e)); // the site doesn't know this home
  await p.close();
});

test("what isn't known is never shown as fine", async () => {
  const f = await pair("Flat");
  await f.state();
  const p = await on.page({ path: f.link });
  await says(p, "Add Flat");
  await p.click("Add this home");
  await says(p, "Online");
  // The site sends an older state than this browser has seen.
  const kept = (await saved(p))!;
  await p.eval((h) => localStorage.setItem("speedtest.homes", JSON.stringify(h)), [{ ...kept[0]!, seen: { ...kept[0]!.seen, state: 99 } }]);
  await p.reload();
  await says(p, "Unclear: this site sent an older message than before");
  assert.equal(await p.count(".mood .fine"), 0);
  // Nobody answers, then the home is gone.
  await p.send("Network.setBlockedURLs", { urls: ["*/api/home*"] });
  await p.reload();
  await says(p, "This site can't be reached, so nothing is known now");
  await p.send("Network.setBlockedURLs", { urls: [] });
  await fetch(`${on.base}/api/home`, { method: "DELETE", headers: { "X-Home": f.s.id, "X-Home-Delete": f.s.remove } });
  await p.reload();
  await says(p, "This site has no such home");
  p.errors = p.errors.filter((e) => !/api\/home/.test(e)); // the block and the 404
  await p.close();
});

test("messages are asked for with a press, and an empty one is shown", async () => {
  const f = await pair("Boat");
  await f.state();
  // No real push service is asked: this stands in for the browser's part.
  const before = `
    const fake = { endpoint: "https://fcm.googleapis.com/fcm/send/made-up", options: {}, unsubscribe: async () => (sessionStorage.push = "", true) };
    PushManager.prototype.subscribe = async function (o) { fake.options.applicationServerKey = o.applicationServerKey.buffer; sessionStorage.push = "on"; sessionStorage.keySize = o.applicationServerKey.length; return fake; };
    PushManager.prototype.getSubscription = async () => (sessionStorage.push ? fake : null);`;
  const p = await on.page({ path: f.link, before });
  await p.send("Browser.grantPermissions", { origin: on.base, browserContextId: p.context, permissions: ["notifications"] });
  await says(p, "Add Boat");
  await p.click("Add this home");
  await says(p, "Home added.");
  await p.eval(() => navigator.serviceWorker.ready.then(() => 1));
  assert.equal(await p.eval(() => sessionStorage.push ?? ""), "");
  await p.click("Messages when this home goes silent", ".tool:has(#homes)");
  await says(p, "You'll get a message when this home goes silent for 5 minutes");
  assert.equal(await p.eval(() => sessionStorage.keySize), "65");
  const file = JSON.parse(readFileSync(join(dir, "homes", `${f.s.id}.json`), "utf8"));
  assert.deepEqual(file.push, ["https://fcm.googleapis.com/fcm/send/made-up"]);
  assert.equal(await p.eval(() => JSON.stringify(localStorage).includes("made-up")), true);

  // What the worker shows is noted there. A Mac that doesn't let this Chrome show messages takes
  // them off the list that the page can ask for, so only other systems are asked for that too.
  const [registrationId] = await Promise.all([
    p.next<string>("ServiceWorker.workerRegistrationUpdated", (e) => e.registrations.find((r: any) => r.scopeURL === `${on.base}/` && !r.isDeleted)?.registrationId),
    p.send("ServiceWorker.enable"),
  ]);
  await p.send("ServiceWorker.startWorker", { scopeURL: `${on.base}/` }); // it may have gone to sleep
  const worker = await on.worker(p);
  await worker.eval(() => {
    const shown: string[] = ((self as any).__shown = []);
    const show = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = async function (title, options) {
      await show.call(this, title, options).catch((e) => { shown.push(`refused: ${e}`); throw e; });
      shown.push(`${title} / ${options?.body}`);
    };
  });
  await p.send("ServiceWorker.deliverPushMessage", { origin: `${on.base}/`, registrationId, data: "" });
  const shown = () => worker.eval<string[]>("self.__shown");
  for (let i = 0; i < 250 && !(await shown()).length; i++) await sleep(20);
  assert.deepEqual(await shown(), ["News from one of your homes / Open the page to see how they are."]);
  if (process.platform !== "darwin") {
    assert.deepEqual(await p.eval(() => navigator.serviceWorker.getRegistration().then((r) => r!.getNotifications()).then((all) => all.map((n) => n.title))), ["News from one of your homes"]);
  }

  await p.click("Messages when this home goes silent: on", ".tool:has(#homes)");
  await says(p, "No more messages about Boat.");
  assert.equal(JSON.parse(readFileSync(join(dir, "homes", `${f.s.id}.json`), "utf8")).push, undefined);
  assert.equal(await p.eval(() => sessionStorage.push), "");
  await p.close();
});

test("a broken link, a small dark screen and the keyboard", async () => {
  const f = await pair("A very long name for a home, 40 characters");
  await f.results(FILE);
  await f.state();
  const p = await on.page({ path: "/#home=nonsense", width: 320, dark: true, storage: OPEN });
  await says(p, "That home's link is damaged.");
  await p.eval((h) => { location.hash = h; }, f.link.slice(1));
  await says(p, "to this browser?");
  assert.equal(await p.eval(() => location.hash), "");
  assert.equal(await p.eval(() => document.activeElement?.getAttribute("aria-label")), "Add this home?");
  await p.key("Tab");
  await p.key("Enter");
  await says(p, "Home added.");
  await says(p, "The finder ran 2 speed tests.");
  for (const panel of ["Share this home", "Rename", "Delete this home for everyone"]) {
    await p.click(panel, ".tool:has(#homes)");
    assert.equal(await p.eval(() => document.activeElement?.className.includes("panel")), true);
    assert.equal(await p.eval(() => document.documentElement.scrollWidth), 320, panel);
  }
  if (process.env.SHOTS) await p.screenshot(join(process.env.SHOTS, "homes.png"));
  assert.equal(await p.count(".tool:has(#homes) [role=status]"), 1);
  await p.close();
});

test("a search that was given up doesn't come back with a question", async () => {
  const f = await pair("Barn");
  await f.state();
  const before = `
    const real = window.fetch;
    window.fetch = async (url, o) => {
      if (url !== "/api/home") return real(url, o);
      await new Promise((ok) => setTimeout(ok, 1000));
      const answer = await real(url, o);
      window.answered = true;
      return answer;
    };`;
  const p = await on.page({ storage: OPEN, before });
  await p.click("Add a home");
  await p.fill(".tool:has(#homes) form input", f.key);
  await p.click("Find the home");
  await says(p, "Looking for this home");
  await p.click("Cancel", ".tool:has(#homes)");
  await p.until(() => (window as unknown as { answered?: boolean }).answered === true);
  await sleep(300);
  assert.equal(await p.count(".tool:has(#homes) .ask"), 0);
  assert.equal(await saved(p), null);
  await p.close();
});

test("a deletion that fails leaves the keyboard on its button, which does nothing meanwhile", async () => {
  const f = await pair("Shed");
  await f.state();
  const before = `
    const real = window.fetch;
    window.deletes = 0;
    window.fetch = async (url, o) => {
      if (o?.method !== "DELETE") return real(url, o);
      window.deletes++;
      await new Promise((ok) => (window.fail = ok));
      throw new TypeError("no network");
    };`;
  const p = await on.page({ path: f.link, before });
  await says(p, "Add Shed");
  await p.click("Add this home");
  await says(p, "Home added.");
  await p.click("Delete this home for everyone", ".tool:has(#homes)");
  await p.eval(() => document.querySelector<HTMLElement>(".panel .danger")!.focus());
  const focused = () => p.eval(() => document.activeElement?.textContent);
  await p.key("Enter");
  await p.until(() => (window as any).deletes === 1);
  assert.equal(await p.eval(() => document.querySelector(".panel .danger")!.ariaDisabled), "true");
  for (const [key, code] of [["Enter", "Enter"], [" ", "Space"]] as const) await p.key(key, code);
  const { x, y } = await p.eval(() => {
    const e = document.querySelector(".panel .danger")!;
    e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  await p.settle();
  assert.equal(await p.eval(() => (window as any).deletes), 1, "pressed again while it was busy");
  assert.equal(await focused(), "Delete for everyone", "while busy");
  await p.eval(() => (window as any).fail());
  await says(p, "The home was not deleted.");
  assert.equal(await focused(), "Delete for everyone", "after it failed");
  assert.equal(await p.eval(() => document.querySelector(".panel .danger")!.ariaDisabled), "false", "it can be tried again");
  assert.equal((await saved(p))!.length, 1);
  await p.close();
});

test("the finder's own row and the report for the provider tell of use and speed tests", async () => {
  const p = await off.page();
  await p.upload(".tool:has(#finder) input[type=file]", JSON.stringify(FILE));
  const finder = await p.text(".tool:has(#finder)");
  for (const part of ["In 3 of 4 slow hours your home was using most of the line.", "The finder ran 2 speed tests."]) assert.ok(finder.includes(part), finder);
  await p.click("Make a report for your provider");
  const report = await p.text(".tool:has(#times)");
  for (const part of ["In 1 of 4 slow hours, the line was slow while the home used at most 5% of its speed. In 3, the home was using more than half of it.", "Automatic speed tests", "Low twice in 10 minutes"]) assert.ok(report.includes(part), `no "${part}" in ${report}`);
  await p.close();
});

test("low speed tests over Wi-Fi aren't held against the provider", async () => {
  const p = await off.page();
  await p.upload(".tool:has(#finder) input[type=file]", JSON.stringify({ ...FILE, tests: FILE.tests.map((t: object) => ({ ...t, how: "wifi" })) }));
  const finder = await p.text(".tool:has(#finder)");
  assert.ok(finder.includes("over Wi-Fi, which may be the reason."), finder);
  await p.click("Make a report for your provider");
  const report = await p.text(".tool:has(#times)");
  assert.ok(report.includes("All of them ran over Wi-Fi at home") && !report.includes("Low twice in 10 minutes"), report);
  await p.close();
});
