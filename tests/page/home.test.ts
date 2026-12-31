// The page that the problem finder shows at home, in Chrome, with the real finder on this
// computer and a made-up speed test site. The phone's part is cut short, as loopback
// moves gigabytes in seconds; the finder's test of its line takes its full 25 seconds once.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fromHash } from "../../web/home/back.ts";
import { browser, type Page, sleep } from "./browser.ts";

const FINDER = process.env.FINDER ?? join(import.meta.dirname, "../../node_modules/.cache/speedtest-finder");

/** A site with a line of about 40 Mbps down and 16 up. */
class FakeSite {
  opened = 0;
  refuse = "";
  received = 0;
  begun = 0;
  readonly server: Server = createServer((q, a) => this.answer(q, a));
  async listen(): Promise<string> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  private answer(q: IncomingMessage, a: ServerResponse) {
    const json = (status: number, v: unknown) => a.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    const url = q.url!.split("?")[0]!;
    if (q.method === "POST" && url === "/api/test") {
      if (this.refuse) return json(429, { reason: this.refuse, retryAfter: 60 });
      this.opened++;
      this.received = 0;
      this.begun = performance.now();
      return json(201, { id: "abc" });
    }
    if (q.method === "DELETE") return a.writeHead(204).end();
    if (url === "/api/test/abc") return json(200, { t: performance.now() - this.begun, bytes: this.received });
    if (url === "/api/test/abc/download") {
      a.writeHead(200, { "Content-Type": "application/octet-stream" });
      const timer = setInterval(() => a.write(Buffer.alloc(20_000)), 20); // five of these are 40 Mbps
      return void a.on("close", () => clearInterval(timer));
    }
    if (url === "/api/test/abc/upload") {
      // Takes a little at a time, so that the sender has to wait.
      const timer = setInterval(() => {
        const b = q.read(8_000) as Buffer | null ?? q.read() as Buffer | null;
        if (b) this.received += b.length;
      }, 20);
      q.on("end", () => { clearInterval(timer); a.writeHead(204).end(); });
      return void a.on("close", () => clearInterval(timer));
    }
    a.writeHead(404).end();
  }
}

interface Finder { link: string; origin: string; key: string; kid: ChildProcess; stop: () => Promise<void> }
const finders: Finder[] = [];

