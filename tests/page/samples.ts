// Saved data for the tests in this folder, made by the page's own code.
import type { Result } from "../../engine/types.ts";
import type { Watch } from "../../web/drops.ts";
import { saveWatches } from "../../web/drops.ts";
import { type Found, saveFound } from "../../web/finder.ts";
import { type Entry, save } from "../../web/record.ts";

export const HOUR = 3_600_000;
const pinged = (median: number) => ({ median, min: median - 1, max: median + 5, jitter: 1, spikes: 0, count: 20 });
export const result = (more: Partial<Result> = {}): Result =>
  ({ ping: pinged(12), download: 480, upload: 41, downloadPing: pinged(20), uploadPing: pinged(25), ...more });
export const entry = (at: number, more: Partial<Result> = {}, name?: string): Entry => ({ at, result: result(more), ...(name && { name }) });

function packed(use: (store: { getItem(k: string): null; setItem(k: string, v: string): void; removeItem(k: string): void }) => void): string {
  let kept = "";
  use({ getItem: () => null, setItem: (_, v) => void (kept ||= v), removeItem() {} });
  return kept;
}
/** For `storage`: { "speedtest.history": history(...), "speedtest.watches": …, "speedtest.finder": … } */
export const history = (entries: Entry[]) => packed((s) => save(s, entries));
export const watches = (ws: Watch[]) => packed((s) => saveWatches(s, ws));
export const found = (f: Found) => packed((s) => saveFound(s, f));
