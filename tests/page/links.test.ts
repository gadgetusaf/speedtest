// Short links on the page: made, opened by someone else, and deleted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { encode, toHash } from "../../web/record.ts";
import { browser, type Page } from "./browser.ts";
import { entry, history } from "./samples.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-links-"));
let on: Awaited<ReturnType<typeof browser>>;
let off: typeof on;
before(async () => {
  on = await browser("-link-days=5", `-data-dir=${dir}`);
  off = await browser();
});
after(async () => {
  await Promise.all([on?.close(), off?.close()]);
  rmSync(dir, { recursive: true, force: true });
});
/** Asking about a link that is still there is refused, which Chrome notes as an error. */
function close(p: Page) {
  p.errors = p.errors.filter((e) => !/status of 403 .*\/api\/links\//.test(e));
  return p.close();
}
/** One that the site really has. */
async function made() {
  const res = await fetch(`${on.base}/api/links`, { method: "POST", body: encode(mine) });
  return { data: encode(mine), ...((await res.json()) as { code: string; key: string; until: number }) };
}
const mine = entry(Date.UTC(2026, 11, 1), { download: 321 }, "Kitchen");

test("a short link opens the result for someone else until it is deleted", async () => {
  const p = await on.page({ path: `/${toHash(mine)}`, storage: { "speedtest.history": history([mine]) } });
  await p.click("Make a short link");
  const link = await p.until(() => document.querySelector<HTMLInputElement>('input[aria-label="Link to this result"]')?.value);
  assert.match(link, /\/r\/[a-z2-7]{8}$/);
  assert.match(await p.text(".meter"), /This site keeps the result until/);

  const other = await on.page({ path: link.slice(on.base.length) });
  await other.until(() => document.body.innerText.includes("Shared result"));
  assert.match(await other.text(".results"), /321/);
  assert.doesNotMatch(await other.text("body"), /Kitchen/);

  await p.reload(); // the key is remembered
  await p.click("Delete short link");
  await p.until(() => document.querySelector(".meter")!.textContent!.includes("Short link deleted."));
  await p.click("Make a short link"); // and another can be made
  await p.until(() => document.querySelector(".meter")!.textContent!.includes("Delete short link"));

  const late = await on.page({ path: link.slice(on.base.length) });
  await late.until(() => document.body.innerText.includes("That short link has expired or was deleted."));
  await Promise.all([close(p), other.close(), late.close()]);
});

test("a site without short links doesn't offer them", async () => {
  const p = await off.page({ path: `/${toHash(mine)}` });
  assert.equal(await p.eval(() => [...document.querySelectorAll("button")].some((b) => /short link/.test(b.textContent!))), false);
  await p.close();
});

test("a short link deleted or made in another tab is known here at once", async () => {
  const kept = await made();
  const p = await on.page({ path: `/${toHash(mine)}`, storage: { "speedtest.links": [kept] } });
  const has = (name: string) => p.until((n) => [...document.querySelectorAll(".meter button")].some((b) => b.textContent === n), name);
  const otherTab = (links: unknown[]) => p.eval((newValue) => {
    const [key, oldValue] = ["speedtest.links", localStorage.getItem("speedtest.links")];
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
  }, JSON.stringify(links));
  await has("Delete short link");
  await otherTab([]);
  await has("Make a short link");
  assert.match(await p.text(".meter"), /The short link was deleted in another tab\./);
  await otherTab([kept]);
  await has("Delete short link");
  assert.match(await p.text(".meter"), /Your short link works until/);
  await close(p);
});

test("a short link whose time ended while the page was open isn't copied", async () => {
  const kept = { ...(await made()), until: Date.now() + 60_000 };
  const p = await on.page({
    path: `/${toHash(mine)}`, storage: { "speedtest.links": [kept] },
    before: `window.copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => void window.copied.push(t) } });`,
  });
  await p.click("Copy link");
  await p.skew(120_000);
  await p.click("Copy link");
  assert.deepEqual(await p.eval("window.copied"), [`${on.base}/r/${kept.code}`, `${on.base}/${toHash(mine)}`]);
  await close(p);
});

test("a short link that the site's owner deleted isn't shown or copied", async () => {
  const kept = await made();
  const p = await on.page({
    path: `/${toHash(mine)}`, storage: { "speedtest.links": [kept] },
    before: `window.copied = []; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => void window.copied.push(t) } });`,
  });
  await p.settle();
  assert.match(await p.text(".meter"), /Your short link works until/);
  await fetch(`${on.base}/api/links/${kept.code}`, { method: "DELETE", headers: { "X-Link-Key": kept.key } });
  await p.reload();
  await p.until(() => document.querySelector(".meter")!.textContent!.includes("This site has deleted your short link"));
  assert.deepEqual(await p.saved("speedtest.links"), []);
  await p.click("Copy link");
  assert.deepEqual(await p.eval("window.copied"), [`${on.base}/${toHash(mine)}`]);
  await p.click("Make a short link");
  await p.until(() => document.querySelector(".meter")!.textContent!.includes("Delete short link"));
  await close(p);
});
