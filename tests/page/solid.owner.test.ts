// The owner's own pages in a real browser, where only their layout can be seen to work.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browser } from "./browser.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-owner-"));
const LONG = "Office on the second floor, guest Wi-Fi";
const UNBROKEN = "Office_on_the_second_floor_guest_network";
let site: Awaited<ReturnType<typeof browser>>;
let owner = "";
before(async () => {
  const day = new Date().toISOString().slice(0, 10);
  const ping = { median: 12, min: 10, max: 20, jitter: 1, spikes: 0, count: 20 };
  writeFileSync(join(dir, `tests-${day}.jsonl`), ["203.0.113.7", "198.51.100.7", "192.0.2.7"].map((address, i) => JSON.stringify({
    v: 1, id: `T${i}`, kind: "test", start: `${day}T00:00:00Z`, seconds: 20, address, agent: "Firefox/1 Linux", end: "finished", sent: 5e9, received: 5e9, result: { ping, download: 940.25, upload: 110.5 },
  }) + "\n").join(""));
  writeFileSync(join(dir, "names.json"), JSON.stringify({ "address 203.0.113.7/32": { text: LONG }, "address 198.51.100.7/32": { text: UNBROKEN } }));
  const port = await new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
  });
  owner = `http://127.0.0.1:${port}`;
  process.env.SECUREADMIN = "1"; // no password, as the browser would ask for it
  site = await browser("-log-days=5", `-data-dir=${dir}`, "-operator=Ann", "-contact=ann@example.com", `-metrics-addr=127.0.0.1:${port}`);
  delete process.env.SECUREADMIN;
});
after(async () => {
  await site?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("on a phone, a long name leaves room for the numbers in Trends", async () => {
  for (const width of [320, 375]) {
    const p = await site.page({ width });
    await p.send("Page.navigate", { url: `${owner}/trends` });
    await p.until(() => document.querySelector('[aria-label="By network"] tbody tr'));
    const seen = await p.eval(() => {
      const box = document.querySelector<HTMLElement>('[aria-label="By network"]')!;
      box.scrollLeft = 1e4;
      return {
        page: document.documentElement.scrollWidth,
        inside: box.clientWidth,
        rows: [...box.querySelectorAll("tbody tr")].map((r) => {
          const th = r.querySelector("th")!;
          const words = document.createRange();
          words.selectNodeContents(th);
          return { name: th.textContent!, width: th.offsetWidth, text: words.getBoundingClientRect().width, lines: Math.round(words.getBoundingClientRect().height / parseFloat(getComputedStyle(th).lineHeight)) };
        }),
      };
    });
    assert.equal(seen.page, width, "the page itself scrolls sideways");
    assert.deepEqual(seen.rows.map((r) => r.name).sort(), ["192.0.2.0/24", LONG, UNBROKEN].sort());
    for (const r of seen.rows) {
      assert.ok(seen.inside - r.width >= 90, `${width} px: "${r.name}" leaves ${seen.inside - r.width} px of ${seen.inside}`);
      assert.ok(r.text <= r.width, `${width} px: "${r.name}" runs over the numbers`);
      if (r.name === "192.0.2.0/24") assert.equal(r.lines, 1, "a network breaks in the middle");
    }
    if (process.env.SHOT) await p.screenshot(`${process.env.SHOT}-${width}.png`);
    await p.close();
  }
});
