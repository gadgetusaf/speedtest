// The improvements that followed the scan of December 2026, where they show in a browser.
import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { after, before, describe, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";
import { entry, history, HOUR } from "./samples.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());

const T = Date.UTC(2026, 5, 15, 12);
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}

describe("better", { concurrency: 3 }, () => {
const many = history(Array.from({ length: 10 }, (_, i) => entry(T - i * HOUR, { download: 100 + i })));
const place = (p: Page) => p.eval(() => {
  const { top } = document.querySelector(".meter")!.getBoundingClientRect();
  return { seen: top >= 0 && top < innerHeight / 2, focus: document.activeElement!.id };
});

for (const width of [375, 1280]) {
  test(`a saved test that is picked comes into view, ${width} pixels wide`, () => on({ storage: { "speedtest.history": many } }, async (p) => {
    await p.resize(width, 600);
    const pick = (n: number) => p.eval((n) => { const a = document.querySelectorAll<HTMLElement>("a[data-at]")[n]!; a.scrollIntoView({ block: "center" }); a.focus({ preventScroll: true }); a.click(); }, n);
    if (!(await p.count("a[data-at]"))) await p.click("History");
    for (const n of [9, 9, 7]) { // the same one again, too
      await pick(n);
      await p.until((want) => document.querySelector(".meter")!.textContent!.includes(want), `${100 + n}`);
      await sleep(100);
      assert.deepEqual(await place(p), { seen: true, focus: "opened" });
    }
  }));
}

test("a real test outlives connections that break", (t) => on({ real: ["engine"], path: "/privacy" }, async (p) => {
  const open = new Set<Socket>();
  const proxy = createServer((c) => {
    const s = connect(+new URL(b.base).port, "127.0.0.1");
    open.add(c);
    for (const x of [c, s]) x.on("error", () => {}).on("close", () => { open.delete(c); c.destroy(); s.destroy(); });
    c.pipe(s).pipe(c);
  });
  t.after(() => { proxy.close(); for (const c of open) c.destroy(); });
  await new Promise<void>((ok) => proxy.listen(0, "127.0.0.1", ok));
  await p.send("Page.navigate", { url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}/` });
  await p.ready();
  await p.click("Start test");
  for (const [phase, after] of [["Testing download…", 4_000], ["Testing upload…", 3_000]] as const) {
    await p.until((s) => document.querySelector(".meter .status")!.textContent === s, phase).catch(() => {});
    for (let i = 0; i < 40 && (await p.text(".meter .status")) !== phase; i++) await sleep(250);
    await sleep(after);
    for (const c of [...open].slice(0, 5)) c.resetAndDestroy();
  }
  for (let i = 0; i < 60 && (await p.saved("speedtest.history")) === null; i++) await sleep(250);
  assert.equal((await p.saved<string[]>("speedtest.history"))?.length, 1, await p.text(".meter .status"));
  p.errors.length = 0; // the browser reports each broken connection
}));
});
