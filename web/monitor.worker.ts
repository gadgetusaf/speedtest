import { ASK_AGAIN, askSite, BLOCKED, GOING_AWAY } from "./blocked.ts";
import { DropLog, EVERY, steady } from "./drops.ts";

// In a worker, because browsers slow down the timers of pages in the background.

export type ToMonitor = "pause" | "resume" | "stop" | "froze";
/** `failed` means it never connected at all; `waking`, that nothing has answered since the
 * device slept; `restarting`, since the site said that it restarts; `back`, that the site answers
 * again, but no connection is open yet. `blocked`: the site ended it on purpose, and these are
 * the last words. */
export type FromMonitor = { watch: DropLog["watch"]; failed?: true; waking?: true; restarting?: true; back?: true; blocked?: true };

/** How long a new connection may take before trying another. Short at first, to
 * notice quickly when a brief dropout ends; then long enough for a slow link. */
const patience = () => (counts && retries <= 4 ? 1500 : 5000);
let retries = 0;
/** The timer fires every 250 ms, so a gap this long means we were held up. */
const HELD_UP = 2000;

const send = (m: FromMonitor) => postMessage(m);
const clock = steady();
let told = 0;
function report(): void {
  told = clock();
  send({ watch: log.watch, ...(log.waking && { waking: true }), ...(log.restarting && { restarting: true }), ...(log.back && { back: true }) });
}
const log = new DropLog(clock());
let paused = false;
let ever = false; // has any connection opened?
let tries = 0;
/** Is being without a connection trouble? Not at first, nor after hanging up
 * ourselves, until a new try fails. */
let counts = false;

/** `late`: its answer may have waited for us, so it says nothing about the ping. */
interface Line { ws: WebSocket; opened: number; asked: number; made: number; late: boolean }
/** The connection in use, and while that one is silent, one more to replace it. */
let lines: Line[] = [];

function connect(): void {
  const url = new URL("/api/monitor", location.origin.replace(/^http/, "ws"));
  const line: Line = { ws: new WebSocket(url), opened: 0, asked: 0, made: clock(), late: false };
  line.ws.onopen = () => {
    ever = counts = true;
    line.opened = clock();
    ask(line);
  };
  line.ws.onmessage = () => {
    const now = clock();
    if (paused || !line.asked) return;
    notice(now);
    if (log.reply(now, line.late ? null : now - line.asked)) return hangUp();
    line.asked = 0;
    retries = 0;
    trouble = false;
    // It works, so the others aren't needed.
    for (const l of lines) if (l !== line) l.ws.close();
    lines = [line];
    report();
  };
  line.ws.onclose = (e) => {
    if (e.code === BLOCKED && line.opened && lines.includes(line)) return refused();
    if (e.code === GOING_AWAY && line.opened && !paused && lines.includes(line)) {
      const now = clock();
      notice(now);
      if (log.restarted(now)) hangUp();
      report();
    }
    if (ever && !line.opened && lines.includes(line)) {
      counts = true;
      log.ping(line.made);
      if (!paused) void askWhy();
    }
    lines = lines.filter((l) => l !== line);
  };
  lines.push(line);
}
function ask(line: Line): void {
  const now = clock();
  log.ping(now);
  line.asked = now;
  line.late = false;
  line.ws.send(new Uint8Array(1));
}
/** When this code last ran. */
let ran = clock();
/** A busy or half frozen device, or a clock put forward, can hold up everything here for
 * seconds, answers included. That isn't silence on the line. */
function notice(now: number): void {
  if (now - ran > HELD_UP) {
    log.heldUp(now);
    for (const l of lines) if (l.asked && !l.late) {
      l.late = true;
      l.asked = now;
    }
  }
  ran = now;
}
function hangUp(): void {
  for (const l of lines) l.ws.close();
  lines = [];
  tries = 0;
  counts = false;
}

let askedWhy = -ASK_AGAIN;
let over = false;
/** Since the last answer, something else than a block was in the way. */
let trouble = false;
async function askWhy(): Promise<void> {
  const now = clock();
  if (now - askedWhy < ASK_AGAIN) return;
  askedWhy = now;
  const said = await askSite();
  if (over || paused) return;
  if (said === "blocked") {
    // One that got in meanwhile knows better.
    if (!lines.some((l) => l.opened)) refused();
    return;
  }
  trouble = true;
  const then = clock();
  notice(then);
  if (said !== "works") return log.unreached(then, now);
  if (log.reached(then)) hangUp();
  report();
}
/** Every new try would be refused too, and look like a dropout. */
function refused(): void {
  const now = clock();
  notice(now);
  over = true;
  if (!trouble) log.forgive();
  clearInterval(timer);
  hangUp();
  log.stop(now);
  send({ watch: log.watch, blocked: true });
}

let next = 0;
function tick(): void {
  const now = clock();
  notice(now);
  if (paused) return log.idle(now);
  if (log.tick(now, navigator.onLine)) hangUp(); // after sleep the old connection is probably dead
  if (!ever && lines.length === 0 && tries >= 3) {
    clearInterval(timer);
    return send({ watch: log.watch, failed: true });
  }
  const opened = lines.filter((l) => l.opened);
  const [open] = opened;
  if (now >= next && open && !open.asked) {
    next = now + EVERY;
    ask(open);
  }
  // Silence for a second, or no connection: try a fresh one. An old connection
  // repeats lost data ever more slowly, so it can notice an ending far too late.
  const pending = lines.filter((l) => !l.opened);
  for (const l of pending) if (now - l.made > patience()) l.ws.close();
  const silent = opened.every((l) => l.asked && now - l.asked > 1000);
  if (silent && pending.length === 0 && now - lastTry > 750) {
    lastTry = now;
    retries++;
    if (!ever) tries++;
    else if (!open && counts) log.ping(now); // losing the connection is a question without an answer
    // Opened but silent ones are kept, but not more than two.
    if (opened.length > 1) opened.at(-1)!.ws.close();
    connect();
  }
  if (now - told > 2000) report();
}
let lastTry = 0;
const timer = setInterval(tick, 250);
tick();

onmessage = (e: MessageEvent<ToMonitor>) => {
  const now = clock();
  notice(now);
  if (e.data === "froze") {
    if (!paused) log.froze(now);
  } else if (e.data === "resume") {
    if (!paused) return;
    paused = false;
    log.resume(now);
  } else if (!paused) {
    paused = true;
    log.pause(now);
    hangUp();
  } else if (e.data === "stop") log.resume(now);
  if (e.data === "stop") {
    over = true;
    clearInterval(timer);
    log.stop(now);
  }
  report();
};
