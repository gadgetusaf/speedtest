import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser } from "./browser.ts";
import { entry, history, result } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const open = (id: string) => `document.querySelector("section[aria-labelledby=${id}] details").open`;

test("a new visitor sees only the tests open", async () => {
  const p = await b.page({ open: null });
  assert.equal(await p.eval(open("history")), true);
  assert.equal(await p.eval(open("wifi")), false);
  await p.close();
});

test("a click opens a row, and the page remembers it", async () => {
  const p = await b.page({ open: [] });
  await p.eval(() => document.querySelector<HTMLElement>("#monitor")!.click());
  assert.equal(await p.eval(open("monitor")), true);
  await p.reload();
  assert.equal(await p.eval(open("monitor")), true);
  assert.deepEqual(await p.saved("speedtest.open"), ["monitor"]);
  await p.close();
});

test("a faked speed test ends up in the list", async () => {
  const p = await b.page({ storage: { "speedtest.history": history([entry(Date.now() - 1e7, {}, "Desk")]) } });
  await p.eval(() => document.querySelector<HTMLElement>(".meter button")!.click());
  await p.tell("engine", { type: "done", result: result({ download: 321 }) });
  await p.until(() => document.querySelectorAll("[data-at]").length === 2);
  assert.match(await p.text("section[aria-labelledby=history]"), /321/);
  await p.close();
});
