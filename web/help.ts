import type { Phase } from "../engine/index.ts";
import { HELP, helpFrom as fromLink, readCode } from "./codes.ts";
import type { End } from "./helpline.ts";
import { NO_PLAN } from "./plan.ts";
import { blockedText } from "./blocked.ts";
import { decode, encode, type Entry } from "./record.ts";
import { ASK_PLAN, EACH, NEW_CHECK, type WifiVerdict, wifiVerdict } from "./wifi.ts";

/** Helping someone from afar: what the two pages can say to each other, and in which
 * words people read it. The other person may be hostile, so nothing here carries text. */

export type Role = "helper" | "helped";

export { fromLink };
/** The part after # is never sent to the server. */
export const toLink = (page: string, code: string) => page + HELP + code;
/** A code as people type it. They paste the whole link too. */
export function readTyped(typed: string): string | null {
  const from = typed.lastIndexOf(HELP);
  return readCode(from < 0 ? typed : typed.slice(from + HELP.length));
}

export interface Step {
  /** What the helper picks. */
  pick: string;
  /** What the person helped reads, and the button they press. */
  ask: string;
  button: string;
  /** Pressing it starts a test. */
  test?: true;
}
export const STEPS = {
  test: { pick: "Test now", ask: "Please run a test where you are now.", button: "Start the test", test: true },
  router: { pick: "Go beside the router and test there", ask: "Please go and stand right beside your router, the box that makes your Wi-Fi.", button: "I'm there, start the test", test: true },
  back: { pick: "Go back to the usual spot and test there", ask: "Please go back to where you usually use the internet.", button: "I'm there, start the test", test: true },
  cable: { pick: "Put a cable in", ask: "Please connect this device to your router with a network cable.", button: "The cable is in" },
  vpn: { pick: "Turn off the VPN", ask: "Please turn off your VPN, if you use one.", button: "It's off" },
  pause: { pick: "Pause other downloads", ask: "Please pause other downloads and videos at home.", button: "They're paused" },
  done: { pick: "All done, thank you", ask: "", button: "" },
} satisfies Record<string, Step>;
export type StepName = keyof typeof STEPS;
export const STEP_NAMES = Object.keys(STEPS) as StepName[];
export const stepOf = (s: StepName): Step => STEPS[s];

/** Where a test was taken. "here" is wherever they were at first, as nobody has said;
 * "own" are tests they started themselves. */
export const PLACES = { here: "Where they were at first", usual: "At the usual spot", router: "Beside the router", cable: "On a cable", own: "Started by themselves" };
export type Place = keyof typeof PLACES;
/** What the test is called in the list of the person helped. */
export const NAMES: Partial<Record<Place, string>> = { usual: "Usual spot", router: "By the router", cable: "On a cable" };
export const placeAfter = (s: StepName, before: Place): Place => (s === "router" ? "router" : s === "back" ? "usual" : s === "cable" ? "cable" : before);

/** A test, and what was changed before it. */
export interface Seen {
  entry: Entry;
  place: Place;
  vpnOff: boolean;
  paused: boolean;
  crowded: boolean;
  /** Why it may read low otherwise. */
  hidden?: boolean;
  shared?: boolean;
  /** On mobile data, so it says nothing about the Wi-Fi or the line. */
  mobile?: boolean;
}

export type Msg =
  /** While a test runs, at most twice a second. */
  | { t: "live"; phase: Phase; value: number }
  /** No test is running; `failed` if the last one didn't finish. */
  | { t: "still"; failed: boolean }
  | { t: "result"; entry: string; place: Place; vpnOff: boolean; paused: boolean; crowded: boolean; hidden?: true; shared?: true; mobile?: true }
  /** The button of step `n` was pressed, and its test is over if it has one. */
  | { t: "did"; n: number }
  | { t: "step"; n: number; step: StepName };

