/** For `before`: the page's time runs ten times as fast as real life, and replies take as long as
 * `__takes` says. Each timer finds the clock at the moment it was set for, however late the
 * computer gets to it, so a busy computer can't make the Wi-Fi look bad. Kept over a reload. */
export const FAST = `{
  const wall = Date.now, often = setInterval, real = performance.now.bind(performance), began = real();
  const start = wall() + Number(sessionStorage.__clock ?? 0);
  let now = start, id = 0, busy = false;
  const timers = new Map(), next = new MessageChannel();
  Date.now = () => Math.floor(now) + window.__skew * 10;
  addEventListener("pagehide", () => (sessionStorage.__clock = Date.now() - wall()));
  const set = (every) => (f, ms = 0, ...a) => (timers.set(++id, { at: now + Math.max(1, ms), every: every && Math.max(1, ms), run: () => f(...a) }), id);
  window.setTimeout = set(false);
  window.setInterval = set(true);
  window.clearTimeout = window.clearInterval = (id) => void timers.delete(id);
  // One at a time, as the page's own promises come in between.
  const go = () => {
    const until = start + (real() - began) * 10;
    let first;
    for (const [id, t] of timers) if (t.at <= until && !(t.at >= first?.at)) first = { ...t, id };
    busy = !!first;
    if (!first) return void (now = Math.max(now, until));
    now = Math.max(now, first.at);
    if (first.every) timers.get(first.id).at = now + first.every; else timers.delete(first.id);
    next.port2.postMessage(0);
    first.run();
  };
  next.port1.onmessage = go;
  often(() => busy || go(), 5);
  window.__takes = 10;
  window.WebSocket = class {
    static OPEN = 1; readyState = 0;
    constructor() { window.setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 20); }
    send() { window.setTimeout(() => this.readyState === 1 && this.onmessage?.({}), window.__takes); }
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  };
}`;
