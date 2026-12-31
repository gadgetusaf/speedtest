import { anySignal } from "../engine/compat.ts";
import { MAX_FILE } from "./backup.ts";

/** Sends a backup straight to another device. Both have the code; the server only
 * gets the name of a room, made from it one way, and passes on encrypted data. */

export const LIFE = 10 * 60_000;
/** No I, L, O or U, which are easily misread. 16 of these are 80 random bits. */
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const HASH = "#move=";

export const newCode = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => LETTERS[b & 31]).join("");
export const showCode = (code: string) => code.match(/.{4}/g)!.join("-");
export function readCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s\-–—]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return code.length === 16 && [...code].every((c) => LETTERS.includes(c)) ? code : null;
}
/** The part after # is never sent to the server. */
export const toLink = (page: string, code: string) => page + HASH + code;
/** Undefined if the address has no code; null if it has a broken one. */
export const fromLink = (hash: string) => (hash.startsWith(HASH) ? readCode(hash.slice(HASH.length)) : undefined);
/** A code as typed, or the whole link pasted in its place. */
export function readTyped(typed: string): string | null {
  const at = typed.indexOf(HASH);
  return readCode(at < 0 ? typed : typed.slice(at + HASH.length));
}

type Why = "expired" | "nothing" | "busy" | "blocked" | "lost" | "unreadable";
export class MoveError extends Error {
  readonly why: Why;
  constructor(why: Why) {
    super(why);
    this.why = why;
  }
}

/** Slow on purpose, so that the server couldn't try codes even with a room's name. */
export async function secrets(code: string): Promise<{ room: string; key: CryptoKey }> {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const from = await crypto.subtle.importKey("raw", bytes(code), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: bytes("speedtest move 1"), iterations: 100_000 }, from, 48 * 8);
  return {
    room: [...new Uint8Array(bits, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    key: await crypto.subtle.importKey("raw", bits.slice(16), "AES-GCM", false, ["encrypt", "decrypt"]),
  };
}

const IV = 12;
export async function seal(text: string, key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  const small = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, small));
  const out = new Uint8Array(IV + sealed.length);
  out.set(iv);
  out.set(sealed, IV);
  return out;
}
/** Fails if anything was changed or cut off on the way. */
export async function unseal(data: Uint8Array<ArrayBuffer>, key: CryptoKey): Promise<string> {
  try {
    const small = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.subarray(0, IV) }, key, data.subarray(IV));
    return await gunzip(small, MAX_FILE);
  } catch {
    throw new MoveError("unreadable");
  }
}
/** A small file can unpack to something enormous, so this fails above `most` bytes. */
export async function gunzip(small: BlobPart, most: number): Promise<string> {
  const reader = new Blob([small]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return await new Blob(parts).text();
    if ((size += value.length) > most) {
      await reader.cancel();
      throw new Error("too big");
    }
    parts.push(value);
  }
}

const post = (room: string, what: string, signal: AbortSignal, ms: number, body?: Uint8Array<ArrayBuffer>) =>
  fetch(`/api/move/${room}/${what}`, { method: "POST", cache: "no-store", body: body ?? null, signal: anySignal(signal, AbortSignal.timeout(ms)) });
const busy = (r: Response) => r.status === 429 || (r.status === 503 && r.headers.has("Retry-After"));

/** Stops the waiting while a speed test runs. Browsers open only six connections
 * to a site, and the test needs them all. */
export class Gate {
  private cut = new AbortController();
  private opened: Promise<void> | null = null;
  private open = () => {};
  set(shut: boolean): void {
    if (shut === (this.opened !== null)) return;
    if (shut) {
      this.opened = new Promise((r) => (this.open = r));
      this.cut.abort();
    } else {
      this.cut = new AbortController();
      this.opened = null;
      this.open();
    }
  }
  /** Until it is open; then a signal for when it no longer is. */
  async pass(signal: AbortSignal): Promise<AbortSignal> {
    while (this.opened) await Promise.race([this.opened, new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }))]);
    return this.cut.signal;
  }
}

/** Waits for the other device, then sends. `onway` is called in between. */
export async function send(code: string, text: string, signal: AbortSignal, onway: () => void, gate = new Gate()): Promise<void> {
  const until = Date.now() + LIFE;
  const { room, key } = await secrets(code);
  const data = await seal(text, key);
  for (;;) {
    signal.throwIfAborted();
    const shut = await gate.pass(signal);
    if (Date.now() >= until) throw new MoveError("expired");
    // Phones drop connections when their screen locks, so just try again.
    const r = await post(room, "wait", anySignal(signal, shut), 30_000).catch(() => null);
    signal.throwIfAborted();
    if (!r && shut.aborted) continue;
    if (r?.status === 200) break;
    if (r?.status === 410) throw new MoveError("expired");
    if (r && busy(r)) throw new MoveError("busy");
    if (r?.status === 403) throw new MoveError("blocked"); // asking for 10 minutes wouldn't change that
    if (r?.status !== 204) await new Promise((next) => setTimeout(next, 1500));
  }
  onway();
  const r = await post(room, "send", signal, 120_000, data).catch(() => null);
  signal.throwIfAborted();
  if (r?.status !== 204) throw new MoveError("lost");
}

/** Uses up the code. */
export async function receive(code: string, signal: AbortSignal): Promise<string> {
  const { room, key } = await secrets(code);
  let data: ArrayBuffer;
  try {
    const r = await post(room, "receive", signal, 150_000);
    if (r.status === 404) throw new MoveError("nothing");
    if (busy(r)) throw new MoveError("busy");
    if (r.status === 403) throw new MoveError("blocked");
    if (!r.ok) throw new MoveError("lost");
    data = await r.arrayBuffer();
  } catch (e) {
    signal.throwIfAborted();
    throw e instanceof MoveError ? e : new MoveError("lost");
  }
  const text = await unseal(new Uint8Array(data), key);
  signal.throwIfAborted();
  return text;
}