/** Tests of one hour, kept and sent again when the two meet anew. */
export const MOST = 40;
const FASTEST = 1_000_000;
const phases: readonly unknown[] = ["ping", "download", "upload"];
const flag = (v: unknown) => typeof v === "boolean";
const step = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10_000;
/** A packed test without a name, exactly as this page would write it. */
function packed(v: unknown): Entry | null {
  const e = typeof v === "string" && v.length <= 400 ? decode(v) : null;
  return e && encode(e) === v ? e : null;
}
const RULES: Record<Role, Record<string, Record<string, (v: unknown) => boolean>>> = {
  helped: {
    live: { phase: (v) => phases.includes(v), value: (v) => typeof v === "number" && v >= 0 && v <= FASTEST },
    still: { failed: flag },
    result: { entry: (v) => packed(v) !== null, place: (v) => typeof v === "string" && Object.hasOwn(PLACES, v), vpnOff: flag, paused: flag, crowded: flag },
    did: { n: step },
  },
  helper: { step: { n: step, step: (v) => typeof v === "string" && Object.hasOwn(STEPS, v) } },
};

/** What the other page said, or null if any of it isn't what that side can say. */
export function readMsgs(from: Role, text: string): Msg[] | null {
  let all: unknown;
  try {
    all = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(all) || all.length > MOST + 5) return null;
  const ok = all.every((m: unknown) => {
    if (typeof m !== "object" || m === null) return false;
    const { t, ...rest } = m as Record<string, unknown>;
    const rules = typeof t === "string" && Object.hasOwn(RULES[from], t) ? RULES[from][t]! : null;
    // Only sent if true, as older pages don't know them.
    if (t === "result") for (const k of ["hidden", "shared", "mobile"]) if (rest[k] === true) delete rest[k];
    return rules !== null && Object.keys(rules).length === Object.keys(rest).length && Object.entries(rules).every(([k, right]) => Object.hasOwn(rest, k) && right(rest[k]));
  });
  return ok ? (all as Msg[]) : null;
}

export const toMsg = (s: Seen): Msg => ({ t: "result", entry: encode(s.entry), place: s.place, vpnOff: s.vpnOff, paused: s.paused, crowded: s.crowded, ...(s.hidden && { hidden: true }), ...(s.shared && { shared: true }), ...(s.mobile && { mobile: true }) });
export function fromMsg(m: Msg & { t: "result" }): Seen {
  const { place, vpnOff, paused, crowded, hidden, shared, mobile } = m;
  return { entry: packed(m.entry)!, place, vpnOff, paused, crowded, ...(hidden && { hidden }), ...(shared && { shared }), ...(mobile && { mobile }) };
}
/** Adds one, or replaces the same one in its place: they come again when the two meet anew,
 * or when the person says later that one ran on mobile data. */
export const add = (seen: Seen[], s: Seen): Seen[] => {
  const i = seen.findIndex((x) => x.entry.at === s.entry.at);
  return i < 0 ? [...seen, s].slice(-MOST) : seen.with(i, s);
};

/** The tests that can be compared: at a known spot, and under the same conditions as the last one. */
function compared(seen: Seen[]) {
  const placed = seen.filter((s) => s.place !== "own" && s.place !== "here");
  const last = placed.at(-1);
  const alike = placed.filter((s) => s.vpnOff === last!.vpnOff && s.paused === last!.paused);
  const at = (p: Place) => alike.filter((s) => s.place === p).slice(-EACH);
  const [far, wired, beside] = [at("usual"), at("cable"), at("router")];
  const cable = wired.length >= EACH || (wired.length > 0 && beside.length === 0);
  return { last, far, cable, near: cable ? wired : beside, changed: alike.length < placed.length };
}

/** Wi-Fi or provider? `need` says what is still missing. */
export function helpVerdict(seen: Seen[]): { verdict: WifiVerdict | null; need: string } {
  const { far, near, cable, changed } = compared(seen);
  const verdict = wifiVerdict(near.map((s) => s.entry.result), far.map((s) => s.entry.result), { ...NEW_CHECK, cable, room: "The usual spot" }, NO_PLAN, [...near, ...far].some((s) => s.crowded), { hidden: [...near, ...far].some((s) => s.hidden), shared: [...near, ...far].some((s) => s.shared), mobile: [...near, ...far].some((s) => s.mobile) });
  if (verdict) return { verdict: { ...verdict, notes: verdict.notes.filter((n) => n !== ASK_PLAN) }, need: "" };
  const have = `${Math.min(near.length, EACH)} of ${EACH} ${cable ? "on a cable" : "beside the router"}, ${far.length} of ${EACH} at the usual spot`;
  const old = changed ? " Tests from before the last change at their home don't count." : "";
  return { verdict: null, need: `To tell Wi-Fi from provider, it takes ${EACH} tests at each spot. So far: ${have}.${old}` };
}

