import { probe, sleep } from "./ping.ts";

// Behind an HTTP/2 proxy every request shares one connection, which understates
// fast links. Each WebSocket still gets a connection of its own.

const CHUNK = 64 << 10;

/** Opens a socket and settles only when it fails or is stopped. */
function run(url: string, signal: AbortSignal, use: (ws: WebSocket) => void): Promise<void> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    const ws = new WebSocket(url.replace(/^http/, "ws"));
    ws.binaryType = "arraybuffer";
    signal.addEventListener("abort", () => { ws.close(); reject(signal.reason); }, { once: true });
    ws.onclose = () => reject(new Error("The connection closed early"));
    use(ws);
  });
}

export const socketDownload = (test: string, signal: AbortSignal, received: (bytes: number) => void) =>
  run(`${test}/socket/download`, signal, (ws) => {
    ws.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
      if (typeof data !== "string") received(data.byteLength); // text can only come from something in between
    };
  });

export const socketUpload = (test: string, signal: AbortSignal) =>
  run(`${test}/socket/upload`, signal, (ws) => {
    const chunk = crypto.getRandomValues(new Uint8Array(CHUNK));
    ws.onopen = async () => {
      // How much to keep waiting to be sent: more if it ever runs dry.
      let ahead = 4 * CHUNK;
      while (!signal.aborted && ws.readyState === WebSocket.OPEN) {
        if (ws.bufferedAmount === 0) ahead = Math.min(ahead * 2, 128 * CHUNK);
        while (ws.bufferedAmount < ahead) ws.send(chunk);
        await sleep(5);
      }
    };
  });

/** HTTP/1.1 gives each transfer its own connection; newer versions share one. */
export async function sharesConnection(test: string): Promise<boolean> {
  return /^h[23]/.test((await probe(test)).protocol);
}

/** Whether WebSockets get through: some proxies and browsers block them. */
export function socketsWork(test: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`${test}/socket/upload`.replace(/^http/, "ws"));
    const timer = setTimeout(() => ws.close(), 5_000);
    ws.onopen = () => { resolve(true); ws.close(); };
    ws.onclose = () => { clearTimeout(timer); resolve(false); };
  }).catch(() => false);
}
