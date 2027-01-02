import { FailedError, type Half, LoadError, RefusedError, type Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import { alone, atHome, surest } from "./crowded.ts";
import { diagnose, distant, fair, heldUp, suffers, unsteady } from "./diagnose.ts";
import { type Go, guide, type Known } from "./guide.ts";
import { type FromHome, fromHash } from "./home/back.ts";
import { AT_PORT, judge as compare, numbers, verdict } from "./home/verdict.ts";
import { ms, refusalText, speed } from "./format.ts";
import { atLimit, least } from "./limit.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, NO_PLAN, type Plan, share } from "./plan.ts";
import type { Entry } from "./record.ts";
import { within } from "./report.ts";
import { atRouter, type KeptCheck, onCable, shortAtRouter, TRY_CABLE } from "./wifi.ts";

// One clear answer after a test: what is wrong, why we think so, and one next step.
// All its wording is here. A culprit is only named with evidence, the best first: a
// test inside the home, the Wi-Fi check, the problem finder, then several tests. One
// test alone can say what is wrong, but hardly ever whose fault it is.

export interface OneAnswer {
  says: string;
  reasons: string[];
  /** Null if there is nothing to do, or nothing this person can do. */
  next: { text: string; button: string; go: Go } | null;
  kind: "fine" | "problem" | "unclear";
  /** What is saved here points away from Wi-Fi, so no other advice may blame it. */
  notWifi?: true;
}
export interface Evidence extends Omit<Known, "now"> {
  /** The last test inside the home. */
  home: FromHome | null;
  /** The page was in the background for part of this test, where browsers slow it down. */
  hidden?: boolean;
  /** All of this test had to share one connection. */
  shared?: boolean;
  /** How this device was connected, if that is known. */
  link?: Link | null;
}
export type Link = "mobile" | "cable" | "wifi";
/** Few browsers tell: Chrome on Android does, others don't. */
export function linkOf(connection: unknown): Link | null {
  const type = (connection as { type?: unknown } | undefined)?.type;
  return type === "cellular" ? "mobile" : type === "ethernet" ? "cable" : type === "wifi" ? "wifi" : null;
}

const DAYS = 30;
const DAY = 86_400_000;
/** Mbps under which speed itself is the trouble: HD video, and a video call. */
const NEEDS = { download: 5, upload: 1.5 };
/** Under these it works, but isn't fast. As in diagnose.ts. */
const COMFORT = { download: 15, upload: 4 };
/** This many other tests tell what is usual, and this much less is unusual. */
const OTHERS = 3;
const UNUSUAL = 0.7;

/** From this share of the line on, a result is about what the line gives. As in home/verdict.ts. */
const FITS = 0.8;

const KEY = "speedtest.home-result";
/** Kept as the link it came in, so that reading it is as strict. */
export function loadHome(store: Pick<Storage, "getItem">): FromHome | null {
  return fromHash(store.getItem(KEY) ?? "") ?? null;
}
export const saveHome = (store: Pick<Storage, "setItem">, hash: string) => store.setItem(KEY, hash);
/** The later test counts, whichever link was opened last. */
export const newer = (a: FromHome | null | undefined, b: FromHome | null): FromHome | null => (a && a.at >= (b?.at ?? 0) ? a : b);

const date = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
type Key = (typeof DIRECTIONS)[number];
const both = (keys: Key[]) => keys.join(" and ");
const are = (keys: Key[]) => (keys.length > 1 ? "are" : "is");

const AGAIN = { button: "Run again", go: "run" } as const;
const REPORT = { text: "Make a report and send it to your provider.", button: "Make a report", go: "times" } as const;
const PLAN = { text: "Enter your plan's speeds to compare.", button: "Enter my plan", go: "plan" } as const;
const WIFI = { text: "Test beside the router and then here. That tells Wi-Fi from provider.", button: "Open the Wi-Fi check", go: "wifi" } as const;
const WALK = { text: "Walk around to find where the Wi-Fi gets better, before you move the router or buy anything.", button: "Open the Wi-Fi walk", go: "walk" } as const;
const QUEUE = { text: "Look for “Smart Queue” or “QoS” in your router's settings, turn it on, then test again.", ...AGAIN } as const;
const FINDER = { text: "The problem finder, a free program for a computer at home, can tell which part it is.", button: "Open the problem finder", go: "finder" } as const;

const VPN = { text: "If you use a VPN, turn it off and test again.", ...AGAIN } as const;
const SPOT = { text: "Try another spot, such as near a window, or test again on Wi-Fi to compare.", ...AGAIN } as const;
const ON_CABLE = "You're on a cable, so it isn't this device's Wi-Fi.";

interface Culprit {
  /** "both": too little comes in, and the Wi-Fi loses more. "router": it's slow beside the router too, but nobody tried a cable. */
  who: "wifi" | "line" | "provider or router" | "both" | "router";
  why: string;
}
/** What reached the home itself in that test, if it was far less than the plan and nothing else explains it. */
function shortAtHome(h: FromHome, key: Key, plan: Plan): string | null {
  const got = h.line[key];
  if (h.how !== "cable" || h.crowded || h.busy || h.vpn || (h.port > 0 && got >= AT_PORT * h.port)) return null;
  return !plan[key] || got / plan[key] >= LOW_SHARE || atLimit(got, key) ? null : `Only ${Math.round((got / plan[key]) * 100)}% of the ${key} you pay for reached your home then.`;
}
/** Whether a check with a cable clears the Wi-Fi of this speed too. Not if it's much less than the cable
 * got then: that may be another room. Unless the cable itself got far too little. */
export const cleared = (wifi: KeptCheck | null, mbps: number, key: Key, plan: Plan): boolean =>
  wifi?.kind === "same" && wifi.cable && (!wifi.near || mbps >= FITS * wifi.near[key] || shortAtRouter(wifi, key, plan) !== null);

/** Whether Wi-Fi or the line holds this back, if anything saved here shows it. A test
 * inside the home only counts if this result fits it: a line that was fine then isn't to
 * blame now, and one that is as slow as this result leaves nothing for Wi-Fi to take. */
export function culprit(e: Entry, k: Pick<Evidence, "plan" | "link">, home: FromHome | null, wifi: KeptCheck | null, key: Key): Culprit | null {
  const r = e.result;
  const h = home && verdict(home);
  const atLine = home?.line && r[key] >= FITS * home.line[key];
  const why = home ? `Test inside your home on ${date(home.at)}: ${numbers(home).join(" ")}` : "";
  if (h?.[key] === "wifi" && !atLine) {
    if (k.link === "cable") return null;
    const short = shortAtHome(home!, key, k.plan);
    return short ? { who: "both", why: `${why} ${short}` } : { who: "wifi", why };
  }
  // About the same speed on both, with a cable: then better Wi-Fi wouldn't help either. Nor
  // if the finder's computer was slow, as the Wi-Fi is then at least that fast.
  if (atLine && (h?.[key] === "line" || (home!.how === "cable" && compare({ ...home!, slow: false }, key) === "same"))) return home!.how === "cable" && !home!.vpn ? { who: "line", why } : null;
  const check = wifi ? `Wi-Fi check on ${date(wifi.at)}: ${wifi.headline}` : "";
  if (wifi?.kind === "lost") {
    if (k.link === "cable" || atRouter(e.name)) return null; // what a room loses says nothing about this one
    const got = wifi.near?.[key];
    const fits = got !== undefined && r[key] >= FITS * got; // no slower than beside the router
    const short = shortAtRouter(wifi, key, k.plan);
    if (short) return { who: !wifi.cable ? "router" : fits ? "provider or router" : "both", why: `${check} ${short}` };
    if (!fits || k.plan[key]) return { who: "wifi", why: check };
    return wifi.cable && !atLimit(got, key) ? { who: "provider or router", why: `${check} But this test was about as fast as the cable was then.` } : null;
  }
  if (cleared(wifi, r[key], key, k.plan)) return { who: "provider or router", why: check };
  // Slow beside the router too, but on Wi-Fi: only a cable tells more, not the same check again.
  const short = wifi?.kind === "same" && !wifi.cable && k.link !== "cable" && !atRouter(e.name) ? shortAtRouter(wifi, key, k.plan) : null;
  return short ? { who: "router", why: `${check} ${short}` } : null;
}

const clears = (by: Culprit | null): Pick<OneAnswer, "notWifi"> => (by?.who === "line" || by?.who === "provider or router" ? { notWifi: true } : {});

/** "20% of the download and 50% of the upload" */
const parts = (r: Result, plan: Plan, keys: Key[]) => keys.map((key) => `${Math.round(share(r, plan, key)! * 100)}% of the ${key}`).join(" and ");

/** Between "far too little" and "about all of it", Wi-Fi may well take the rest, so a faster
 * plan isn't the only way. Null if about all of it arrives. */
function almost(e: Entry, keys: Key[], k: Evidence, home: FromHome | null, wifi: KeptCheck | null): OneAnswer | null {
  const [r, plan] = [e.result, k.plan];
  const short = keys.filter((key) => (share(r, plan, key) ?? 1) < CLOSE_SHARE);
  if (!short.length) return null;
  const by = culprit(e, k, home, wifi, short[0]!);
  const got = `You got ${parts(r, plan, short)} you pay for.`;
  const line = by?.who === "line" || by?.who === "provider or router" ? [by.why] : [];
  if (k.link === "cable" || line.length) return { kind: "unclear", says: "You get most of what you pay for, but not all.", reasons: [`${got} A little less than the plan is common.`, ...line], next: null, ...clears(by) };
  return by?.who === "wifi"
    ? { kind: "unclear", says: "You get most of what you pay for. Wi-Fi likely takes the rest.", reasons: [got, by.why], next: WALK }
    : { kind: "unclear", says: "You get most of what you pay for, but not all.", reasons: [`${got} Wi-Fi often takes that much.`], next: WIFI };
}

const jumpText = (j: NonNullable<ReturnType<typeof unsteady>>) => `${j.spikes} of ${j.count} pings took much longer than the rest, up to ${ms(j.max)} ms.`;
/** What else is wrong with a slow line. It can often be fixed, even where the speed can't. */
function also(r: Result): { text: string; next: OneAnswer["next"] } | null {
  const { busy } = diagnose(r);
  if (busy && heldUp(r, busy)) return { text: `Big transfers also hold up everything else: ping goes from ${ms(r.ping.median)} to ${ms(busy.ping)} ms. That makes ${suffers(busy)} stutter.`, next: QUEUE };
  if (distant(r, busy)) return { text: `Ping is also high, at ${ms(r.ping.median)} ms even when nothing else is going on. A VPN, a satellite link or a distant server does that.`, next: null };
  const jumps = unsteady(r);
  return jumps && { text: `It is unsteady too: ${jumpText(jumps)}`, next: null };
}
function slow(...of: Parameters<typeof slowOnly>): OneAnswer {
  const a = slowOnly(...of);
  const more = also(fair(of[0].result));
  if (!more || a.next?.go === "run") return a;
  // The plan may explain the speed, but nothing explains the rest yet.
  if (a.next === PLAN) return {
    ...a,
    reasons: [...a.reasons, more.text, "To compare the speed, enter your plan under “All the numbers”."],
    next: more.next ?? (unsteady(fair(of[0].result)) && !a.reasons.length ? of[2].link === "cable" ? FINDER : WIFI : PLAN),
  };
  return { ...a, reasons: [...a.reasons, more.text], next: a.next ?? more.next };
}
function slowOnly(e: Entry, keys: Key[], k: Evidence, home: FromHome | null, wifi: KeptCheck | null, now: number): OneAnswer {
  const r = e.result;
  const kind = "problem";
  const others = surest(alone(within(atHome(k.entries, k.mobile), DAYS, now), k.crowded).filter((x) => x.at !== e.at), k.unsure);
  // A named test is about one place, and only tests of that name tell what is usual there.
  const alike = e.name ? others.filter((x) => x.name === e.name) : others;
  const usual = (es: Entry[], key: Key) => median(es.map((x) => x.result[key]));
  const below = (x: Result, es: Entry[]) => es.length >= OTHERS && keys.every((key) => x[key] < usual(es, key) * UNUSUAL);
  const usually = (es: Entry[]) => `Your ${both(keys)} ${are(keys)} usually about ${keys.map((key) => speed(usual(es, key))).join(" and ")} Mbps, in ${es.length} other tests.`;
  // Slow twice in a row is no fluke, and testing again and again would lead nowhere.
  const before = alike.filter((x) => x.at < e.at && x.at > e.at - DAY).sort((a, b) => b.at - a.at)[0];
  if (below(r, alike) && !(before && below(before.result, alike))) return {
    kind: "unclear",
    says: "This test was slower than usual here.",
    reasons: [`${usually(alike)} Something else may have been using the connection.`],
    next: { text: "Pause other downloads and streams, then test again.", ...AGAIN },
  };
  const less = (keys: Key[]) => keys.filter((key) => !atLimit(r[key], key) && (share(r, k.plan, key) ?? 1) < LOW_SHARE);
  // The other direction can be far below the plan too, and then the plan isn't the limit.
  const own = less(keys);
  const low = own.length ? own : less([...DIRECTIONS]);
  const paid = low.length ? [`You got ${parts(r, k.plan, low)} you pay for.`] : [];
  const by = culprit(e, k, home, wifi, low[0] ?? keys[0]!);
  const paidFor = !low.length && keys.every((key) => (share(r, k.plan, key) ?? 0) >= CLOSE_SHARE); // better Wi-Fi wouldn't give more
  if (by?.who === "wifi" && !paidFor) return { kind, says: "Your Wi-Fi is likely what slows you down.", reasons: [...paid, by.why], next: WALK };
  const known = keys.every((key) => k.plan[key] > 0);
  if (low.length && by?.who === "both") return { kind, says: "Too little reaches your home, and your Wi-Fi loses more of it.", reasons: [...paid, by.why, "So your provider or the router comes first. Better Wi-Fi alone won't give you your plan's speed."], next: REPORT };
  if (low.length && by?.who === "router") return { kind: "unclear", says: "It's slow beside your router too, so better Wi-Fi in this room won't be enough.", reasons: [...paid, by.why], next: TRY_CABLE };
  if (low.length && !by && k.link === "cable") return { kind: "unclear", says: "You get much less than you pay for, and it isn't this device's Wi-Fi.", reasons: [...paid, "You're on a cable, so it's the cable or its port, the router or your provider."], next: FINDER };
  if (low.length) return by
    ? { kind, says: by.who === "line" ? "It's likely your internet line, not your Wi-Fi." : "It's likely your provider or the router, not your Wi-Fi.", reasons: [...paid, by.why], next: REPORT, ...clears(by) }
    : { kind: "unclear", says: "You get much less than you pay for. It isn't clear yet why.", reasons: paid, next: WIFI };
  // It can't be the plan if the same plan is usually faster.
  if (!known && below(r, others)) return { kind: "unclear", says: `Your ${both(keys)} ${are(keys)} slow now, but not in most of your other tests.`, reasons: [usually(others), ...(by ? [by.why] : [])], next: by || k.link === "cable" ? FINDER : WIFI, ...clears(by) };
  if (!known) return { kind: "unclear", says: `Your ${both(keys)} ${are(keys)} slow, but that may be what you pay for.`, reasons: by ? [by.why] : [], next: PLAN, ...clears(by) };
  const part = almost(e, keys, k, home, wifi);
  if (part) return part;
  return { kind, says: "Your plan itself is what limits you.", reasons: ["You get about what you pay for. Only a faster plan raises that."], next: null, ...clears(by) };
}

export function answer(e: Entry, k: Evidence, now: number): OneAnswer {
  if (!k.link && onCable(e.name)) k = { ...k, link: "cable" };
  const a = k.link === "mobile" ? mobile(fair(e.result)) : judge(e, k, now);
  // What can only make a test look worse is no reason to doubt a good one.
  if (a.kind === "fine") return a;
  if (k.crowded.has(e.at)) return { kind: "unclear", says: "This test may be off, as this site's server was busy.", reasons: ["Other people's tests ran at the same time, which can slow yours and raise its ping."], next: { text: "Test again in a few minutes.", ...AGAIN } };
  if (k.hidden) return { kind: "unclear", says: "This test may be off, as the page was in the background.", reasons: ["Browsers slow down pages that aren't in front."], next: { text: "Test again, and keep this page open until it's done.", ...AGAIN } };
  // Testing again wouldn't help, and neither would a complaint or the router's settings. Only a VPN's
  // delay shows without any load.
  if (k.shared) return { kind: "unclear", says: "This test may be off, as all of it ran over one connection.", reasons: ["That comes from how this site is set up. It can slow down fast lines, and raise ping while they're busy."], next: a.next?.go === "times" || (a.next?.go === "run" && a.next !== VPN) ? null : a.next };
  return a;
}

/** If it may be wrong for someone who isn't on Wi-Fi at home. */
export const assumesHome = (a: OneAnswer) => a.kind !== "fine" && /Wi-Fi|router|pay for|provider/.test([a.says, ...a.reasons, a.next?.text].join(" "));

/** On mobile data, neither the plan, the Wi-Fi nor anything saved about the home says why. */
function mobile(r: Result): OneAnswer {
  const weak = (least: Plan) => DIRECTIONS.filter((key) => !atLimit(r[key], key) && r[key] < least[key]);
  const { busy, headline } = diagnose(r);
  const needs = weak(NEEDS);
  const SPOTS = "Mobile data changes from spot to spot, and with how many people use the same mast.";
  if (needs.length) return { kind: "problem", says: `Your mobile ${both(needs)} ${are(needs)} slow here.`, reasons: [SPOTS, ...(also(r) ? [also(r)!.text] : [])], next: SPOT };
  if (busy && heldUp(r, busy)) return {
    kind: "problem",
    says: "Big transfers hold up everything else on your connection.",
    reasons: [`Ping goes from ${ms(r.ping.median)} to ${ms(busy.ping)} ms while it's busy. That makes ${suffers(busy)} stutter, and is common on mobile data.`],
    next: { text: "Pause big downloads and uploads during calls and games, or test again in another spot.", ...AGAIN },
  };
  if (distant(r, busy)) return { kind: "unclear", says: "Everything takes a long way to get here.", reasons: [`Ping is ${ms(r.ping.median)} ms even when nothing else is going on. A weak signal or a VPN does that.`], next: SPOT };
  const jumps = unsteady(r);
  if (jumps) return { kind: "unclear", says: "Your connection is unsteady, which is common on mobile data.", reasons: [jumpText(jumps), SPOTS], next: SPOT };
  const modest = weak(COMFORT);
  if (modest.length) return { kind: "unclear", says: `This works for most things, but your ${both(modest)} ${are(modest)}n't fast.`, reasons: [SPOTS], next: SPOT };
  return busy
    ? { kind: "fine", says: "Your mobile internet is fine. There's nothing to fix.", reasons: [headline], next: null }
    : { kind: "fine", says: "This test found no problem.", reasons: [headline, "It couldn't check how ping holds up while the connection is busy."], next: null };
}

/** Why there is no result. The technical words come last, for whoever runs the site. */
export function failText(e: unknown, online: boolean): string {
  if (e instanceof RefusedError) return refusalText(e.refusal);
  // Then a reload would only lose this page too.
  if (e instanceof LoadError && !online) return "You're offline, so the test couldn't start. Try again once you're connected.";
  if (e instanceof LoadError) return "The test couldn't start. The site may have been updated since you opened it, so reload the page and try again.";
  const failure = e instanceof FailedError ? e.failure : undefined;
  const raw = `(${(e as Error).message})`;
  if (failure === "site") return `This site answered with an error, so the problem is most likely there and not your connection. Try again in a few minutes. ${raw}`;
  if (!online) return "You're offline, so the test couldn't finish. Try again once you're connected.";
  if (failure === "reach") return `The connection to this site failed. If other sites open, the problem is probably here and not with you. If they don't, check your connection. ${raw}`;
  if (failure === "stall") return `Data stopped moving, so the test couldn't finish. Try again. If it goes on, let the drop monitor watch for a while. ${raw}`;
  if (e instanceof TypeError) return "The test couldn't finish. Check your connection and try again."; // the browser's own words help nobody
  return `The test couldn't finish ${raw}. Check your connection and try again.`;
}

/** The upload failed, but the rest was measured. `again`: so did the one before. */
export function halfAnswer(h: Half, why: string, again: boolean): OneAnswer {
  const got = `Download reached ${least(h.download, "download")} Mbps, and ping was ${ms(h.ping.median)} ms.`;
  // The server or a proxy said no, so nothing here is to blame.
  if (/HTTP \d/.test(why)) return { kind: "unclear", says: "Your download works, but this site didn't take the upload.", reasons: [got, `It answered: ${why}. That comes from how the site is set up, not from your connection.`], next: null };
  return {
    kind: "problem",
    says: again ? "Your download works, but the upload failed again." : "Your download works, but the upload didn't finish.",
    reasons: [got, `What went wrong: ${why}. This test isn't saved.`],
    next: again
      ? { text: "Turn off any VPN and pause backups. If it goes on, let the drop monitor watch for a while.", button: "Open the drop monitor", go: "monitor" }
      : { text: "Pause backups and other uploads, then test again.", ...AGAIN },
  };
}

function judge(e: Entry, k: Evidence, now: number): OneAnswer {
  const r = fair(e.result);
  const fresh = <T extends { at: number }>(x: T | null) => (x && x.at > now - DAYS * DAY && x.at <= now + DAY / 24 ? x : null);
  const [home, wifi] = [fresh(k.home), fresh(k.wifi)];
  // Where this site's server is what held the test back, the line can't be judged.
  const own = DIRECTIONS.filter((key) => !atLimit(r[key], key));
  const under = (least: Plan) => own.filter((key) => r[key] < least[key]);
  const needs = under(NEEDS);
  if (needs.length) return slow(e, needs, k, home, wifi, now);

  const { busy, headline } = diagnose(r, k.plan);
  if (busy && heldUp(r, busy)) return {
    kind: "problem",
    says: "Big transfers hold up everything else on your connection.",
    reasons: [`Ping goes from ${ms(r.ping.median)} to ${ms(busy.ping)} ms while ${busy.during === "busy" ? "the connection is busy" : busy.during}. That makes ${suffers(busy)} stutter.`],
    next: QUEUE,
  };
  if (distant(r, busy)) return {
    kind: "problem",
    says: "Everything takes a long way to get here.",
    reasons: [`Ping is ${ms(r.ping.median)} ms even when nothing else is going on. A VPN, a satellite link or a distant server does that.`],
    next: VPN,
  };
  const jumps = unsteady(r);
  if (jumps) {
    const reasons = [jumpText(jumps)];
    // The finder watches for days, and knows on which side pings get slow or lost.
    const seen = k.found && guide("calls", { ...k, now });
    if (seen?.evidence[0]?.startsWith("Problem finder")) return { kind: "problem", says: `Your connection is unsteady. ${seen.says}`, reasons: [...reasons, seen.evidence[0]], next: seen.next, ...(seen.says.includes("your provider") && { notWifi: true as const }) };
    // Spikes aren't about speed, so neither the plan nor what the first spot got matters.
    const by = culprit(e, { ...k, plan: NO_PLAN }, home, wifi && { ...wifi, near: undefined }, "download");
    if (by?.who === "wifi") return { kind: "problem", says: "Your connection is unsteady, and it's likely the Wi-Fi.", reasons: [...reasons, by.why], next: WALK };
    if (by?.who === "provider or router") return { kind: "unclear", says: "Your connection is unsteady, but probably not because of Wi-Fi.", reasons: [...reasons, by.why], next: FINDER, ...clears(by) };
    if (k.link === "cable") return { kind: "unclear", says: "Your connection is unsteady.", reasons: [...reasons, ON_CABLE], next: FINDER };
    return { kind: "unclear", says: "Your connection is unsteady. That often means weak or crowded Wi-Fi.", reasons, next: WIFI };
  }
  const low = own.filter((key) => (share(r, k.plan, key) ?? 1) < LOW_SHARE);
  if (low.length) return slow(e, low, k, home, wifi, now);

  const modest = under(COMFORT);
  // What already gets its plan's speed can't get more from better Wi-Fi.
  const wifiKeys = modest.filter((key) => (share(r, k.plan, key) ?? 0) < CLOSE_SHARE && culprit(e, k, home, wifi, key)?.who === "wifi");
  const unplanned = modest.some((key) => !k.plan[key]);
  if (unplanned && wifiKeys.length) return {
    kind: "unclear",
    says: `This works for most things, but your ${both(modest)} ${are(modest)}n't fast. Your Wi-Fi is likely ${wifiKeys.length === modest.length ? "why" : "part of it"}.`,
    reasons: [culprit(e, k, home, wifi, wifiKeys[0]!)!.why],
    next: WALK,
  };
  if (unplanned) return { kind: "unclear", says: `This works for most things, but your ${both(modest)} ${are(modest)}n't fast.`, reasons: ["That may simply be the plan you pay for."], next: PLAN };
  if (modest.length) return almost(e, modest, k, home, wifi)
    ?? { kind: "fine", says: "You get about what you pay for.", reasons: [`Only a faster plan will raise your ${both(modest)}.`], next: null, ...clears(culprit(e, k, home, wifi, modest[0]!)) };
  // What wasn't measured isn't called fine.
  const unmeasured = busy ? [] : ["It couldn't check how ping holds up while the connection is busy."];
  const small = (key: Key) => r[key] < COMFORT[key];
  const capped = DIRECTIONS.filter((key) => atLimit(r[key], key) && (small(key) || (share(r, k.plan, key) ?? 1) < CLOSE_SHARE));
  if (capped.length) return { kind: capped.some(small) ? "unclear" : "fine", says: "This test found no problem, but it can't show your full speed.", reasons: [`Your ${both(capped)} reached about all this site's server can deliver, so your line may be faster.`, ...unmeasured], next: null };
  return busy
    ? { kind: "fine", says: "Your internet is fine. There's nothing to fix.", reasons: [headline], next: null }
    : { kind: "fine", says: "This test found no problem.", reasons: [headline, ...unmeasured], next: null };
}