/** What brings the answer nearest with the least walking, after `done`, the last step they did.
 * Null once there is an answer. */
export function nextStep(seen: Seen[], done: StepName | null): StepName | null {
  if (done === "cable" || done === "vpn" || done === "pause") return "test"; // what did it change?
  const { last, far, near } = compared(seen);
  if (far.length >= EACH && near.length >= EACH) return null;
  if (last && (last.place === "usual" ? far : near).length < EACH) return "test"; // they are there already
  return near.length < EACH ? "router" : "back";
}

/** Why it ended, for each side. */
export const ENDED: Record<Role, Record<End, string>> = (() => {
  const both = {
    replaced: "This went on in another tab or window.",
    refused: "This site couldn't be reached, or it doesn't allow this from your network. Try again in a few minutes.",
    blocked: blockedText,
    unreadable: "Something arrived damaged or wasn't allowed, so this stopped.",
    nothing: "Nothing is waiting under this code. Check it, or ask for a new one.",
  };
  return {
    helper: {
      ...both,
      stopped: "Stopped. You don't see their tests any more.",
      left: "The other person stopped or finished. You don't see their tests any more.",
      expired: "The hour is over, so this stopped. Make a new code to go on.",
      used: "This code was already used by someone else. Make a new one.",
      busy: "Too many people are being helped right now, or you made many codes. Try again in a few minutes.",
    },
    helped: {
      ...both,
      stopped: "Stopped. They can't see your tests any more.",
      left: "The other person stopped. They can't see your tests any more.",
      expired: "The hour is over, so this stopped. They can't see your tests any more.",
      used: "This code was already used. It works for one pair only, so ask for a new one.",
      busy: "Too many people are being helped right now. Try again in a few minutes.",
    },
  };
})();

/** What a page keeps until its tab closes, as phones drop pages while people walk. */
export interface Kept {
  code: string;
  secret: string;
  id: string;
  peer: string | null;
  until: number;
  /** The last step: the one asked, by its number. */
  n: number;
  step: StepName | null;
  /** The last one done. */
  did: number;
  place: Place;
  vpnOff: boolean;
  paused: boolean;
  /** The person helped: tests they shared, by Entry.at. */
  tests: { at: number; place: Place; vpnOff: boolean; paused: boolean }[];
}
const KEY = "speedtest.help.";
const place = (v: unknown): v is Place => typeof v === "string" && Object.hasOwn(PLACES, v);

export function loadKept(role: Role, now: number, life: number): Kept | null {
  try {
    const k = JSON.parse(sessionStorage.getItem(KEY + role) ?? "null") as Kept | null;
    const digits = (v: unknown, n: number) => typeof v === "string" && v.length === n && /^[0-9a-f]+$/.test(v);
    const count = (v: unknown) => v === 0 || step(v);
    if (!k || typeof k.code !== "string" || readCode(k.code) !== k.code || !digits(k.secret, 64) || !digits(k.id, 32) || !(k.peer === null || digits(k.peer, 32))) return null;
    if (!(k.until > now && k.until <= now + life) || !count(k.n) || !count(k.did) || !(k.step === null || Object.hasOwn(STEPS, k.step)) || !place(k.place) || !Array.isArray(k.tests)) return null;
    if (!flag(k.vpnOff) || !flag(k.paused) || !k.tests.every((t) => typeof t?.at === "number" && place(t.place) && flag(t.vpnOff) && flag(t.paused))) return null;
    return k;
  } catch {
    return null;
  }
}
/** Null forgets it. If it can't be kept, it still works until a reload. */
export function saveKept(role: Role, k: Kept | null): void {
  try {
    if (k) sessionStorage.setItem(KEY + role, JSON.stringify(k));
    else sessionStorage.removeItem(KEY + role);
  } catch {
    // As above.
  }
}
