import { ASK_AGAIN, BLOCKED, isBlocked } from "./blocked.ts";
import { type Msg, readMsgs, type Role } from "./help.ts";

/**
 * The line between a helper and the person helped. Both pages have the code; the
 * server only gets the name of a room, made from it one way, and passes on small
 * encrypted frames. See server/help.go for what it says itself.
 *
 * Each time the two meet, both send a "hi" with a fresh random number, and make a new
 * key from the two. A frame holds no counter: the reader uses its own, so one that is
 * repeated, left out, sent back or out of order can't be opened.
 */

export const LIFE = 60 * 60_000;
type Bytes = Uint8Array<ArrayBuffer>;
const bytes = (s: string): Bytes => new TextEncoder().encode(s);
const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));
export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string): Bytes => new Uint8Array(s.match(/../g)!.map((x) => parseInt(x, 16)));
const join = (...parts: Uint8Array[]): Bytes => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
};

/** Slow on purpose, like the codes for moving. The other salt keeps the two apart. */
export async function secrets(code: string): Promise<{ room: string; base: CryptoKey }> {
  const from = await crypto.subtle.importKey("raw", bytes(code), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: bytes("speedtest help 1"), iterations: 100_000 }, from, 48 * 8);
  return { room: hex(new Uint8Array(bits, 0, 16)), base: await crypto.subtle.importKey("raw", bits.slice(16), "HKDF", false, ["deriveKey"]) };
}
const derive = (base: CryptoKey, salt: Bytes, info: string) =>
  crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: bytes(info) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

const SALT = 16;
const IV = 12;
/** Who a page is to the other one. Not what it tells the server. */
const ID = 16;
/** For one meeting, from one side. */
const bound = (what: "hi" | "say", from: Role, met: number, n = 0) => bytes(`${what} ${from} ${met} ${n}`);
function counted(from: Role, n: number): Bytes {
  const iv = new Uint8Array(IV);
  iv[0] = from === "helper" ? 1 : 2;
  new DataView(iv.buffer).setUint32(8, n);
  return iv;
}

export async function sealHi(base: CryptoKey, from: Role, met: number, salt: Bytes, id: Bytes): Promise<Bytes> {
  const iv = random(IV);
  const key = await derive(base, new Uint8Array(0), "hi");
  return join(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound("hi", from, met) }, key, join(salt, id))));
}
export async function openHi(base: CryptoKey, from: Role, met: number, data: Bytes): Promise<{ salt: Bytes; id: Bytes }> {
  const key = await derive(base, new Uint8Array(0), "hi");
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.subarray(0, IV), additionalData: bound("hi", from, met) }, key, data.subarray(IV)));
  if (plain.length !== SALT + ID) throw new Error("not a hi");
  return { salt: plain.slice(0, SALT), id: plain.slice(SALT) };
}
export const talkKey = (base: CryptoKey, helper: Bytes, helped: Bytes) => derive(base, join(helper, helped), "talk");
export const seal = async (key: CryptoKey, from: Role, met: number, n: number, text: string): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: counted(from, n), additionalData: bound("say", from, met, n) }, key, bytes(text)));
export const unseal = async (key: CryptoKey, from: Role, met: number, n: number, data: Bytes): Promise<string> =>
  new TextDecoder("utf-8", { fatal: true }).decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: counted(from, n), additionalData: bound("say", from, met, n) }, key, data));

/** connecting: at first. waiting: the other isn't there yet. away: the other's
 * connection was lost. lost: ours was. */
export type Link = "connecting" | "waiting" | "connected" | "away" | "lost";
export type End = "stopped" | "left" | "expired" | "used" | "nothing" | "busy" | "replaced" | "refused" | "blocked" | "unreadable";

/** What makes a page the same one when it comes back. */
export interface Me {
  /** For the server, which keeps the place for whoever has it. */
  secret: string;
  /** For the other page. */
  id: string;
}
export const newMe = (): Me => ({ secret: hex(random(32)), id: hex(random(ID)) });

export interface LineOptions {
  role: Role;
  code: string;
  me: Me;
  /** The other page's id, if they met before. */
  peer: string | null;
  /** This page was already here before a reload, so it keeps trying where a new one would give up. */
  back?: boolean;
  until: number;
  onlink: (l: Link) => void;
  onend: (e: End) => void;
  onpeer: (id: string) => void;
  /** What to say each time they meet: all the other page has to know. */
  greet: () => Msg[];
  hear: (m: Msg) => void;
}

const other = (r: Role): Role => (r === "helper" ? "helped" : "helper");
/** The server says something every 10 seconds. */
const SILENT = 25_000;
const SLOW = 10_000;
/** Damaged frames in a row, each after a new start. */
const DAMAGED = 3;
/** Connections that never opened, before giving up. */
const TRIES = 4;
/** Tries to say goodbye after a Stop without a connection: about five minutes. */
const GOODBYES = 30;
const WHY: Record<number, End> = { 4002: "used", 4003: "expired", 4005: "replaced", 4006: "left", [BLOCKED]: "blocked" };

