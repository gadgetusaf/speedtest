import { report, sleep } from "./ping.ts";

// Behind an HTTP/2 proxy every request shares one connection, which understates
// fast links. A WebSocket normally still gets a connection of its own. Not if the proxy
// offers WebSockets over HTTP/2 (RFC 8441), as HAProxy does unless told not to: then they
// share one as well, which a page can't see. The README says how to turn that off.
// Uploads to a distant server use them too: see DISTANT_MS.

const CHUNK = 64 << 10;

/** Opens a socket and settles only when it fails or is stopped. */
function run(url: string, signal: AbortSignal, use: (ws: WebSocket, fail: (e: Error) => void) => void): Promise<void> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    const ws = new WebSocket(url.replace(/^http/, "ws"));
    ws.binaryType = "arraybuffer";
    signal.addEventListener("abort", () => { ws.close(); reject(signal.reason); }, { once: true });
    ws.onclose = () => reject(new Error("The connection closed early"));
    use(ws, reject);
  });
}

/** An open socket that brings nothing: something in between holds its data back. */
export class SilentError extends Error {}
const SILENT_MS = 3_000;

export const socketDownload = (test: string, signal: AbortSignal, received: (bytes: number) => void) =>
  run(`${test}/socket/download`, signal, (ws, fail) => {
    let late: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(late), { once: true });
    ws.onopen = () => {
      late = setTimeout(() => {
        fail(new SilentError("The connection brings no data"));
        ws.close();
      }, SILENT_MS);
    };
    ws.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
      clearTimeout(late);
      if (typeof data !== "string") received(data.byteLength); // text can only come from something in between
    };
  });

/** Holds back whoever comes until `count` have, or until `ms` have passed. */
export function gather(count: number, ms: number): { come: () => Promise<void>; end: () => void } {
  let end = () => {};
  const opened = new Promise<void>((r) => (end = r));
  const timer = setTimeout(end, ms);
  return {
    come: () => {
      if (--count <= 0) end();
      return opened;
    },
    end: () => { clearTimeout(timer); end(); },
  };
}

/** `ready` can hold back the data once the socket is open. One that hasn't opened
 * after `patience` ms fails; without it, the browser decides. */
export const socketUpload = (test: string, signal: AbortSignal, ready?: () => Promise<void>, patience?: number) =>
  run(`${test}/socket/upload`, signal, (ws) => {
    const late = patience === undefined ? undefined : setTimeout(() => ws.close(), patience);
    if (late !== undefined) signal.addEventListener("abort", () => clearTimeout(late), { once: true });
    const chunk = crypto.getRandomValues(new Uint8Array(CHUNK));
    ws.onopen = async () => {
      clearTimeout(late);
      if (ready) await ready();
      // How much to keep waiting to be sent: more if it ever runs dry.
      let ahead = 4 * CHUNK;
      while (!signal.aborted && ws.readyState === WebSocket.OPEN) {
        if (ws.bufferedAmount === 0) ahead = Math.min(ahead * 2, 128 * CHUNK);
        while (ws.bufferedAmount < ahead) ws.send(chunk);
        await sleep(5);
      }
    };
  });

/** HTTP/1.1 gives each transfer its own connection; newer versions share one. Null if the
 * browser doesn't say: some hide it, and a slow one may not have it ready in time. */
export const isShared = (protocol: string): boolean | null => (protocol === "" || protocol === "unknown" ? null : /^h[23]/.test(protocol));
export const sharesConnection = async (test: string) => isShared((await report(test)).protocol);

/** Opens a socket and closes it again. `goodbye` also waits for the server to answer that. */
function trial(test: string, goodbye: boolean): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`${test}/socket/upload`.replace(/^http/, "ws"));
    const timer = setTimeout(() => { resolve(false); ws.close(); }, 5_000);
    ws.onopen = () => { if (!goodbye) resolve(true); ws.close(); };
    ws.onclose = (e) => { clearTimeout(timer); resolve(goodbye && e.wasClean); };
  }).catch(() => false);
}

/** Whether WebSockets get through: some proxies and browsers block them. */
export const socketsWork = (test: string) => trial(test, false);

/** Whether messages get through as well, both ways. For when there is another way
 * to send, so that one that only seems to open isn't chosen over it. It sends no
 * data, which would count as the start of the upload. */
export const socketsAnswer = (test: string) => trial(test, true);
