// What the other tests in this folder lean on: see browser.ts.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, sleep } from "./browser.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());

test("a closed page leaves nothing behind in Chrome", async () => {
  const contexts = async (): Promise<string[]> => (await b.send("Target.getBrowserContexts")).browserContextIds;
  const p = await b.page();
  assert.ok((await contexts()).includes(p.context));
  await p.close();
  for (let i = 0; i < 100 && (await contexts()).includes(p.context); i++) await sleep(20);
  assert.ok(!(await contexts()).includes(p.context));
});

test("a reload ends with the new page, not the old one", async () => {
  const p = await b.page();
  await p.eval("window.__old = true");
  await p.reload();
  assert.equal(await p.eval("window.__old"), undefined);
  await p.close();
});

test("a page that dies fails its test at once", { timeout: 20_000 }, async () => {
  const p = await b.page();
  const waiting = assert.rejects(p.eval(() => new Promise(() => {})), /the page has crashed/);
  await p.send("Page.navigate", { url: "chrome://kill" }).catch(() => {});
  await waiting;
  await assert.rejects(p.eval("1"), /the page has crashed/);
  await p.send("Page.close");
});

test("two sites share one Chrome, each with its own settings", async () => {
  const other = await b.also("-site-name=Other");
  assert.notEqual(other.base, b.base);
  const p = await other.page();
  assert.equal(await p.eval(() => location.origin), other.base);
  assert.match(await p.eval(() => document.title), /Other/);
  await p.close();
});
