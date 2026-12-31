// The site with its test log on: visitors are told, and the owner sees their tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browser, sleep } from "./browser.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-log-"));
let on: Awaited<ReturnType<typeof browser>>;
let off: typeof on;
before(async () => {
  on = await browser("-log-days=5", `-data-dir=${dir}`, "-operator=Ann", "-contact=ann@example.com");
  off = await browser();
});
after(async () => {
  await Promise.all([on?.close(), off?.close()]);
  rmSync(dir, { recursive: true, force: true });
});

const records = (): any[] => readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
async function recorded(n: number): Promise<any[]> {
  for (let i = 0; i < 100 && records().length < n; i++) await sleep(50);
  assert.equal(records().length, n);
  return records();
}

test("only a site with a log tells visitors of one", async () => {
  const [a, b] = await Promise.all([on.page(), off.page()]);
  assert.match(await a.text(".meter"), /This site keeps a record of each test: the results, your browser and your IP address\. Privacy policy/);
  assert.doesNotMatch(await b.text(".meter"), /record|Privacy/);
  await Promise.all([a.close(), b.close()]);
});

test("a stopped and a finished test are logged, the second with what the page shows", { timeout: 90_000 }, async () => {
  const p = await on.page({ real: ["engine"] });
  await p.click("Start test");
  await sleep(1500);
  await p.click("Stop");
  const [stopped] = await recorded(1);
  assert.equal(stopped.end, "stopped");
  assert.equal(stopped.address, "127.0.0.1");

  await p.click("Run again");
  for (let i = 0; i < 300 && !(await p.saved("speedtest.history")); i++) await sleep(200);
  const r = (await recorded(2))[1];
  assert.equal(r.end, "finished");
  assert.match(r.agent, /Chrome/);
  const [, , download, upload, ping] = (await p.saved<string[]>("speedtest.history"))[0]!.split("_");
  assert.deepEqual([r.result.download, r.result.upload, r.result.ping.median], [+download!, +upload!, +ping!.split(",")[0]!]);
  assert.ok(r.result.downloadCurve.length >= 10 && r.result.uploadCurve.length >= 10, "the curves are too short");
  assert.ok(r.sent > (r.result.download * 3e6) / 8, "the server sent less than was measured");
  await p.close();
});
