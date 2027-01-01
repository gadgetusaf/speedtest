// Opens the built page in Chrome for the tests in this folder. Needs no packages:
// it talks to Chrome over its own debugging connection. Run with `npm run test:page`.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const SITE = process.env.SITE ?? join(import.meta.dirname, "../../node_modules/.cache/speedtest-site");
const CHROME = process.env.CHROME ?? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync);

/** MB for one Chrome with all its pages, and for the scripts of one page. A fault in the page can
 * make it grow without end, and that takes the whole computer down. */
const MEMORY = 4096;
const SCRIPTS = 1024;

export const ALL = ["guide", "history", "times", "wifi", "walk", "device", "monitor", "finder", "repeat", "move", "help"];
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface PageOptions {
  /** With a query or #hash if wanted. */
  path?: string;
  /** localStorage before the page starts; objects are saved as JSON. */
  storage?: Record<string, unknown>;
  /** sessionStorage, likewise. */
  session?: Record<string, unknown>;
  /** Rows that are open. Default: all. null: as for a new visitor. */
  open?: string[] | null;
  width?: number;
  dark?: boolean;
  /** Use the real speed test or drop monitor. Default: fakes, driven with `tell`. */
  real?: ("engine" | "monitor")[];
  /** Don't wait for the tools, which load after the page itself. */
  early?: boolean;
  /** Requests that wait for `held`, such as "*later-*.js". */
  hold?: string;
  /** JavaScript to run before the page's own. */
  before?: string;
}

/** Runs in the page before anything else. Fakes answer only when told to. */
const FAKES = `(real) => {
  const now = Date.now.bind(Date); window.__skew = 0; Date.now = () => now() + window.__skew;
  const Real = window.Worker; window.__workers = { engine: [], monitor: [] };
  window.Worker = class extends EventTarget {
    constructor(url, options) {
      const kind = /monitor/.test(String(url)) ? "monitor" : "engine";
      if (real.includes(kind)) return new Real(url, options);
      super(); this.got = []; this.ended = false; window.__workers[kind].push(this);
    }
    postMessage(m) { this.got.push(m); }
    terminate() { this.ended = true; }
    tell(data) { if (this.ended) return; const e = new MessageEvent("message", { data }); this.onmessage?.(e); this.dispatchEvent(e); }
  };
}`;

