import { measurePing, report as ask } from "./ping.ts";
import { measureSingle } from "./single.ts";
import { DISTANT_MS, measureDownload, measureUpload, REPORT_MS } from "./transfer.ts";
import { isShared, sharesConnection, socketsAnswer, socketsWork } from "./sockets.ts";
import { closeTest, Curve, failureOf, openTest, RefusedError } from "./session.ts";
import type { Half, Options, Phase, Result, WorkerMessage } from "./types.ts";

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);
const report = (phase: Phase, curve?: Curve) => (value: number, t = 0) => {
  curve?.add(t, value);
  post({ type: "progress", progress: { phase, value, t } });
};
/** Lets queued data from the previous phase drain. */
const settle = () => new Promise((r) => setTimeout(r, 500));

self.onmessage = async ({ data }: MessageEvent<Options>) => {
  let partial: Half | undefined;
  try {
    const test = await openTest(data.server);
    if (data.log || data.leave || data.single || data.long) post({ type: "opened", test });
    let told = await sharesConnection(test);
    // Each socket has its own connection either way, so they're the safe choice if nobody
    // knows. Over plain HTTP no browser shares one.
    const trySockets = async () => (told ?? test.startsWith("https:")) && (await socketsWork(test));
    const later = told === null && !data.single; // the pings may still tell
    const session = { ...data, test, sockets: !later && (await trySockets()) };
    if (data.single) {
      const { sockets } = session;
      const found = told && !sockets ? null : await measureSingle(session, (step) => post({ type: "step", step }));
      await closeTest(`${test}?compared`); // or the site's log would call it stopped
      return post({ type: "compared", found });
    }
    const ping = await measurePing(session, report("ping"), (protocol) => (told ??= isShared(protocol)));
    if (later) session.sockets = await trySockets();
    const { sockets } = session;
    const shared = told === true;
    const [down, up] = [new Curve(), new Curve()];
    // For the upload, but asked during the download's warm-up, so it takes no extra time.
    const distant = !shared && ping.median >= DISTANT_MS;
    const answers = distant ? socketsAnswer(test) : null;
    if (data.long) {
      const one = data.long === "download" ? await measureDownload(session, report("download"))
        : await measureUpload({ ...session, distant, sockets: sockets || (await answers) === true }, report("upload"));
      // Only the server knows whether others were testing. `others` is about any part of it.
      const said = JSON.parse((await ask(test, undefined, REPORT_MS)).body) as { crowded?: unknown; others?: unknown };
      await closeTest(`${test}?long`); // or the site's log would call it stopped
      return post({ type: "lasted", found: { crowded: said.crowded === true || said.others === true, shared: shared && (!sockets || one.fell) } });
    }
    const download = await measureDownload(session, report("download", down));
    partial = { ping, download: download.mbps, downloadPing: download.ping, shared: shared && (!sockets || download.fell) };
    await settle();
    const upload = await measureUpload({ ...session, distant, sockets: (sockets && !download.fell) || (await answers) === true }, report("upload", up));
    const result: Result = {
      ...partial,
      upload: upload.mbps,
      uploadPing: upload.ping,
      shared: shared && (!sockets || download.fell || upload.fell),
      crowded: upload.crowded,
    };
    // The page tells the log, as this worker ends with its answer.
    if (!data.log) await closeTest(test);
    post({ type: "done", result, ...(data.log && { curves: { down, up } }) });
  } catch (e) {
    const failure = failureOf(e);
    post({ type: "error", message: e instanceof Error ? e.message : String(e), refusal: e instanceof RefusedError ? e.refusal : undefined, ...(failure && { failure }), ...(partial && { partial }) });
  }
};
