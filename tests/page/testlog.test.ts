// The site with its test log on: visitors are told, and the owner sees their tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { toHash } from "../../web/record.ts";
import { browser, sleep } from "./browser.ts";
import { entry, history } from "./samples.ts";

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

test("no number without a log, or for a test that has none", async () => {
  const at = Date.now() - 1000;
  const number = "ABCDEFGHIJKLMNOPQRSTUVWX27";
  for (const [site, of, shown] of [[on, at, 1], [on, at - 5, 0], [off, at, 0]] as const) {
    const p = await site.page({ path: `/${toHash(entry(at))}`, storage: { "speedtest.history": history([entry(at)]), "speedtest.records": { [of]: number } } });
    assert.equal(await p.count(".record"), shown);
    assert.match(await p.text("[aria-labelledby=everyday]"), /count in megabytes\. There, this download speed reads about 60 MB\/s\./);
    await p.close();
  }
  const p = await on.page({ path: `/${toHash(entry(at))}`, storage: { "speedtest.records": { [at]: number } } });
  assert.equal(await p.count(".record"), 0, "someone else's result");
  await p.close();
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

  // The number of that record comes after the result, and is still there after a reload.
  await p.until((n) => document.querySelector(".results .record code")?.textContent === n, r.id);
  assert.match(await p.text(".results .record"), /Copy number.*tells them which one you mean/s);
  const at = parseInt((await p.saved<string[]>("speedtest.history"))[0]!.split("_")[1]!, 36);
  assert.deepEqual(await p.saved("speedtest.records"), { [at]: r.id });
  await p.eval((id) => { if (location.hash.includes(id)) throw new Error("in the address"); }, r.id);
  await p.eval(() => location.reload());
  await p.until(() => document.querySelector(".last"));
  assert.equal(await p.count(".record"), 0, "no result is on screen");
  await p.eval(() => document.querySelector<HTMLElement>(".last")!.click());
  await p.until((n) => document.querySelector(".results .record code")?.textContent === n, r.id);
  await p.close();
});
