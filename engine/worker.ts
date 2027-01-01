import { measurePing } from "./ping.ts";
import { measureSingle } from "./single.ts";
import { DISTANT_MS, measureDownload, measureUpload } from "./transfer.ts";
import { sharesConnection, socketsAnswer, socketsWork } from "./sockets.ts";
import { closeTest, Curve, logTest, openTest, RefusedError } from "./session.ts";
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
    if (data.log || data.single) post({ type: "opened", test });
    const shared = await sharesConnection(test);
    const sockets = shared && (await socketsWork(test));
    const session = { ...data, test, sockets };
    if (data.single) {
      const found = shared && !sockets ? null : await measureSingle(session, (step) => post({ type: "step", step }));
      await closeTest(`${test}?compared`); // or the site's log would call it stopped
      return post({ type: "compared", found });
    }
    const ping = await measurePing(session, report("ping"));
    const [down, up] = [new Curve(), new Curve()];
    // For the upload, but asked during the download's warm-up, so it takes no extra time.
    const distant = !shared && ping.median >= DISTANT_MS;
    const answers = distant ? socketsAnswer(test) : null;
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
    await (data.log ? logTest(test, result, down, up) : closeTest(test));
    post({ type: "done", result });
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e), refusal: e instanceof RefusedError ? e.refusal : undefined, ...(partial && { partial }) });
  }
};
