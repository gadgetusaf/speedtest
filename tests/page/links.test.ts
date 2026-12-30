// Short links on the page: made, opened by someone else, and deleted.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { toHash } from "../../web/record.ts";
import { browser } from "./browser.ts";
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
  await Promise.all([p.close(), other.close(), late.close()]);
});

test("a site without short links doesn't offer them", async () => {
  const p = await off.page({ path: `/${toHash(mine)}` });
  assert.equal(await p.eval(() => [...document.querySelectorAll("button")].some((b) => /short link/.test(b.textContent!))), false);
  await p.close();
});
