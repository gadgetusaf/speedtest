import { measurePing } from "./ping.ts";
import { measureDownload, measureUpload } from "./transfer.ts";
import { closeTest, openTest, RefusedError } from "./session.ts";
import type { Options, Phase, WorkerMessage } from "./types.ts";

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);
const report = (phase: Phase) => (value: number, t = 0) => post({ type: "progress", progress: { phase, value, t } });
/** Lets queued data from the previous phase drain. */
const settle = () => new Promise((r) => setTimeout(r, 500));

self.onmessage = async ({ data }: MessageEvent<Options>) => {
  try {
    const session = { ...data, test: await openTest(data.server) };
    const ping = await measurePing(session, report("ping"));
    const download = await measureDownload(session, report("download"));
    await settle();
    const upload = await measureUpload(session, report("upload"));
    await closeTest(session.test);
    post({
      type: "done",
      result: {
        ping,
        download: download.mbps,
        upload: upload.mbps,
        downloadPing: download.ping,
        uploadPing: upload.ping,
      },
    });
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e), refusal: e instanceof RefusedError ? e.refusal : undefined });
  }
};