interface Meeting { met: number; salt: Bytes; key: CryptoKey | null; sent: number; got: number }

export class Line {
  private o: LineOptions;
  private peer: string | null;
  private keys: { room: string; base: CryptoKey } | null = null;
  private ws: WebSocket | null = null;
  private link: Link = "connecting";
  private meeting: Meeting | null = null;
  /** The site let this page in, now or before a reload. */
  private ever: boolean;
  private tries = 0;
  private damaged = 0;
  private heard = 0;
  private askedWhy = 0;
  private over = false;
  /** Stopped before the keys were there, so the goodbye is still to be said. */
  private bye = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Encrypting takes a moment, so what comes in and goes out each keeps its order here. */
  private incoming: Promise<void> = Promise.resolve();
  private outgoing: Promise<void> = Promise.resolve();

  constructor(o: LineOptions) {
    this.o = o;
    this.peer = o.peer;
    this.ever = o.back === true || o.peer !== null;
  }

  async start(): Promise<void> {
    this.timer = setInterval(() => this.look(SILENT), 2000);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.woke);
    if (typeof window !== "undefined") window.addEventListener("online", this.woke);
    this.keys = await secrets(this.o.code);
    if (this.bye) this.farewell(GOODBYES);
    else this.connect();
  }
  /** Ends it for both, for good. */
  stop(): void {
    this.end("stopped");
  }
  /** Leaves without a word, as when the page closes: it may come back. */
  leave(): void {
    this.quiet();
    this.ws?.close();
    this.ws = null;
  }
  /** Something is still on its way out, so what can wait should. */
  get busy(): boolean {
    return (this.ws?.bufferedAmount ?? 0) > 0;
  }
  /** Only while connected; what matters is in `greet`, for the next time they meet. */
  send(...msgs: Msg[]): void {
    const m = this.meeting;
    if (!m?.key || this.link !== "connected") return;
    this.post(m, async () => seal(m.key!, this.o.role, m.met, m.sent++, JSON.stringify(msgs)));
  }

  private post(m: Meeting, make: () => Promise<Bytes>): void {
    const ws = this.ws;
    this.outgoing = this.outgoing.then(async () => {
      if (this.meeting !== m) return;
      const data = await make();
      if (this.meeting === m && ws?.readyState === 1) ws.send(join(new Uint8Array([m.met >> 8, m.met & 255]), data));
    }).catch(() => this.lost());
  }

  private open(): WebSocket {
    return new WebSocket(new URL("/api/help", location.origin.replace(/^http/, "ws")));
  }
  private hello(ws: WebSocket, room: string): void {
    ws.send(`${this.o.role} ${this.o.me.secret} ${room}`);
  }
  private connect(): void {
    if (this.over || !this.keys) return;
    clearTimeout(this.retry);
    this.drop();
    const { room } = this.keys;
    const ws = this.open();
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.heard = Date.now();
    let opened = false;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      opened = true;
      this.ever = true;
      this.heard = Date.now();
      this.hello(ws, room);
    };
    ws.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (ws !== this.ws) return;
      this.heard = Date.now();
      if (typeof data === "string") this.control(ws, data);
      else this.incoming = this.incoming.then(() => this.frame(ws, new Uint8Array(data)));
    };
    ws.onclose = (e) => { if (ws === this.ws) this.closed(e.code, opened); };
  }
  /** Forgets the connection at once: closing a dead one can take the browser minutes. */
  private drop(): void {
    const ws = this.ws;
    this.ws = null;
    this.meeting = null;
    ws?.close();
  }

  private control(ws: WebSocket, text: string): void {
    const met = Number(/^here (\d{1,5})$/.exec(text)?.[1] ?? 0);
    if (text === "tick") ws.send("tick");
    else if (text === "wait") {
      this.tries = 0;
      this.meeting = null;
      this.set(this.peer ? "away" : "waiting");
    } else if (text === "gone") {
      this.meeting = null;
      this.set("away");
    } else if (met > 0 && met < 65536) {
      this.tries = 0;
      const m: Meeting = (this.meeting = { met, salt: random(SALT), key: null, sent: 0, got: 0 });
      this.post(m, () => sealHi(this.keys!.base, this.o.role, met, m.salt, fromHex(this.o.me.id)));
    }
  }

  private async frame(ws: WebSocket, data: Bytes): Promise<void> {
    const m = this.meeting;
    // One from before they met again may still have been on its way.
    if (ws !== this.ws || !m || data.length < 2 || data[0]! * 256 + data[1]! !== m.met) return;
    const from = other(this.o.role);
    const rest = data.slice(2);
    let text = "";
    try {
      if (m.key) text = await unseal(m.key, from, m.met, m.got++, rest);
      else {
        const hi = await openHi(this.keys!.base, from, m.met, rest);
        const key = await talkKey(this.keys!.base, ...((from === "helper" ? [hi.salt, m.salt] : [m.salt, hi.salt]) as [Bytes, Bytes]));
        if (this.meeting !== m) return;
        // The server forgets who was here when it restarts. This page doesn't.
        if (this.peer && this.peer !== hex(hi.id)) return this.end("used");
        if (!this.peer) this.o.onpeer((this.peer = hex(hi.id)));
        m.key = key;
        this.set("connected");
        return this.send(...this.o.greet());
      }
    } catch {
      if (this.meeting !== m) return;
      if (++this.damaged >= DAMAGED) this.end("unreadable");
      else this.lost();
      return;
    }
    if (this.meeting !== m) return;
    this.damaged = 0;
    const msgs = readMsgs(from, text);
    if (!msgs) return this.end("unreadable");
    for (const msg of msgs) if (!this.over) this.o.hear(msg);
  }

  private closed(code: number, opened = false): void {
    this.ws = null;
    const why = WHY[code];
    if (why) this.end(why, false);
    // After a restart of the server, the helper's page has to be back first.
    else if (code === 4001 && !this.peer) this.end("nothing", false);
    else if (code === 4004 && !this.peer) this.end("busy", false);
    else if (!this.ever && ++this.tries >= TRIES) this.end("refused", false);
    else {
      this.lost();
      if (!opened && this.ever) void this.askWhy();
    }
  }
  /** If this network was blocked while there was no connection, trying again leads nowhere. */
  private async askWhy(): Promise<void> {
    if (Date.now() - this.askedWhy < ASK_AGAIN) return;
    this.askedWhy = Date.now();
    if ((await isBlocked()) && this.ws?.readyState !== 1) this.end("blocked", false);
  }
  private lost(): void {
    if (this.over) return;
    this.drop();
    if (this.ever) this.set("lost");
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), Math.min(SLOW, 500 * 2 ** (this.ever ? this.tries++ : this.tries)));
  }
  private look(silent: number): void {
    if (Date.now() >= this.o.until) return this.end("expired");
    if (this.ws && Date.now() - this.heard > (this.ws.readyState === 0 ? SLOW : silent)) {
      if (this.ever) this.lost();
      else {
        this.drop(); // browsers open one at a time, so this one could hold up the next
        this.closed(0);
      }
    }
  }
  /** A phone's screen came back on, or its network did. */
  private woke = (): void => {
    if (this.over || !this.keys || (typeof document !== "undefined" && document.hidden)) return;
    this.look(SLOW + 2000);
    if (!this.ws && !this.over) this.connect();
  };

  private set(l: Link): void {
    if (this.over || l === this.link) return;
    this.link = l;
    this.o.onlink(l);
  }
  private quiet(): void {
    this.over = true;
    clearTimeout(this.retry);
    clearInterval(this.timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.woke);
    if (typeof window !== "undefined") window.removeEventListener("online", this.woke);
  }
  private end(why: End, bye = true): void {
    if (this.over) return;
    this.quiet();
    const ws = this.ws;
    const open = ws?.readyState === 1;
    if (bye && open) ws.send("bye");
    this.drop();
    if (why === "stopped" && this.ever) {
      if (!open) this.farewell(GOODBYES);
      // It looked open, but the goodbye may not have arrived.
      else ws.onclose = (e) => { if (!this.told(e)) this.farewell(GOODBYES); };
    }
    this.o.onend(why);
  }
  /** Does this end of a connection mean that no goodbye is needed any more? The server hangs up
   * with 1000 only once it has read one. Any other reason may be over in a moment. */
  private told(e: CloseEvent): boolean {
    return e.wasClean && ([1000, 4002, 4003, 4006, BLOCKED].includes(e.code) || (e.code === 4001 && !this.peer));
  }
  /** Without a goodbye, the other page would wait for this one until the hour is over.
   * Says nothing else, and hears nothing. */
  private farewell(tries: number): void {
    if (!this.keys) return void (this.bye = true);
    if (tries === 0 || Date.now() >= this.o.until) return;
    const { room } = this.keys;
    const ws = this.open();
    const again = (ms: number) => {
      ws.onopen = ws.onclose = null;
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.farewell(tries - 1), ms);
    };
    // A dead connection may not say for minutes that it is over.
    this.retry = setTimeout(() => { again(0); ws.close(); }, SILENT);
    ws.onopen = () => {
      this.hello(ws, room);
      ws.send("bye"); // closing now would hide whether the server took it
    };
    ws.onclose = (e) => {
      if (this.told(e)) clearTimeout(this.retry);
      else again(SLOW);
    };
  }
}

/** Keeps the screen on, as a phone that locks loses its connection. Returns how to stop. */
export function stayAwake(): () => void {
  let lock: WakeLockSentinel | null = null;
  let over = false;
  const get = async () => {
    if (document.hidden) return;
    const l = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;
    if (over) void l?.release();
    else lock = l;
  };
  document.addEventListener("visibilitychange", get);
  void get();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", get);
    void lock?.release();
  };
}
