import type { Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import { alone, surest } from "./crowded.ts";
import { diagnose, distant, fair, heldUp, unsteady } from "./diagnose.ts";
import { type Go, guide, type Known } from "./guide.ts";
import { type FromHome, fromHash } from "./home/back.ts";
import { numbers, verdict } from "./home/verdict.ts";
import { ms, speed } from "./format.ts";
import { atLimit } from "./limit.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, type Plan, share } from "./plan.ts";
import type { Entry } from "./record.ts";
import { within } from "./report.ts";
import type { KeptCheck } from "./wifi.ts";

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
}
export interface Evidence extends Omit<Known, "now"> {
  /** The last test inside the home. */
  home: FromHome | null;
  /** The page was in the background for part of this test, where browsers slow it down. */
  hidden?: boolean;
  /** All of this test had to share one connection. */
  shared?: boolean;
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

/** Whether Wi-Fi or the line holds this back, if anything saved here shows it. A test
 * inside the home only counts if this result fits it: a line that was fine then isn't to
 * blame now, and one that is as slow as this result leaves nothing for Wi-Fi to take. */
function culprit(r: Result, home: FromHome | null, wifi: KeptCheck | null, key: Key): { who: "wifi" | "line" | "provider or router"; why: string } | null {
  const h = home && verdict(home);
  const atLine = home?.line && r[key] >= FITS * home.line[key];
  const why = home ? `Test inside your home on ${date(home.at)}: ${numbers(home).join(" ")}` : "";
  if (h?.[key] === "wifi" && !atLine) return { who: "wifi", why };
  // About the same speed on both, with a cable: then better Wi-Fi wouldn't help either.
  if (atLine && (h?.[key] === "line" || (h?.[key] === "same" && home!.how === "cable"))) return home!.how === "cable" && !home!.vpn ? { who: "line", why } : null;
  const check = wifi ? `Wi-Fi check on ${date(wifi.at)}: ${wifi.headline}` : "";
  if (wifi?.kind === "lost") return { who: "wifi", why: check };
  if (wifi?.kind === "same" && wifi.cable) return { who: "provider or router", why: check };
  return null;
}

/** "20% of the download and 50% of the upload" */
const parts = (r: Result, plan: Plan, keys: Key[]) => keys.map((key) => `${Math.round(share(r, plan, key)! * 100)}% of the ${key}`).join(" and ");

/** Between "far too little" and "about all of it", Wi-Fi may well take the rest, so a faster
 * plan isn't the only way. Null if that isn't so, or a cable showed the same. */
function almost(r: Result, keys: Key[], plan: Plan, home: FromHome | null, wifi: KeptCheck | null): OneAnswer | null {
  const short = keys.filter((key) => (share(r, plan, key) ?? 1) < CLOSE_SHARE);
  const by = short.length ? culprit(r, home, wifi, short[0]!) : null;
  if (!short.length || (by && by.who !== "wifi")) return null;
  const got = `You got ${parts(r, plan, short)} you pay for.`;
  return by
    ? { kind: "unclear", says: "You get most of what you pay for. Wi-Fi likely takes the rest.", reasons: [got, by.why], next: WALK }
    : { kind: "unclear", says: "You get most of what you pay for, but not all.", reasons: [`${got} Wi-Fi often takes that much.`], next: WIFI };
}

function slow(e: Entry, keys: Key[], k: Evidence, home: FromHome | null, wifi: KeptCheck | null, now: number): OneAnswer {
  const r = e.result;
  const kind = "problem";
  const others = surest(alone(within(k.entries, DAYS, now), k.crowded).filter((x) => x.at !== e.at), k.unsure);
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
  const by = culprit(r, home, wifi, low[0] ?? keys[0]!);
  const paidFor = keys.every((key) => (share(r, k.plan, key) ?? 0) >= CLOSE_SHARE); // better Wi-Fi wouldn't give more
  if (by?.who === "wifi" && !paidFor) return { kind, says: "Your Wi-Fi is likely what slows you down.", reasons: [...paid, by.why], next: WALK };
  const known = keys.every((key) => k.plan[key] > 0);
  if (low.length) return by
    ? { kind, says: by.who === "line" ? "It's likely your internet line, not your Wi-Fi." : "It's likely your provider or the router, not your Wi-Fi.", reasons: [...paid, by.why], next: REPORT }
    : { kind: "unclear", says: "You get much less than you pay for. It isn't clear yet why.", reasons: paid, next: WIFI };
  // It can't be the plan if the same plan is usually faster.
  if (!known && below(r, others)) return { kind: "unclear", says: `Your ${both(keys)} ${are(keys)} slow now, but not in most of your other tests.`, reasons: [usually(others), ...(by ? [by.why] : [])], next: by ? FINDER : WIFI };
  if (!known) return { kind: "unclear", says: `Your ${both(keys)} ${are(keys)} slow, but that may be what you pay for.`, reasons: by ? [by.why] : [], next: PLAN };
  const part = almost(r, keys, k.plan, home, wifi);
  if (part) return part;
  const { busy } = diagnose(r, k.plan);
  const reasons = ["You get about what you pay for. Only a faster plan raises that."];
  // Small plans fill up at once, and this part can be fixed.
  if (busy && heldUp(r, busy)) return { kind, says: "Your plan itself is what limits you.", reasons: [...reasons, `Big transfers also hold up everything else: ping goes from ${ms(r.ping.median)} to ${ms(busy.ping)} ms.`], next: QUEUE };
  return { kind, says: "Your plan itself is what limits you.", reasons, next: null };
}

export function answer(e: Entry, k: Evidence, now: number): OneAnswer {
  const a = judge(e, k, now);
  // What can only make a test look worse is no reason to doubt a good one.
  if (a.kind === "fine") return a;
  if (k.crowded.has(e.at)) return { kind: "unclear", says: "This test may be off, as this site's server was busy.", reasons: ["Other people's tests ran at the same time, which can slow yours and raise its ping."], next: { text: "Test again in a few minutes.", ...AGAIN } };
  if (k.hidden) return { kind: "unclear", says: "This test may be off, as the page was in the background.", reasons: ["Browsers slow down pages that aren't in front."], next: { text: "Test again, and keep this page open until it's done.", ...AGAIN } };
  // Testing again wouldn't help, and neither would a complaint.
  if (k.shared) return { kind: "unclear", says: "This test may be off, as all of it ran over one connection.", reasons: ["That comes from how this site is set up. It can slow down fast lines, and raise ping while they're busy."], next: a.next?.go === "times" ? null : a.next };
  return a;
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
    reasons: [`Ping goes from ${ms(r.ping.median)} to ${ms(busy.ping)} ms while ${busy.during === "busy" ? "the connection is busy" : busy.during}. That makes calls and games stutter.`],
    next: QUEUE,
  };
  if (distant(r, busy)) return {
    kind: "problem",
    says: "Everything takes a long way to get here.",
    reasons: [`Ping is ${ms(r.ping.median)} ms even when nothing else is going on. A VPN, a satellite link or a distant server does that.`],
    next: { text: "If you use a VPN, turn it off and test again.", ...AGAIN },
  };
  const jumps = unsteady(r);
  if (jumps) {
    const reasons = [`${jumps.spikes} of ${jumps.count} pings took much longer than the rest, up to ${ms(jumps.max)} ms.`];
    // The finder watches for days, and knows on which side pings get slow or lost.
    const seen = k.found && guide("calls", { ...k, now });
    if (seen?.evidence[0]?.startsWith("Problem finder")) return { kind: "problem", says: `Your connection is unsteady. ${seen.says}`, reasons: [...reasons, seen.evidence[0]], next: seen.next };
    const by = culprit(r, home, wifi, "download");
    if (by?.who === "wifi") return { kind: "problem", says: "Your connection is unsteady, and it's likely the Wi-Fi.", reasons: [...reasons, by.why], next: WALK };
    if (by?.who === "provider or router") return { kind: "unclear", says: "Your connection is unsteady, but probably not because of Wi-Fi.", reasons: [...reasons, by.why], next: FINDER };
    return { kind: "unclear", says: "Your connection is unsteady. That often means weak or crowded Wi-Fi.", reasons, next: WIFI };
  }
  const low = own.filter((key) => (share(r, k.plan, key) ?? 1) < LOW_SHARE);
  if (low.length) return slow(e, low, k, home, wifi, now);

