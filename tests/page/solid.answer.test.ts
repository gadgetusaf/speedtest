// The Poor mark with more contrast asked for, and names written from right to left.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { browser, type Page } from "./browser.ts";
import { entry, history, HOUR, result } from "./samples.ts";

const dir = mkdtempSync(join(tmpdir(), "speedtest-marks-"));
let b: Awaited<ReturnType<typeof browser>>;
before(async () => {
  process.env.ADMIN_PASSWORD = "page tests only"; // "My homes" needs one
  b = await browser("-homes=10", `-data-dir=${dir}`, "-metrics-addr=127.0.0.1:0");
  delete process.env.ADMIN_PASSWORD;
});
after(async () => {
  await b?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** How well a mark's line shows on its shape, from 1 to 21. */
const contrast = (p: Page, shape: string, line: string) => p.eval((shape, line) => {
  const light = (color: string) => {
    const [r, g, b] = color.match(/[\d.]+/g)!.map(Number).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [x, y] = [light(getComputedStyle(document.querySelector(shape)!).fill), light(getComputedStyle(document.querySelector(line)!).stroke)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}, shape, line);

test("the mark for Poor and for trouble shows better with more contrast, not worse", async () => {
  const p = await b.page({ open: ["homes"], storage: { "speedtest.homes": [{ key: "0123456789ABCDEFGHJKMNPQRS", seen: {} }] } });
  await p.click("Start test");
  await p.tell("engine", { type: "done", result: result({ download: 2 }) });
  await p.until(() => document.querySelector("svg.Poor path") && document.querySelector(".mood svg"));
  // This home can't be looked up, so its sign becomes that of one in trouble.
  await p.eval(() => {
    const svg = document.querySelector(".mood svg")!;
    const own = [...svg.classList].find((c) => c.startsWith("svelte-")) ?? "";
    svg.outerHTML = `<svg viewBox="0 0 16 16" class="trouble ${own}"><path class="fill ${own}" d="M8 1.5l7 12.5H1z"/><path class="line ${own}" d="M8 6v4"/></svg>`;
  });
  for (const scheme of ["light", "dark"]) {
    const look = async (more: boolean) => {
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-contrast", value: more ? "more" : "no-preference" }] });
      return Promise.all([contrast(p, "svg.Poor circle", "svg.Poor path"), contrast(p, ".trouble .fill", ".trouble .line")]);
    };
    const [usual, more] = [await look(false), await look(true)];
    for (const i of [0, 1]) assert.ok(usual[i]! >= 3 && more[i]! > usual[i]!, `${scheme}: ${usual[i]} became ${more[i]}`);
  }
  p.errors = []; // no such home
  await p.close();
});

test("a room's name from right to left keeps its signal's number in order", async () => {
  const now = Date.now();
  const waits = Array.from({ length: 50 }, (_, i) => [i * 500, 10]);
  const walk = { visits: [{ room: "By the router", start: now - 60_000, waits }, { room: "סלון", start: now - 30_000, waits }], ways: [] };
  const p = await b.page({ path: "/#signal=-60,-90,36,866,780", open: ["walk"], storage: {
    "speedtest.walk": { owner: "other", on: true, at: now - 2000, began: now - 60_000, walk },
    "speedtest.history": history([entry(now - HOUR), entry(now - 2 * HOUR, {}, "סלון")]),
  } });
  await p.until(() => /Signal in “\u2068סלון\u2069”: -60 dBm/.test(document.querySelector("section[aria-labelledby=walk]")!.textContent!));
  await p.close();
});

test("where each number of a test to pick is drawn", async () => {
  const p = await b.page({ open: ["history"], storage: { "speedtest.history": history([entry(Date.now() - HOUR), entry(Date.now() - 2 * HOUR, { download: 480, upload: 20 }, "סלון")]) } });
  await p.click("Compare two tests");
  // An option can't be measured, so its text is, in a line of its own.
  const [down, up] = await p.eval(() => {
    const text = [...document.querySelectorAll("option")].map((o) => o.textContent!).find((t) => t.includes("סלון"))!;
    const line = document.body.appendChild(document.createElement("p"));
    line.textContent = text;
    const at = (what: string) => {
      const range = document.createRange();
      range.setStart(line.firstChild!, text.lastIndexOf(what));
      range.setEnd(line.firstChild!, text.lastIndexOf(what) + what.length);
      return range.getBoundingClientRect().left;
    };
    return [at("480"), at("20.0")];
  });
  assert.ok(down! < up!, `download at ${down}, upload at ${up}`);
  await p.close();
});