export class Page {
  /** Errors the page logged or threw. \`close\` fails if there are any; empty it if you caused them. */
  errors: string[] = [];
  readonly url: string;
  readonly send: (method: string, params?: object) => Promise<any>;
  /** Chrome's id for the storage and permissions of this page. */
  context = "";
  /** As in PageOptions. */
  early = false;
  private how: "wait" | "pass" | "fail" | "gone" = "wait";
  private waiting: string[] = [];
  private looking = new Set<(method: string, params: any) => void>();
  constructor(url: string, send: Page["send"]) {
    this.url = url;
    this.send = send;
  }
  /** What `pick` finds in the next events of this kind. Call it before what causes them. */
  next<T>(method: string, pick: (params: any) => T | undefined): Promise<T> {
    return new Promise((ok, no) => {
      const look = (m: string, params: any) => {
        const found = m === method ? pick(params) : undefined;
        if (found === undefined) return;
        clearTimeout(timer);
        this.looking.delete(look);
        ok(found);
      };
      const timer = setTimeout(() => { this.looking.delete(look); no(new Error(`${method} never came`)); }, 5000);
      this.looking.add(look);
    });
  }
  /** What becomes of the requests that `hold` names, now and from now on: "fail" is a lost
   * connection, and "gone" a server that no longer has the file. */
  async held(how: Page["how"]): Promise<void> {
    this.how = how;
    if (how === "wait") return;
    await Promise.all(this.waiting.splice(0).map((requestId) =>
      how === "pass" ? this.send("Fetch.continueRequest", { requestId })
      : how === "fail" ? this.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" })
      : this.send("Fetch.fulfillRequest", { requestId, responseCode: 404 })));
  }
  /** Chrome sent an event about this page. */
  heard(method: string, params: any): void {
    if (method === "Fetch.requestPaused") {
      this.waiting.push(params.requestId);
      void this.held(this.how).catch(() => {}); // the page may be gone
    }
    if (method === "Runtime.exceptionThrown") this.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Log.entryAdded" && params.entry.level === "error") this.errors.push(`${params.entry.text} ${params.entry.url ?? ""}`);
    for (const look of [...this.looking]) look(method, params);
  }
  /** Runs a function (given JSON-able arguments) or an expression in the page. */
  async eval<T = any, A extends unknown[] = unknown[]>(code: string | ((...args: A) => T), ...args: A): Promise<Awaited<T>> {
    const expression = typeof code === "string" ? code : `(${code})(${args.map((a) => JSON.stringify(a) ?? "undefined").join()})`;
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\nin ${expression.slice(0, 300)}`);
    return r.result.value;
  }
  /** Waits until it returns something true, and returns that. */
  async until<T, A extends unknown[]>(code: string | ((...args: A) => T), ...args: A): Promise<Awaited<T>> {
    const end = performance.now() + 5000;
    for (;;) {
      const v = await this.eval(code, ...args);
      if (v) return v;
      if (performance.now() > end) throw new Error(`Never became true: ${code}\nThe page says:\n${(await this.text("body")).slice(0, 1500)}`);
      await sleep(20);
    }
  }
  /** Visible text of the first match, or "" if there is none. */
  text(selector: string): Promise<string> {
    return this.eval((s) => document.querySelector<HTMLElement>(s)?.innerText ?? "", selector);
  }
  count(selector: string): Promise<number> {
    return this.eval((s) => document.querySelectorAll(s).length, selector);
  }
  /** Clicks a button, link or summary by its exact text or label, within \`inside\`. */
  async click(name: string, inside = "body"): Promise<void> {
    const press = () => this.eval((name, inside) => {
      const all = [...document.querySelectorAll<HTMLElement>(`:is(${inside}) :is(button, a, summary)`)];
      const e = all.find((x) => x.textContent!.trim() === name || x.getAttribute("aria-label") === name);
      if (!e || (e as HTMLButtonElement).disabled) return false;
      if (e.ariaDisabled === "true") return "soon"; // for a moment after its meaning changed
      e.click();
      return true;
    }, name, inside);
    let ok = await press();
    for (let i = 0; ok === "soon" && i < 100; i++) {
      await sleep(30);
      ok = await press();
    }
    assert.ok(ok === true, `no enabled "${name}" to click in ${inside}`);
    await this.settle();
  }
  /** Fills in a field, or chooses in a select, as a person would. */
  async fill(selector: string, value: string | boolean): Promise<void> {
    await this.eval((s, v) => {
      const e = document.querySelector<HTMLInputElement>(s);
      if (!e) throw new Error(`no ${s}`);
      if (typeof v === "boolean") { if (e.checked !== v) e.click(); return; }
      e.value = v;
      for (const t of ["input", "change"]) e.dispatchEvent(new Event(t, { bubbles: true }));
    }, selector, value);
    await this.settle();
  }
  async key(key: string, code = key, windowsVirtualKeyCode = { Enter: 13, Tab: 9, Escape: 27, " ": 32 }[key] ?? 0): Promise<void> {
    const text = key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, text, windowsVirtualKeyCode });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
    await this.settle();
  }
  /** Gives a file input a file with this content. */
  async upload(selector: string, content: string, name = "file.json"): Promise<void> {
    await this.eval((s, content, name) => {
      const e = document.querySelector<HTMLInputElement>(s)!;
      const d = new DataTransfer();
      d.items.add(new File([content], name));
      e.files = d.files;
      e.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, content, name);
    await sleep(30);
    await this.settle();
  }
  /** The newest fake worker's messages from the page. */
  asked(kind: "engine" | "monitor"): Promise<any[]> {
    return this.eval((k) => (window as any).__workers[k].at(-1)?.got ?? [], kind);
  }
  /** Makes the newest fake worker answer the page. */
  async tell(kind: "engine" | "monitor", message: unknown): Promise<void> {
    await this.until((k) => (window as any).__workers[k].length > 0, kind);
    await this.eval((k, m) => (window as any).__workers[k].at(-1).tell(m), kind, message);
    await this.settle();
  }
  /** Moves the page's Date.now forward. Timers don't jump along. */
  skew(ms: number): Promise<unknown> {
    return this.eval((ms) => void ((window as any).__skew += ms), ms);
  }
  saved<T = any>(key: string): Promise<T> {
    return this.eval((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
  }
  /** Lets the page redraw. */
  settle(): Promise<unknown> {
    return this.eval(() => new Promise((r) => setTimeout(r, 0)));
  }
  async reload(): Promise<void> {
    // Until the new page is there, the old one still answers. This tells them apart.
    await this.eval("window.__left = true").catch(() => {});
    await this.send("Page.reload");
    await this.ready();
  }
  async ready(): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (await this.eval((early) => !(window as any).__left && !!document.querySelector("main") && (early || (document.readyState === "complete" && !document.querySelector(".coming"))), this.early).catch(() => false)) return void (await this.settle());
      await sleep(15);
    }
    throw new Error(`The page never opened: ${this.errors.join("\n")}`);
  }
  /** For a page that isn't open yet. */
  size(width: number, height = 900): Promise<unknown> {
    return this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  }
  async resize(width: number, height = 900): Promise<void> {
    await this.size(width, height);
    await sleep(30);
  }
  async screenshot(file: string): Promise<void> {
    writeFileSync(file, Buffer.from((await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })).data, "base64"));
  }
  async close(): Promise<void> {
    await this.send("Page.close");
    assert.deepEqual(this.errors, [], "errors on the page");
  }
}

const freePort = () => new Promise<number>((ok, no) => {
  const s = createServer().once("error", no).listen(0, "127.0.0.1", () => {
    const { port } = s.address() as { port: number };
    s.close(() => ok(port));
  });
});

/** Stops a process and all it started: Chrome has its own group. */
const kill = (k: ChildProcess) => { try { process.kill(-k.pid!, "SIGKILL"); } catch { k.kill("SIGKILL"); } };

/** Starts the site and one Chrome. Every page gets its own empty storage. */
export async function browser(...siteArgs: string[]) {
  assert.ok(existsSync(SITE), "Run this with `npm run test:page`, which builds the site first.");
  assert.ok(CHROME, "Chrome wasn't found. Put its path in CHROME.");
  const dir = mkdtempSync(join(tmpdir(), "speedtest-page-"));
  const kids: ChildProcess[] = [];
  const stop = () => kids.forEach(kill);
  process.once("exit", () => {
    stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* The system clears it one day. */ }
  });
  // Otherwise stopping the tests would leave Chrome and the site running.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => process.exit(1));

  /** Returns the address of a new site. */
  const start = async (siteArgs: string[]): Promise<string> => {
    const port = await freePort();
    let log = "";
    const site = spawn(SITE, [`-addr=127.0.0.1:${port}`, "-max-tests=0", "-tests-per-hour=0", ...siteArgs], { stdio: ["ignore", "ignore", "pipe"] });
    kids.push(site);
    site.stderr!.on("data", (d) => (log += d));
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break;
      if (i > 200 || site.exitCode !== null) throw new Error(`The site didn't start: ${log}`);
      await sleep(15);
    }
    return base;
  };
  const base = await start(siteArgs);

  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", "--no-first-run", "--disable-breakpad", "--disable-crash-reporter", "--disable-component-update", "--disable-background-networking", "--disable-gpu", "--mute-audio", "--hide-scrollbars", `--js-flags=--max-old-space-size=${SCRIPTS}`,
    ...(process.env.CI ? ["--no-sandbox"] : []), `--user-data-dir=${dir}`, "about:blank"], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  kids.push(chrome);
  const socket = await new Promise<string>((ok, no) => {
    let out = "";
    chrome.stderr!.on("data", (d) => { if (out.length > 1e6) return; const m = (out += d).match(/ws:\S+/); if (m) ok(m[0]); });
    chrome.once("exit", () => no(new Error(`Chrome didn't start: ${out}`)));
  });
  let gone = "Chrome has closed";
  let looking = false;
  const guard = setInterval(() => {
    if (looking) return;
    looking = true;
    execFile("ps", ["-axo", "pgid=,rss="], (_, out) => {
      looking = false;
      if (chrome.exitCode !== null || chrome.signalCode !== null) return;
      let used = 0;
      for (const line of out.split("\n")) {
        const [group, kb] = line.trim().split(/\s+/).map(Number);
        if (group === chrome.pid) used += kb! / 1024;
      }
      if (used <= MEMORY) return;
      gone = `Chrome was stopped, as it used ${Math.round(used)} MB`;
      kill(chrome);
    });
  }, 1000);
  guard.unref();

  const ws = new WebSocket(socket);
  await new Promise<void>((ok, no) => {
    ws.onopen = () => ok();
    ws.onerror = () => no(new Error("Chrome doesn't answer"));
  });
  let id = 0;
  const calls = new Map<number, { sessionId?: string; answer: (m: any) => void }>();
  /** Without this, tests would wait forever for a Chrome or a page that is gone. */
  const giveUp = (message: string, of?: string) => {
    for (const [n, c] of calls) if (!of || c.sessionId === of) { calls.delete(n); c.answer({ error: { message } }); }
  };
  ws.onclose = () => giveUp(gone);
  const crashed = new Set<string>();
  const pages = new Map<string, Page>();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data as string);
    calls.get(m.id)?.answer(m);
    calls.delete(m.id);
    if (!m.method) return;
    pages.get(m.sessionId)?.heard(m.method, m.params);
    if (m.method === "Inspector.targetCrashed") {
      crashed.add(m.sessionId);
      giveUp("the page has crashed", m.sessionId);
    }
    // A closed page leaves its storage and its service worker behind, a process that goes on for
    // half a minute. With hundreds of tests that adds up.
    const left = m.method === "Target.detachedFromTarget" ? pages.get(m.params.sessionId) : undefined;
    if (left?.context) {
      pages.delete(m.params.sessionId);
      void call("Target.disposeBrowserContext", { browserContextId: left.context }).catch(() => {});
    }
  };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((ok, no) => {
    if (ws.readyState !== WebSocket.OPEN) return no(new Error(`${method}: ${gone}`));
    if (sessionId && crashed.has(sessionId) && method !== "Page.close") return no(new Error(`${method}: the page has crashed`));
    calls.set(++id, { sessionId, answer: (m) => (m.error ? no(new Error(`${method}: ${m.error.message}`)) : ok(m.result)) });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

  const opener = (base: string) => async (o: PageOptions = {}): Promise<Page> => {
    const { browserContextId } = await call("Target.createBrowserContext");
    const { targetId } = await call("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const p = new Page(base + (o.path ?? "/"), (method, params) => call(method, params, sessionId));
    p.context = browserContextId;
    p.early = o.early ?? false;
    pages.set(sessionId, p);
    const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
    const local = { ...(o.open === null ? {} : { "speedtest.open": o.open ?? ALL, "speedtest.layers": ["numbers", "tools"] }), ...o.storage };
    const fill = (name: string, all: Record<string, unknown>) =>
      `for (const [k, v] of ${JSON.stringify(Object.entries(all).map(([k, v]) => [k, text(v)]))}) ${name}.setItem(k, v);`;
    // Only once, so that a reload keeps what the page saved.
    const seed = {
      source: `if (location.origin === ${JSON.stringify(base)}) { if (!sessionStorage.__seeded) { sessionStorage.__seeded = 1; ${fill("localStorage", local)} ${fill("sessionStorage", o.session ?? {})} } (${FAKES})(${JSON.stringify(o.real ?? [])}); ${o.before ?? ""} }`,
    };
    await Promise.all([
      ...["Inspector.enable", "Runtime.enable", "Log.enable", "Page.enable", "Network.enable"].map((m) => p.send(m)),
      p.size(o.width ?? 1200),
      p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: o.dark ? "dark" : "light" }] }),
      p.send("Page.addScriptToEvaluateOnNewDocument", seed),
      ...(o.hold ? [p.send("Fetch.enable", { patterns: [{ urlPattern: o.hold }] })] : []),
    ]);
    await p.send("Page.navigate", { url: p.url });
    await p.ready();
    // Tests that block storage can't have these open from the start.
    if (o.open !== null) await p.eval(() => { for (const d of document.querySelectorAll<HTMLDetailsElement>("details.layer")) d.open = true; });
    await p.settle();
    return p;
  };

  return {
    base,
    page: opener(base),
    /** To Chrome itself, not to a page. */
    send: (method: string, params?: object) => call(method, params),
    /** Another site for the same Chrome, as a second Chrome takes hundreds of MB. */
    async also(...siteArgs: string[]) {
      const base = await start(siteArgs);
      return { base, page: opener(base) };
    },
    /** The running service worker of a page. Only `eval` makes sense there. It stays awake from now on. */
    async worker(p: Page): Promise<Page> {
      for (let i = 0; i < 200; i++, await sleep(20)) {
        const { targetInfos } = await call("Target.getTargets");
        const t = targetInfos.find((t: any) => t.type === "service_worker" && t.browserContextId === p.context);
        if (!t) continue;
        const { sessionId } = await call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
        return new Page(t.url, (method, params) => call(method, params, sessionId));
      }
      throw new Error("No service worker is running");
    },
    async close() {
      clearInterval(guard);
      ws.close();
      stop();
      // A helper that Chrome leaves behind can hold these open, and the test would never end.
      for (const k of kids) k.stderr!.destroy();
      await Promise.all(kids.map((k) => k.exitCode !== null || k.signalCode !== null || new Promise((r) => k.once("exit", r))));
      kids.length = 0; // their numbers may go to other programs now
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}
