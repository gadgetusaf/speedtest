// The Wi-Fi walk when the site restarts, or the phone isn't on the Wi-Fi any more.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { browser, type Page, type PageOptions, sleep } from "./browser.ts";

let b: Awaited<ReturnType<typeof browser>>;
before(async () => { b = await browser(); });
after(() => b.close());
async function on(o: PageOptions, use: (p: Page) => Promise<void>) {
  const p = await b.page(o);
  await use(p);
  await p.close();
}
const WALK = "section[aria-labelledby=walk]";
/** Ten times as fast as real life, with replies that take 10 ms. */
const FAST = `{
  const [now, later, often] = [Date.now, setTimeout, setInterval], began = now();
  Date.now = () => began + (now() - began) * 10;
  window.setTimeout = (f, t = 0, ...a) => later(f, t / 10, ...a);
  window.setInterval = (f, t = 0, ...a) => often(f, t / 10, ...a);
  Object.defineProperty(navigator, "connection", { value: { type: "wifi" } });
  window.WebSocket = class {
    static OPEN = 1; readyState = 0;
    constructor() { window.__line = this; window.setTimeout(() => { if (window.__down) return this.end(1006); this.readyState = 1; this.onopen?.(); }, 20); }
    send() { window.setTimeout(() => this.readyState === 1 && this.onmessage?.({}), 10); }
    close() { this.end(1006); }
    end(code) { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code }); }
  };
}`;
const enough = (p: Page) => p.until((s) => /That's enough here/.test(document.querySelector(s)!.textContent!), WALK);
async function go(p: Page, room: string) {
  await p.fill(`${WALK} form input`, room);
  await p.click("I'm there", WALK);
}

test("a restart of the site during a walk isn't bad Wi-Fi", () => on({ before: FAST }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await enough(p);
  await go(p, "Bedroom");
  await sleep(1000);
  await p.eval(() => { (window as any).__down = true; (window as any).__line.end(1001); });
  await sleep(1200); // 12 s on the page's clock, so longer than the wait after a pause
  await p.eval(() => ((window as any).__down = false));
  await enough(p);
  await p.click("Finish", WALK);
  // At this speed a busy computer can make a reply look slow, so only the gap tells.
  assert.doesNotMatch(await p.text(`${WALK} tbody`), /\b([5-9]|1\d) s\b/, "no gap as long as the restart");
}));

test("a walk without an answer isn't green", () => on({ before: FAST }, async (p) => {
  await p.click("I'm beside the router, start", WALK);
  await p.until((s) => document.querySelectorAll(`${s} rect`).length > 3, WALK);
  for (const room of ["Kitchen", "Den"]) {
    await go(p, room);
    await enough(p);
  }
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} .verdict`), /Not enough yet/);
  assert.equal(await p.eval((s) => document.querySelector(`${s} .verdict`)!.className.replace(/svelte-\w+/, "").trim(), WALK), "verdict");
}));

test("replies over mobile data don't make a room without Wi-Fi look fine", () => on({ before: FAST }, async (p) => {
  assert.match(await p.text(WALK), /turn mobile data off first/);
  await p.click("I'm beside the router, start", WALK);
  assert.match(await p.text(WALK), /keep mobile data off/);
  await enough(p);
  await go(p, "Bedroom");
  await p.eval(() => ((navigator as any).connection.type = "cellular"));
  await p.until((s) => /On mobile data, so no Wi-Fi for/.test(document.querySelector(s)!.textContent!), WALK);
  await enough(p);
  await p.eval(() => ((navigator as any).connection.type = "wifi"));
  await p.until((s) => /Reply after/.test(document.querySelector(s)!.textContent!), WALK);
  await p.click("Finish", WALK);
  assert.match(await p.text(`${WALK} .verdict`), /“Bedroom” may have bad Wi-Fi/);
}));

test("a walk doesn't begin on mobile data", () => on({ before: FAST }, async (p) => {
  await p.eval(() => ((navigator as any).connection.type = "cellular"));
  await p.click("I'm beside the router, start", WALK);
  assert.match(await p.text(`${WALK} [role=status]`), /This device is on mobile data\. Connect it to the Wi-Fi/);
  assert.equal(await p.count(`${WALK} .rooms`), 0);
}));
