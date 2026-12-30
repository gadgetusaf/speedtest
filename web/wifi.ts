import type { Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import { speed } from "./format.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, type Plan } from "./plan.ts";
import { tidyName } from "./record.ts";

/** Tests at each spot: one alone could be a fluke. */
export const EACH = 2;
/** Our own judgment: smaller differences are normal between two tests. */
const LOSS = 0.2;

/** A check in progress. Tests are kept by when they finished; see Entry.at. */
export interface Check {
  cable: boolean;
  room: string;
  near: number[];
  far: number[];
}
export const NEW_CHECK: Check = { cable: false, room: "", near: [], far: [] };
export const nearName = (c: Check) => (c.cable ? "On a cable" : "By the router");
export const roomName = (c: Check) => c.room || "Other room";

const KEY = "speedtest.wifi-check";

/** Phones drop pages from memory, which would lose the first spot while walking. */
export function loadCheck(store: Pick<Storage, "getItem">): Check {
  try {
    const c = JSON.parse(store.getItem(KEY) ?? "null") as Partial<Check> | null;
    const times = (v: unknown) => (Array.isArray(v) ? v.filter((t) => typeof t === "number").slice(0, EACH) : []);
    return { cable: c?.cable === true, room: typeof c?.room === "string" ? tidyName(c.room) : "", near: times(c?.near), far: times(c?.far) };
  } catch {
    return NEW_CHECK;
  }
}
export const saveCheck = (store: Pick<Storage, "setItem">, c: Check) => store.setItem(KEY, JSON.stringify(c));

export interface WifiVerdict {
  headline: string;
  notes: string[];
}

/** Null until both spots have enough tests. */
export function wifiVerdict(near: Result[], far: Result[], check: Check, plan: Plan, crowded = false): WifiVerdict | null {
  if (near.length < EACH || far.length < EACH) return null;
  if (crowded) return { headline: "This site's server was busy, so there's no clear answer yet.", notes: ["Other people's tests ran during some of yours, which can slow them. Test both spots again in a few minutes."] };
  const room = roomName(check);
  const first = check.cable ? "on the cable" : "by the router";
  const usual = (rs: Result[], key: "download" | "upload") => median(rs.map((r) => r[key]));
  const compared = DIRECTIONS.map((key) => {
    const [a, b] = [usual(near, key), usual(far, key)];
    // Rounded, as 1 - 80 / 100 is a hair under 0.2.
    const loss = a > 0 ? +(1 - b / a).toFixed(6) : 0;
    // Clear only if every test in the room was slower than every one before it.
    const clear = Math.max(...far.map((r) => r[key])) < Math.min(...near.map((r) => r[key]));
    return { key, a, b, loss, clear };
  });
  const lost = compared.filter((c) => c.loss >= LOSS && c.clear).sort((a, b) => b.loss - a.loss);
  const unclear = compared.some((c) => c.loss >= LOSS && !c.clear);
  const notes: string[] = [];
  let headline: string;
  if (lost.length) {
    headline = `Your Wi-Fi loses speed on the way to “${room}”.`;
    for (const c of lost) notes.push(`${c.key === "download" ? "Download" : "Upload"} is ${Math.round(c.loss * 100)}% lower there: ${speed(c.b)} Mbps, against ${speed(c.a)} ${first}.`);
    notes.push("Try moving the router closer or into the open, or add a mesh unit or access point near that room.");
  } else if (unclear) {
    headline = "The tests varied too much to tell.";
    notes.push("Pause other downloads and streams, then test both spots again.");
  } else {
    headline = `“${room}” is about as fast as ${check.cable ? "the cable" : "beside the router"}.`;
    notes.push(check.cable ? "Wi-Fi isn't what's slowing you down there." : "Distance from the router isn't what's slowing you down there.");
  }
  const under = (share: number) => DIRECTIONS.filter((key) => plan[key] > 0 && usual(near, key) / plan[key] < share);
  const parts = (keys: readonly ("download" | "upload")[]) => keys.map((key) => `${Math.round((usual(near, key) / plan[key]) * 100)}% of your plan's ${key} speed`).join(" and ");
  const low = under(LOW_SHARE);
  const short = under(CLOSE_SHARE);
  if (low.length) {
    const got = parts(low);
    notes.push(`Even ${first} you got ${got}. ${check.cable ? "That points to your provider or the router itself, though this site's server can also be the limit." : "To see whether that's your provider, repeat the first step on a cable."}`);
  } else if (short.length) {
    notes.push(`You got ${parts(short)} ${first}. ${check.cable ? "That's a little under what you pay for, which is common." : "Wi-Fi often takes that much; a test on a cable would show what your provider delivers."}`);
  } else if (DIRECTIONS.some((key) => plan[key] > 0)) notes.push(`You got close to your plan's speed ${first}, so your provider looks fine.`);
  else notes.push("Enter your plan's speeds under Results to see whether your provider delivers them.");
  return { headline, notes };
}
