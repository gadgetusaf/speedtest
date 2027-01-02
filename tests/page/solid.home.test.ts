// The page that the finder shows at home, in Chrome, with the real finder. What it says about
// its line and its time is made up in the page, and so is the clock, to get there in seconds.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browser, type Page, sleep } from "./browser.ts";

const FINDER = process.env.FINDER ?? join(import.meta.dirname, "../../node_modules/.cache/speedtest-finder");
const dir = mkdtempSync(join(tmpdir(), "finder-solid-"));
let b: Awaited<ReturnType<typeof browser>>;
let kid: ChildProcess | undefined;
let link = "";
process.once("exit", () => kid?.kill("SIGKILL"));

before(async () => {
  assert.ok(existsSync(FINDER), "Run this with `npm run test:page`, which builds the finder first.");
  b = await browser();
  // Linux hands out ports from 32768 on to other programs.
  kid = spawn(FINDER, ["home", `-dir=${dir}`, `-port=${20_000 + Math.floor(Math.random() * 12_000)}`], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const from of [kid.stdout!, kid.stderr!]) from.on("data", (d) => (out += d));
  let m: RegExpMatchArray | null = null;
  for (let i = 0; !(m = out.match(/http:\/\/[\d.]+:(\d+)\/#([A-Z2-7]{26})/)); i++) {
    if (i > 300 || kid.exitCode !== null) throw new Error(`The finder didn't open: ${out}`);
    await sleep(20);
  }
  link = `http://127.0.0.1:${m[1]}/#${m[2]}`;
});
after(async () => {
  if (kid && kid.exitCode === null) {
    const gone = new Promise((ok) => kid!.once("exit", ok));
    kid.kill("SIGTERM");
    await gone;
  }
  rmSync(dir, { recursive: true, force: true });
  await b.close();
});

/** `fake.line` is the next answer to a test of the line, and `fake.takes` how long it takes on
 * the page's clock. The finder closes at a fixed time on that clock. */
const FAKE = `if (location.origin !== "ORIGIN") {
  const Real = Worker, ask = fetch, now = Date.now.bind(Date);
  Worker = class extends Real { postMessage(m) { super.postMessage({ ...m, duration: 0.2, warmup: 0.1, pings: 2 }); } };
  // Ten seconds into a minute, so that no minute ends by chance.
  const begin = now(), start = Math.floor(begin / 60_000) * 60_000 + 10_000;
  window.fake = { line: {}, takes: 0, passed: 0, closes: start + 15 * 60_000 };
  Date.now = () => start + now() - begin + fake.passed;
  const json = (status, v) => new Response(JSON.stringify(v), { status });
  fetch = async (url, o) => {
    const path = String(url);
    if (path.endsWith("/api/line")) { fake.passed += fake.takes; return fake.line.reason ? json(429, fake.line) : json(202, { id: "ABC" }); }
    if (path.endsWith("/api/line/ABC")) return json(200, { state: "done", ...fake.line });
    const r = await ask(url, o);
    if (!r.ok || !path.endsWith("/api/home")) return r;
    return json(200, { ...await r.json(), site: "https://speed.example", same: false, how: "cable", pace: 0, vpn: false, left: Math.floor((fake.closes - Date.now()) / 1000) });
  };
}`;

async function open(): Promise<Page> {
  const p = await b.page({ width: 390 });
  await p.send("Page.addScriptToEvaluateOnNewDocument", { source: FAKE.replace("ORIGIN", b.base) });
  await p.send("Page.navigate", { url: link });
  await p.until((o) => location.origin === o, new URL(link).origin);
  await p.ready();
  await untilText(p, "The finder answers until");
  return p;
}
async function untilText(p: Page, part: string): Promise<void> {
  for (let i = 0; !(await p.text("body")).includes(part); i++) {
    if (i > 150) throw new Error(`"${part}" never came. The page says:\n${await p.text("body")}`);
    await sleep(100);
  }
}
const set = (p: Page, v: object) => p.eval((v) => void Object.assign((window as unknown as { fake: object }).fake, v), v);

test("a refused test of the line leaves the last one's comparison, unless that is old", { timeout: 60_000 }, async () => {
  const p = await open();
  // Far more than loopback can do, so that the Wi-Fi is the limit. Someone at home streams.
  await set(p, { line: { down: 1e6, up: 1e6, busy: true } });
  await p.fill("input", "Kitchen");
  await p.click("Start the test");
  await untilText(p, "Your Wi-Fi is the limit here.");
  await set(p, { line: { reason: "hourly", retryAfter: 600 } });
  await p.click("Test again in another room");
  await untilText(p, "several times in the last hour");
  assert.equal(await p.text("[role=status]"), "Your Wi-Fi is the limit here.");
  assert.match(await p.text("main"), /Home to internet\n/);
  assert.match(await p.text("main"), /Take both speeds to speed\.example/);
  assert.match(await p.text("ol"), /Kitchen[\s\S]*Wi-Fi is the limit[\s\S]*Place 2[\s\S]*Wi-Fi is the limit/);
  // A new result takes its place.
  await set(p, { line: { down: 1, up: 1 } });
  await p.click("Test again in another room");
  await untilText(p, "Place 3");
  assert.equal(await p.text("[role=status]"), "Your internet line is the limit.");
  // Half an hour later it says nothing any more.
  await set(p, { passed: 31 * 60_000, closes: Date.now() + 120 * 60_000, line: { reason: "hourly", retryAfter: 600 } });
  await p.click("Test again in another room");
  await untilText(p, "several times in the last hour");
  assert.match(await p.text("[role=status]"), /^This device gets/);
  assert.doesNotMatch(await p.text("main"), /Home to internet\n/);
  await p.close();
});

test("the time it closes stays the same after a test", async () => {
  const p = await open();
  const closes = async () => (await p.text("main")).match(/The finder answers until (.*)\./)![1];
  const first = await closes();
  await set(p, { line: { down: 1, up: 1 }, takes: 120_000 });
  await p.click("Start the test");
  await untilText(p, "Your internet line is the limit.");
  assert.equal(await closes(), first);
  await p.close();
});
