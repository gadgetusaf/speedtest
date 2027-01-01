import type { Line } from "./finder.ts";
import type { Speeds } from "./verdict.ts";

// The places tested in this visit. Phones drop pages from memory while people walk
// around, so the tab keeps them; closing it forgets them.

export interface Room {
  at: number;
  name: string;
  phone: Speeds;
  slow: boolean;
}
export interface Visit {
  rooms: Room[];
  line: (Line & { at: number }) | null;
}
const KEY = "speedtest.home";
const MOST = 20;
/** The line is tested again only after this long, as each test uses data. */
const FRESH = 30 * 60_000;

const good = (v: unknown): v is number => typeof v === "number" && v > 0 && v <= 1_000_000;
export const tidyRoom = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 30);

export function loadVisit(store: Pick<Storage, "getItem">): Visit {
  try {
    const v = JSON.parse(store.getItem(KEY) ?? "null") as Partial<Visit> | null;
    const speeds = (s: Partial<Speeds> | null | undefined) => good(s?.download) && good(s?.upload);
    return {
      rooms: (Array.isArray(v?.rooms) ? v.rooms : []).filter((r) => r && Number.isFinite(r.at) && typeof r.name === "string" && speeds(r.phone))
        .map((r) => ({ at: r.at, name: tidyRoom(r.name), phone: { download: r.phone.download, upload: r.phone.upload }, slow: r.slow === true })).slice(-MOST),
      line: v?.line && speeds(v.line) && Number.isFinite(v.line.at) ? { at: v.line.at, download: v.line.download, upload: v.line.upload, crowded: v.line.crowded === true, busy: v.line.busy === true } : null,
    };
  } catch {
    return { rooms: [], line: null };
  }
}
export const saveVisit = (store: Pick<Storage, "setItem">, v: Visit) => store.setItem(KEY, JSON.stringify(v));

export const addRoom = (v: Visit, r: Room): Visit => ({ ...v, rooms: [...v.rooms, { ...r, name: tidyRoom(r.name) || `Place ${v.rooms.length + 1}` }].slice(-MOST) });
/** Too old to compare with. */
export const oldLine = (v: Visit, now: number) => v.line !== null && Math.abs(now - v.line.at) >= FRESH;
/** A line's test that can be used once more. One that others may have slowed isn't. */
export const freshLine = (v: Visit, now: number) => (v.line && !v.line.crowded && !v.line.busy && !oldLine(v, now) ? v.line : null);
