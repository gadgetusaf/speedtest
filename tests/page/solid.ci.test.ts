// The made-up clock that the tests of the Wi-Fi walk share: a busy computer must not change what they see.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser } from "./browser.ts";
import { FAST } from "./fast.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b?.close());
const WALK = "section[aria-labelledby=walk]";

test("a computer that stalls during a walk makes no slow replies and no gaps, but slow Wi-Fi still does", async () => {
  const p = await b.page({ before: FAST });
  const bars = (n: number) => p.until((s, n) => document.querySelectorAll(`${s} rect`).length >= n, WALK, n);
  // Slow enough that a reply is nearly always under way.
  await p.eval(() => void ((window as any).__takes = 400));
  await p.click("I'm beside the router, start", WALK);
  for (let n = 3; n <= 12; n += 3) {
    await bars(n);
    await p.eval(() => { for (const end = performance.now() + 150; performance.now() < end;); });
  }
  await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  const now = () => p.text(`${WALK} .now`);
  assert.doesNotMatch(await now(), /No reply/);
  await p.fill(`${WALK} form input`, "Den");
  await p.eval(() => void ((window as any).__takes = 1300));
  await p.click("I'm there", WALK);
  await p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
  await p.click("Finish", WALK);
  const text = await p.text(`${WALK} tbody`);
  assert.match(text, /By the router\s+Steady, 400 ms\s+–/);
  assert.match(text, /Den\s+Most were slow\s+1 s/);
  assert.match(await p.text(`${WALK} .verdict`), /“Den” may have bad Wi-Fi/);
  await p.close();
});