  const modest = under(COMFORT);
  if (modest.some((key) => !k.plan[key])) return { kind: "unclear", says: `This works for most things, but your ${both(modest)} ${are(modest)}n't fast.`, reasons: ["That may simply be the plan you pay for."], next: PLAN };
  if (modest.length) return almost(r, modest, k.plan, home, wifi)
    ?? { kind: "fine", says: "You get about what you pay for.", reasons: [`Only a faster plan will raise your ${both(modest)}.`], next: null };
  // What wasn't measured isn't called fine.
  const unmeasured = busy ? [] : ["It couldn't check how ping holds up while the connection is busy."];
  const small = (key: Key) => r[key] < COMFORT[key];
  const capped = DIRECTIONS.filter((key) => atLimit(r[key], key) && (small(key) || (share(r, k.plan, key) ?? 1) < CLOSE_SHARE));
  if (capped.length) return { kind: capped.some(small) ? "unclear" : "fine", says: "This test found no problem, but it can't show your full speed.", reasons: [`Your ${both(capped)} reached about all this site's server can deliver, so your line may be faster.`, ...unmeasured], next: null };
  return busy
    ? { kind: "fine", says: "Your internet is fine. There's nothing to fix.", reasons: [headline], next: null }
    : { kind: "fine", says: "This test found no problem.", reasons: [headline, ...unmeasured], next: null };
}
