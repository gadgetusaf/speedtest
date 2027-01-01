import type { Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import type { Crowded, Unsure } from "./crowded.ts";
import { speed } from "./format.ts";
import { atLimit, least } from "./limit.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, type Plan } from "./plan.ts";
import { tidyName } from "./record.ts";

/** Tests at each spot: one alone could be a fluke. */
export const EACH = 2;
/** The network changes during the day, so both spots must be tested close together. */
const FRESH = 3_600_000;
/** A spot's tests are from too long ago to compare with new ones. */
export const isOld = (ats: number[], now: number) => ats.length > 0 && Math.abs(now - Math.max(...ats)) > FRESH;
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
const ON_CABLE = "On a cable";
const BY_ROUTER = "By the router";
export const nearName = (c: Check) => (c.cable ? ON_CABLE : BY_ROUTER);
/** A test with the check's own name for its first spot. No room's Wi-Fi explains that one. */
export const onCable = (name?: string) => name === ON_CABLE;
export const atRouter = (name?: string) => name === ON_CABLE || name === BY_ROUTER;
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
/** The room lost speed, or didn't, or there is no clear answer. */
type Kind = "lost" | "same" | "unclear";
const LOSES = "Your Wi-Fi loses speed";
const SAME = "is about as fast as";
export const kindOf = (v: WifiVerdict): Kind => (v.headline.startsWith(LOSES) ? "lost" : v.headline.includes(SAME) ? "same" : "unclear");

export const ASK_PLAN = "Enter your plan's speeds under “All the numbers” to see whether your provider delivers them.";

/** The Wi-Fi walk hands over its worst room here. The check on this page says how to take it. */
export const handover: { take: (room: string) => void } = { take: () => {} };

/** The last answer, kept for the guide after the check itself is gone. */
export interface KeptCheck {
  at: number;
  cable: boolean;
  kind: Kind;
  headline: string;
  /** What the first spot got, in Mbps. Missing in older ones, and if it can't be trusted. */
  near?: Record<(typeof DIRECTIONS)[number], number>;
  /** Its tests, by Entry.at. Missing in older ones. */
  tests?: number[];
}
/** What a check says counts no more once one of its tests turns out to have run on mobile data. */
export const stillCounts = (k: KeptCheck | null, mobile: Crowded): KeptCheck | null => (k?.tests?.some((at) => mobile.has(at)) ? null : k);
const KEPT = "speedtest.wifi-result";
export function loadKept(store: Pick<Storage, "getItem">): KeptCheck | null {
  try {
    const k = JSON.parse(store.getItem(KEPT) ?? "null") as Partial<KeptCheck> | null;
    if (typeof k?.at !== "number" || !["lost", "same", "unclear"].includes(k.kind!) || typeof k.headline !== "string") return null;
    const near = k.near;
    const tests = Array.isArray(k.tests) ? k.tests.filter((t) => typeof t === "number").slice(0, 2 * EACH) : [];
    const good = near && DIRECTIONS.every((key) => Number.isFinite(near[key]) && near[key] > 0);
    return { at: k.at, cable: k.cable === true, kind: k.kind!, headline: k.headline.slice(0, 200), ...(good && { near: { download: near.download, upload: near.upload } }), ...(tests.length && { tests }) };
  } catch {
    return null;
  }
}
/** If even the first spot got far less than the plan, so that Wi-Fi isn't all that is wrong. */
export function shortAtRouter(k: KeptCheck, key: (typeof DIRECTIONS)[number], plan: Plan): string | null {
  const got = k.near?.[key];
  if (!got || !plan[key] || got / plan[key] >= LOW_SHARE || atLimit(got, key)) return null;
  return `Even ${k.cable ? "on the cable" : "by the router"}, that check got only ${Math.round((got / plan[key]) * 100)}% of the ${key} you pay for.`;
}
/** What to do then, if no cable was used. */
export const TRY_CABLE = { text: "Repeat the check with a cable at the router. That tells the router's Wi-Fi from your provider.", button: "Open the Wi-Fi check", go: "wifi" } as const;
export const saveKept = (store: Pick<Storage, "setItem">, k: KeptCheck) => store.setItem(KEPT, JSON.stringify(k));

/** What else may have slowed the tests of a check. */
export interface Doubt { hidden?: boolean; shared?: boolean; mobile?: boolean }
export const doubtOf = (ats: number[], u: Unsure, mobile?: Crowded): Doubt => ({ hidden: ats.some((at) => u.hidden.has(at)), shared: ats.some((at) => u.shared.has(at)), ...(mobile && { mobile: ats.some((at) => mobile.has(at)) }) });
export const HIDDEN = "This page was in the background for some of the tests, so there's no clear answer yet.";
export const ONE = "Each test ran over a single connection, so there's no clear answer.";
/** Mobile data is neither the Wi-Fi nor the line. */
export const MOBILE = "Some of these tests ran on mobile data, so there's no clear answer yet.";

/** Null until both spots have enough tests. */
export function wifiVerdict(near: Result[], far: Result[], check: Check, plan: Plan, crowded = false, { hidden, shared, mobile }: Doubt = {}): WifiVerdict | null {
  if (near.length < EACH || far.length < EACH) return null;
  if (mobile) return { headline: MOBILE, notes: ["Connect to the Wi-Fi and turn mobile data off, then test both spots again."] };
  if (crowded) return { headline: "This site's server was busy, so there's no clear answer yet.", notes: ["Other people's tests ran during some of yours, which can slow them. Test both spots again in a few minutes."] };
  if (hidden) return { headline: HIDDEN, notes: ["Browsers slow down pages that aren't in front. Test both spots again, and keep this page open until it's done."] };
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
  // Then the cable itself is in the way, and what came through it says nothing about the provider.
  const beaten = !check.cable ? [] : compared.filter(({ key, a, b }) =>
    b > 0 && +(1 - a / b).toFixed(6) >= LOSS && Math.min(...far.map((r) => r[key])) > Math.max(...near.map((r) => r[key])));
  const lost = compared.filter((c) => c.loss >= LOSS && c.clear).sort((a, b) => b.loss - a.loss);
  const unclear = compared.some((c) => c.loss >= LOSS && !c.clear);
  // One connection can hold a fast line back in both spots, which hides a difference.
  if (shared && !lost.length) return { headline: ONE, notes: ["That comes from how this site is set up. It can hide a difference between the spots."] };
  const notes: string[] = [];
  let headline: string;
  if (lost.length) {
    headline = `${LOSES} on the way to “${room}”.`;
    for (const c of lost) notes.push(`${c.key === "download" ? "Download" : "Upload"} is ${Math.round(c.loss * 100)}% lower there: ${speed(c.b)} Mbps, against ${least(c.a, c.key)} ${first}.`);
    notes.push("Try moving the router closer or into the open, or add a mesh unit or access point near that room.");
  } else if (beaten.length) {
    headline = `“${room}” was faster than the cable.`;
  } else if (unclear) {
    headline = "The tests varied too much to tell.";
    notes.push("Pause other downloads and streams, then test both spots again.");
  } else {
    headline = `“${room}” ${SAME} ${check.cable ? "the cable" : "beside the router"}.`;
    if (compared.some((c) => atLimit(c.a, c.key) && atLimit(c.b, c.key))) notes.push("Both spots reached about all this site's server can deliver, so a difference above that wouldn't show.");
    notes.push(check.cable ? "Wi-Fi isn't what's slowing you down there." : "Distance from the router isn't what's slowing you down there.");
  }
  if (beaten.length) {
    for (const c of beaten) notes.push(`${c.key === "download" ? "Download" : "Upload"} reached ${least(c.b, c.key)} Mbps on Wi-Fi there, against ${least(c.a, c.key)} on the cable.`);
    notes.push("Suspect the cable, its adapter or the port, as some stop at about 100 Mbps. Try another cable or port before you judge your provider.");
    return { headline, notes };
  }
  if (shared) return { headline, notes }; // nor does it say what the plan gives
  const under = (share: number) => DIRECTIONS.filter((key) => plan[key] > 0 && usual(near, key) / plan[key] < share && !atLimit(usual(near, key), key));
  const parts = (keys: readonly ("download" | "upload")[]) => keys.map((key) => `${Math.round((usual(near, key) / plan[key]) * 100)}% of your plan's ${key} speed`).join(" and ");
  const low = under(LOW_SHARE);
  const short = under(CLOSE_SHARE);
  if (low.length) {
    const got = parts(low);
    notes.push(`Even ${first} you got ${got}. ${check.cable ? "That points to your provider or the router itself, though this site's server can also be the limit." : "To see whether that's your provider, repeat the first step on a cable."}`);
  } else if (short.length) {
    notes.push(`You got ${parts(short)} ${first}. ${check.cable ? "That's a little under what you pay for, which is common." : "Wi-Fi often takes that much; a test on a cable would show what your provider delivers."}`);
  } else if (DIRECTIONS.some((key) => plan[key] > 0 && usual(near, key) / plan[key] < CLOSE_SHARE)) notes.push(`You got about all this site's server can deliver, so this can't show whether your provider gives you all of your plan.`);
  else if (DIRECTIONS.some((key) => plan[key] > 0)) notes.push(`You got close to your plan's speed ${first}, so your provider looks fine.`);
  else notes.push(ASK_PLAN);
  return { headline, notes };
}