async function finder(...args: string[]): Promise<Finder> {
  const dir = mkdtempSync(join(tmpdir(), "finder-home-"));
  // Linux hands out ports from 32768 on to other programs.
  const port = 20_000 + Math.floor(Math.random() * 12_000);
  const kid = spawn(FINDER, ["home", `-dir=${dir}`, `-port=${port}`, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  kid.stdout!.on("data", (d) => (out += d));
  kid.stderr!.on("data", (d) => (out += d));
  let m: RegExpMatchArray | null = null;
  for (let i = 0; !(m = out.match(/http:\/\/[\d.]+:(\d+)\/#([A-Z2-7]{26})/)); i++) {
    if (i > 300 || kid.exitCode !== null) throw new Error(`The finder didn't open: ${out}`);
    await sleep(20);
  }
  const f: Finder = {
    kid, key: m[2]!, origin: `http://127.0.0.1:${m[1]}`, link: `http://127.0.0.1:${m[1]}/#${m[2]}`,
    async stop() {
      if (kid.exitCode === null && kid.signalCode === null) {
        const gone = new Promise((ok) => kid.once("exit", ok));
        kid.kill("SIGTERM");
        await gone;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  finders.push(f);
  return f;
}

let b: Awaited<ReturnType<typeof browser>>;
const site = new FakeSite();
let siteAddress = "";
process.once("exit", () => finders.forEach((f) => f.kid.kill("SIGKILL")));
before(async () => {
  assert.ok(existsSync(FINDER), "Run this with `npm run test:page`, which builds the finder first.");
  [b, siteAddress] = await Promise.all([browser(), site.listen()]);
});
after(async () => {
  await Promise.all(finders.map((f) => f.stop()));
  site.server.closeAllConnections();
  site.server.close();
  await b.close();
});

/** Makes the phone's test short, and lets this computer pass for a phone. */
const SHORT = `if (location.pathname === "/" && document.title !== "x" && location.origin !== ORIGIN) {
  const Real = Worker;
  Worker = class extends Real { postMessage(m) { super.postMessage({ ...m, duration: DURATION, warmup: 0.1, pings: 2 }); } };
  const ask = fetch;
  fetch = async (url, o) => {
    const r = await ask(url, o);
    if (!SAME && r.ok && String(url).endsWith("/api/home")) return new Response(JSON.stringify({ ...await r.json(), same: false, how: "cable", pace: 0, vpn: false }));
    return r;
  };
}`;

async function open(link: string, o: { width?: number; dark?: boolean; duration?: number; same?: boolean } = {}): Promise<Page> {
  const p = await b.page({ width: o.width ?? 390, dark: o.dark });
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: SHORT.replace("ORIGIN", JSON.stringify(b.base)).replace("DURATION", `${o.duration ?? 0.2}`).replace("SAME", `${o.same ?? false}`) });
  await p.send("Page.navigate", { url: link });
  await p.until((o) => location.origin === o, new URL(link).origin);
  await p.ready();
  return p;
}

async function untilText(p: Page, part: string, seconds = 10): Promise<void> {
  for (let i = 0; !(await p.text("body")).includes(part); i++) {
    if (i > seconds * 10) throw new Error(`"${part}" never came. The page says:\n${await p.text("body")}`);
    await sleep(100);
  }
}

test("phone to home, then home to internet, then another room", { timeout: 60_000 }, async () => {
  const f = await finder(`-site=${siteAddress}/healthz`);
  const p = await open(f.link);
  assert.equal(await p.eval("location.href"), `${f.origin}/`, "the key stays in the address");
  await p.fill("input", "Kitchen");
  await p.click("Start the test");
  await untilText(p, "the finder is testing its line", 15);
  assert.equal(await p.text("button.go"), "Stop");
  await untilText(p, "Home to internet\n", 40);
  const text = await p.text("main");
  // Loopback is far faster than the made-up line, so nothing else can be the answer.
  assert.equal(await p.text("[role=status]"), "Your internet line is the limit.");
  assert.match(text, /Kitchen/);
  const back = await p.eval(() => [...document.querySelectorAll("a")].find((a) => a.textContent!.startsWith("Take both"))!.href);
  assert.ok(back.startsWith(`${siteAddress}/#inside=1_`), back);
  const found = fromHash(new URL(back).hash)!;
  assert.ok(found.line.download > 30 && found.line.download < 48, `${found.line.download} Mbps`);
  assert.ok(found.phone.download > found.line.download, "phone to home is slower");
  assert.ok(!back.includes(f.key));

  // Another room: the line isn't tested again. A page that was loaded again still knows all.
  await p.reload();
  await p.click("Test again in another room");
  await untilText(p, "Tested in this visit", 15);
  assert.match(await p.text("ol"), /Kitchen[\s\S]*Place 2/);
  assert.equal(site.opened, 1);
  await p.close();
  await f.stop();
});

test("without the key, or with an old one", async () => {
  const f = await finder();
  let p = await open(`${f.origin}/`);
  assert.match(await p.text("[role=alert]"), /needs the finder's link/);
  assert.equal(await p.count("button"), 0);
  await p.close();
  p = await open(`${f.origin}/#${"A".repeat(26)}`);
  await untilText(p, "isn't valid any more");
  p.errors = p.errors.filter((e) => !e.includes("403"));
  // Scanning the right one again works in the same tab.
  await p.eval((k) => void (location.hash = k), f.key);
  await untilText(p, "it can't test your internet line");
  assert.equal(await p.eval("location.hash"), "");
  await p.close();
});

test("without a site only the first half is there", async () => {
  const f = await finder();
  const p = await open(f.link);
  await untilText(p, "-site=");
  await p.click("Start the test");
  await untilText(p, "This device gets", 15);
  const text = await p.text("main");
  assert.doesNotMatch(text, /Home to internet\n|same here|undefined|NaN/);
  assert.match(await p.text("[role=status]"), /^This device gets/);
  assert.equal(await p.count("a"), 0);
  await p.close();
});

test("the finder's own computer says nothing about the Wi-Fi", async () => {
  const f = await finder();
  const p = await open(f.link, { same: true });
  await untilText(p, "Open the link on a phone");
  await p.click("Start the test");
  await untilText(p, "nothing went over your Wi-Fi", 15);
  await p.close();
});

test("a site that refuses is explained", async () => {
  const f = await finder(`-site=${siteAddress}`);
  site.refuse = "hourly";
  const p = await open(f.link);
  await p.click("Start the test");
  await untilText(p, "The finder couldn't test its line: the site allows no more tests from this home for now.", 15);
  assert.match(await p.text("[role=status]"), /This device gets/);
  site.refuse = "";
  await p.close();
});

test("stopping frees the finder at once", async () => {
  const f = await finder();
  const p = await open(f.link, { duration: 0.6 });
  await p.click("Start the test");
  await untilText(p, "testing download");
  await p.click("Stop");
  await untilText(p, "Stopped.");
  await sleep(200);
  const res = await fetch(`${f.origin}/${f.key}/api/test`, { method: "POST" });
  assert.equal(res.status, 201);
  // That one is in the way now.
  await p.click("Start the test");
  await untilText(p, "Someone else at home is testing");
  p.errors = p.errors.filter((e) => !e.includes("429"));
  await p.close();
});

test("another website can't use the finder, even with its key", async () => {
  const f = await finder();
  const p = await b.page({ path: "/" });
  const got = await p.eval(async (base) => {
    const tries: [string, RequestInit][] = [["/api/home", {}], ["/api/test", { method: "POST" }], ["/api/test", { method: "POST", mode: "no-cors" }], ["/api/home", { mode: "no-cors" }]];
    return Promise.all(tries.map(([path, o]) => fetch(base + path, o).then((r) => `${r.type} ${r.status}`, () => "blocked")));
  }, `${f.origin}/${f.key}`);
  for (const g of got) assert.ok(g === "blocked" || g === "opaque 0", got.join());
  p.errors = [];
  await p.close();
  // None of those began a test.
  assert.equal((await fetch(`${f.origin}/${f.key}/api/test`, { method: "POST" })).status, 201);
});

test("a finder that is gone is explained", async () => {
  const f = await finder();
  const p = await open(f.link);
  await untilText(p, "-site=");
  await f.stop();
  await p.click("Start the test");
  await untilText(p, "The finder doesn't answer");
  p.errors = [];
  await p.close();
});

test("small screens, the dark, and the keyboard", async () => {
  const f = await finder();
  for (const dark of [false, true]) {
    const p = await open(f.link, { width: 320, dark });
    await untilText(p, "-site=");
    await p.key("Tab");
    assert.equal(await p.eval("document.activeElement.tagName"), "INPUT");
    await p.key("Tab");
    assert.equal(await p.eval("document.activeElement.textContent"), "Start the test");
    await p.key("Enter");
    await untilText(p, "This device gets", 15);
    assert.equal(await p.eval("document.activeElement.textContent"), "Test again in another room", "the focus got lost");
    assert.ok(await p.eval("document.documentElement.scrollWidth <= 320"), "it scrolls sideways");
    assert.equal(await p.count("[role=status]"), 1);
    if (process.env.SHOTS) await p.screenshot(join(process.env.SHOTS, `home-${dark ? "dark" : "light"}.png`));
    await p.close();
  }
});

test("a page that leaves the screen stops the phone's test, and says why", async () => {
  const f = await finder();
  const p = await open(f.link, { duration: 0.6 });
  await p.click("Start the test");
  await untilText(p, "testing download");
  await p.eval(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await untilText(p, "this page wasn't on the screen any more");
  assert.equal(await p.count("main section.card"), 0, "a slowed test was kept");
  assert.equal(await p.text("button.go"), "Start the test");
  await p.close();
  await f.stop();
});

test("an old question that fails late doesn't disturb a test", async () => {
  const f = await finder();
  const p = await open(f.link, { duration: 0.6 });
  await untilText(p, "-site=");
  // Opening the link again asks the finder again; that answer is held back.
  await p.eval((key) => {
    const ask = window.fetch;
    window.fetch = () => new Promise<Response>((_, no) => { window.fetch = ask; (window as any).fail = () => no(new TypeError("gone")); });
    location.hash = key;
  }, f.key);
  await p.until(() => typeof (window as any).fail === "function");
  await p.click("Start the test");
  await untilText(p, "testing download");
  await p.eval(() => (window as any).fail());
  await p.settle();
  assert.equal(await p.count("[role=alert]"), 0);
  await untilText(p, "This device gets", 15);
  assert.equal(await p.count("[role=alert]"), 0);
  await p.close();
  await f.stop();
});
