import { DropLog, EVERY } from "./drops.ts";

// In a worker, because browsers slow down the timers of pages in the background.

export type ToMonitor = "pause" | "resume" | "stop";
/** `failed` means it never connected at all. */
export type FromMonitor = { watch: DropLog["watch"]; failed?: true };

/** How long a new connection may take before trying another. Short at first, to
 * notice quickly when a brief dropout ends; then long enough for a slow link. */
const patience = () => (ever && retries <= 4 ? 1500 : 5000);
let retries = 0;

const send = (m: FromMonitor) => postMessage(m);
const log = new DropLog(Date.now());
let paused = false;
let ever = false; // has any connection opened?
let tries = 0;

interface Line { ws: WebSocket; opened: number; asked: number; made: number }
/** The connection in use, and while that one is silent, one more to replace it. */
let lines: Line[] = [];

function connect(): void {
  const url = new URL("/api/monitor", location.origin.replace(/^http/, "ws"));
  const line: Line = { ws: new WebSocket(url), opened: 0, asked: 0, made: Date.now() };
  line.ws.onopen = () => {
    ever = true;
    line.opened = Date.now();
    ask(line);
  };
  line.ws.onmessage = () => {
    const now = Date.now();
    if (paused || !line.asked) return;
    log.reply(now, now - line.asked);
    line.asked = 0;
    retries = 0;
    // It works, so the others aren't needed.
    for (const l of lines) if (l !== line) l.ws.close();
    lines = [line];
    send({ watch: log.watch });
  };
  line.ws.onclose = () => (lines = lines.filter((l) => l !== line));
  lines.push(line);
}
function ask(line: Line): void {
  const now = Date.now();
  log.ping(now);
  line.asked = now;
  line.ws.send(new Uint8Array(1));
}
function hangUp(): void {
  for (const l of lines) l.ws.close();
  lines = [];
}

let next = 0;
let told = 0;
function tick(): void {
  if (paused) return;
  const now = Date.now();
  if (log.tick(now, navigator.onLine)) hangUp(); // after sleep the old connection is probably dead
  if (!ever && lines.length === 0 && tries >= 3) {
    clearInterval(timer);
    return send({ watch: log.watch, failed: true });
  }
  const open = lines.find((l) => l.opened);
  if (now >= next && open && !open.asked) {
    next = now + EVERY;
    ask(open);
  }
  // Silence for a second, or no connection: try a fresh one. An old connection
  // repeats lost data ever more slowly, so it can notice an ending far too late.
  const pending = lines.filter((l) => !l.opened);
  for (const l of pending) if (now - l.made > patience()) l.ws.close();
  const silent = open?.asked && now - open.asked > 1000;
  if ((!open || silent) && pending.length === 0 && now - lastTry > 750) {
    lastTry = now;
    retries++;
    if (!ever) tries++;
    else if (!open) log.ping(now); // losing the connection is a question without an answer
    // Opened but silent ones are kept, but not more than two.
    const stale = lines.filter((l) => l.opened);
    if (stale.length > 1) stale.at(-1)!.ws.close();
    connect();
  }
  if (now - told > 2000) {
    told = now;
    send({ watch: log.watch });
  }
}
let lastTry = 0;
const timer = setInterval(tick, 250);
tick();

onmessage = (e: MessageEvent<ToMonitor>) => {
  if (e.data === "resume") {
    if (!paused) return;
    paused = false;
    log.resume(Date.now());
  } else if (!paused) {
    paused = true;
    log.tick(Date.now(), true);
    log.skip(0);
    hangUp();
  }
  if (e.data === "stop") {
    clearInterval(timer);
    log.stop(Date.now());
  }
  send({ watch: log.watch });
};
