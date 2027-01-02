import { median } from "../engine/stats.ts";
import { cleared, culprit } from "./answer.ts";
import { alone, atHome, type Crowded, isUnsure, surest, type Unsure } from "./crowded.ts";
import { diagnose, distant, fair, heldUp, unsteady } from "./diagnose.ts";
import { dropouts, lasted, tally, type Watch } from "./drops.ts";
import { type Found, foundText, namesText, providerUse, realOutages, type Side, sideOf, since, slowUse, troubles } from "./finder.ts";
import { ms, speed } from "./format.ts";
import { NO_SLOW, slowTimesHere } from "./hours.ts";
import { atLimit, least } from "./limit.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, type Plan } from "./plan.ts";
import type { Entry } from "./record.ts";
import { watchedWithin, within, withoutOwn } from "./report.ts";
import { site } from "./site.ts";
import type { Tool } from "./tools.ts";
import { trend } from "./trends.ts";
import { atRouter, type KeptCheck, onCable, shortAtRouter, TRY_CABLE } from "./wifi.ts";

// Says what is most likely wrong, from what is already saved here. Fixed rules:
// no culprit without evidence, and always one next step.

export const CHOICES = {
  slow: "Everything is slow",
  room: "It's slow in one room",
  drops: "It keeps dropping out",
  calls: "Calls or games stutter",
  times: "It's slow at certain times",
  app: "Only one site or app is slow",
};
export type Choice = keyof typeof CHOICES;

/** What the button does: run a test, enter the plan, or open a tool. */
export type Go = "run" | "plan" | Tool;
export interface Answer {
  /** The most likely cause, or what is missing to name one. */
  says: string;
  evidence: string[];
  next: { text: string; button: string; go: Go };
}
export interface Known {
  entries: Entry[];
  crowded: Crowded;
  unsure?: Unsure;
  /** Tests on mobile data, which say nothing about the home. */
  mobile?: Crowded;
  plan: Plan;
  watches: Watch[];
  found: Found | null;
  /** The last finished Wi-Fi check. */
  wifi: KeptCheck | null;
  now: number;
}

const DAYS = 30;
/** Older tests say less about today. */
const LATEST = 10;
/** The finder needs a day before "no outages" means much. */
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Hours with slow or lost pings, as in the finder: fewer may be one bad evening. */
const HOURS = 3;
/** Mbps under which speed isn't comfortable. As in diagnose.ts. */
const COMFORT = { download: 15, upload: 4 };
/** Under these, speed itself comes before delay. As in answer.ts. */
const NEEDS = { download: 5, upload: 1.5 };
/** As in the finder: two thirds must agree before a side is named. */
const MOST = 2 / 3 - 1e-9;

const date = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const span = (ats: number[]) => {
  const [a, b] = [Math.min(...ats), Math.max(...ats)].map(date);
  return a === b ? a! : `${a} to ${b}`;
};
const tests = (n: number) => `${n} ${n === 1 ? "test" : "tests"}`;

const RUN = { text: "Run a test when it feels slow.", button: "Run a test", go: "run" } as const;
const WIFI = { text: "Test beside the router and then in the room. That tells Wi-Fi from provider.", button: "Open the Wi-Fi check", go: "wifi" } as const;
const WALK = { text: "Walk around to find where it starts, before you move the router or buy anything.", button: "Open the Wi-Fi walk", go: "walk" } as const;
const MONITOR = { text: "Let the drop monitor watch, and press “It just froze” when it happens.", button: "Open the drop monitor", go: "monitor" } as const;
const FINDER = { text: "The problem finder, a free program for a computer at home, tells which part failed.", button: "Open the problem finder", go: "finder" } as const;
const DEVICE = { text: "Test this device and another one in the same spot.", button: "Compare two devices", go: "device" } as const;
const FRONT = { ...RUN, text: "Run a test with this page in front until it's done." } as const;
const IN_BACK = "This page was in the background, or this site's setup put each test on one connection.";
const REPORT = { text: "Make a report and send it to your provider.", button: "Make a report", go: "times" } as const;

export function guide(choice: Choice, known: Known): Answer {
  const k = { ...known, entries: atHome(known.entries, known.mobile) };
  const recent = surest(alone(within(k.entries, DAYS, k.now), k.crowded), k.unsure).toSorted((a, b) => b.at - a.at).slice(0, LATEST);
  /** Nothing to go by. Whoever only tested on mobile data should know why those don't count. */
  const none = (says: string): string => (within(known.entries, DAYS, k.now).some((e) => known.mobile?.has(e.at)) ? "Your recent tests ran on mobile data, so they say nothing about your internet at home." : says);
  const first = { ...RUN, text: known.mobile?.size ? "Run a test on your internet at home. It takes 15 to 30 seconds." : "Run a test first. It takes 15 to 30 seconds." };
  const wifi = k.wifi && k.wifi.at > k.now - DAYS * DAY && k.wifi.at <= k.now ? k.wifi : null;
  const checked = wifi ? [`Wi-Fi check on ${date(wifi.at)}: ${wifi.headline}`] : [];
  const found = k.found && since(k.found, DAYS, k.now);
  const watched = found?.hours.reduce((t, h) => t + h.watched, 0) ?? 0;
  const usual = (key: "download" | "upload") => median(recent.map((e) => e.result[key]));
  const measured = () => `Usually ${least(usual("download"), "download")} Mbps down and ${least(usual("upload"), "upload")} up, in ${tests(recent.length)} from ${span(recent.map((e) => e.at))}.`;
  /** The side with most of these, if one has. */
  const side = (sides: Side[]) => (["home", "provider"] as const).find((s) => sides.length > 0 && sides.filter((x) => x === s).length >= sides.length * MOST);

  /** What at least half of the recent tests show. */
  const most = (is: (e: Entry) => unknown) => {
    const those = recent.filter((e) => is(e));
    return those.length * 2 >= recent.length && those.length > 0 ? those : null;
  };
  const shown = (those: Entry[]) => `${those.length} of ${tests(recent.length)} from ${span(recent.map((e) => e.at))}`;
  /** Tests that may all be off blame nobody by themselves. */
  const shared = recent.every((e) => k.unsure?.shared.has(e.at));
  const doubtful = recent.every((e) => isUnsure(e.at, k.unsure));
  const held = () => most((e) => {
    const b = diagnose(e.result).busy;
    return b && heldUp(e.result, b);
  });
  const rose = (busy: Entry[]) => `Ping rose by 60 ms or more during ${shown(busy)}.`;
  /** Big transfers hold up everything else, if most tests show it. */
  const filled = (): Answer | null => {
    const busy = doubtful ? null : held();
    return busy && {
      says: "Likely big transfers: they hold up everything else on your line.",
      evidence: [rose(busy)],
      next: { text: "Look for “Smart Queue” or “QoS” in your router's settings, turn it on and test again.", button: "Run a test", go: "run" },
    };
  };
  /** Trouble with delay. In the order of answer.ts, so that both name the same thing:
   * a full line makes pings jump as well, and that isn't the Wi-Fi's doing. */
  const delay = (): Answer | null => {
    // Another test here would be the same if they shared one connection, so then it mustn't ask for one.
    const unclear = (evidence: string): Answer => shared
      ? { says: "This site may make your ping look worse than it is, so it isn't clear yet.", evidence: [evidence, "This site's setup put each test on one connection, which can raise ping while it's busy."], next: { ...FINDER, text: "The problem finder, a free program for a computer at home, can tell if your connection is slow to answer." } }
      : { says: "Your recent tests may be off, so it isn't clear yet.", evidence: [evidence, IN_BACK], next: FRONT };
    const busy = doubtful ? held() : null;
    if (busy) return unclear(rose(busy));
    const full = filled();
    if (full) return full;
    const far = most((e) => distant(e.result, diagnose(e.result).busy));
    if (far) return { says: "Likely the distance: ping is high even when nothing else is going on.", evidence: [`Usually ${ms(median(recent.map((e) => e.result.ping.median)))} ms in ${tests(recent.length)} from ${span(recent.map((e) => e.at))}.`], next: { text: "Turn off any VPN and test again.", button: "Run a test", go: "run" } };
    const jumpy = most((e) => unsteady(fair(e.result)));
    if (!jumpy) return null;
    const jumped = `Ping jumped a lot in ${shown(jumpy)}.`;
    if (doubtful) return unclear(jumped);
    // The Wi-Fi check knows more than a guess from spikes.
    const evidence = [jumped, ...checked];
    return jumpy.every((e) => onCable(e.name))
      ? { says: "The connection is unsteady, and it isn't this device's Wi-Fi, as those tests were on a cable.", evidence, next: FINDER }
      : wifi?.kind === "same" && wifi.cable
      ? { says: "The connection is unsteady, and the Wi-Fi check points away from Wi-Fi.", evidence, next: FINDER }
      : { says: "The connection is unsteady, which often means weak or crowded Wi-Fi.", evidence, next: WIFI };
  };

  if (choice === "slow") {
    if (!recent.length) return { says: none("There's no recent test to go by."), evidence: [], next: first };
    const low = DIRECTIONS.filter((key) => k.plan[key] > 0 && usual(key) < k.plan[key] * LOW_SHARE && !atLimit(usual(key), key));
    const evidence = [measured()];
    const wired = recent.every((e) => onCable(e.name));
    if (low.length) {
      evidence.push(`That's ${low.map((key) => `${Math.round((usual(key) / k.plan[key]) * 100)}% of the ${key}`).join(" and ")} you pay for.`, ...checked);
      // On a cable, it isn't this device's Wi-Fi, and a check without one tells nothing more. As in answer.ts.
      const told = wifi && (wifi.cable ? wifi.kind === "lost" : wifi.kind !== "unclear" && !wired) ? wifi : null;
      const short = told && low.map((key) => shortAtRouter(told, key, k.plan)).find((s) => s !== null);
      if (short) return told!.cable
        ? { says: "Too little reaches your home, and your Wi-Fi loses more of it.", evidence: [...evidence, short], next: REPORT }
        : { says: "It's slow beside your router too, so Wi-Fi in one room isn't all of it.", evidence: [...evidence, short], next: TRY_CABLE };
      // What a room loses says nothing about tests at the router.
      if (wifi?.kind === "lost" && !recent.every((e) => atRouter(e.name))) return { says: "Your Wi-Fi is likely part of it.", evidence, next: { text: "Move the router or add an access point, then check again.", button: "Open the Wi-Fi check", go: "wifi" } };
      // Another test here would be the same, so this mustn't ask for one.
      if (shared) return { says: "This site may read your line too low, so it isn't clear yet.", evidence: [...evidence, "This site's setup put each test on one connection, which slows down fast lines."], next: { ...FINDER, text: "Another speed test site can tell. If it's slow there too, the problem finder shows which part." } };
      if (doubtful) return { says: "Your recent tests may read low, so it isn't clear yet.", evidence: [...evidence, IN_BACK], next: FRONT };
      if (cleared(wifi, usual(low[0]!), low[0]!, k.plan)) return { says: "Likely your provider or the router, as Wi-Fi was as fast as the cable.", evidence, next: REPORT };
      if (wired) return { says: "You get much less than you pay for, and it isn't this device's Wi-Fi.", evidence: [...evidence, "Those tests were on a cable, so it's the cable or its port, the router or your provider."], next: FINDER };
      return { says: "You get much less than you pay for. It isn't clear yet whether that's Wi-Fi or your provider.", evidence, next: { ...WIFI, text: "Do the Wi-Fi check, with a cable at the router if you can." } };
    }
    const hours = slowTimesHere(within(k.entries, DAYS, k.now), k.crowded, k.unsure);
    if (hours.enough && hours.brief !== NO_SLOW) return { says: "It's likely slow only at some times of day.", evidence: [...evidence, hours.text], next: { text: "Look at the hours.", button: "Open “When it's slow”", go: "times" } };
    const weak = DIRECTIONS.filter((key) => usual(key) < COMFORT[key] && !atLimit(usual(key), key));
    const lag = delay();
    const slowed = lag && { ...lag, evidence: [...evidence, ...lag.evidence] };
    if (slowed && !weak.some((key) => usual(key) < NEEDS[key])) return slowed;
    const unplanned = weak.filter((key) => !k.plan[key]);
    // Only if it explains most of these tests: some may be from beside the router, or as fast as it was there.
    if (most((e) => unplanned.some((key) => e.result[key] < COMFORT[key] && culprit(e, k, null, wifi, key)?.who === "wifi"))) return { says: "Your Wi-Fi is likely part of it.", evidence: [...evidence, ...checked], next: WALK };
    if (unplanned.length) return { says: `Your ${weak.join(" and ")} ${weak.length > 1 ? "are" : "is"} low, but that may be what you pay for.`, evidence: wifi?.kind === "same" ? [...evidence, ...checked] : evidence, next: { text: "Enter your plan's speeds to compare.", button: "Enter my plan", go: "plan" } };
    const short = weak.filter((key) => usual(key) / k.plan[key] < CLOSE_SHARE);
    const got = `That's ${short.map((key) => `${Math.round((usual(key) / k.plan[key]) * 100)}% of the ${key}`).join(" and ")} you pay for.`;
    if (short.length && !wired && !cleared(wifi, usual(short[0]!), short[0]!, k.plan)) return {
      says: "You get most of what you pay for, but not all. Wi-Fi often takes that much.",
      evidence: [...evidence, got, ...checked],
      next: wifi?.kind === "lost" ? WALK : WIFI,
    };
    if (slowed) return slowed;
    if (short.length) return { says: "You get most of what you pay for, but not all.", evidence: [...evidence, `${got} A little less than the plan is common.`, ...checked], next: { text: "See how your tests compare.", button: "See the plan", go: "plan" } };
    if (weak.length) return { says: "Likely the plan itself: you get about what you pay for, and it isn't much.", evidence, next: { text: "Only a faster plan raises that. See how your tests compare.", button: "See the plan", go: "plan" } };
    if (DIRECTIONS.some((key) => usual(key) < COMFORT[key])) return { says: "Your tests show no problem, but this site's server can't deliver enough to show your full speed.", evidence, next: DEVICE };
    return { says: "Your tests look fine, so it may be one device or one site.", evidence: [...evidence, ...checked], next: DEVICE };
  }

  if (choice === "room") {
    if (!wifi) return { says: "That sounds like Wi-Fi, but nothing here shows it yet.", evidence: [], next: WIFI };
    const again = { ...WIFI, text: "Check again after you change something." };
    if (wifi.kind === "lost") return { says: "Likely the Wi-Fi in that room.", evidence: checked, next: WALK };
    if (wifi.kind === "same") return { says: "The last Wi-Fi check found no loss there, so it may be the device.", evidence: checked, next: DEVICE };
    return { says: "The last Wi-Fi check had no clear answer.", evidence: checked, next: again };
  }

  if (choice === "drops") {
    const { watches, own, left } = withoutOwn(watchedWithin(k.watches, DAYS, k.now).filter((w) => w.pings > 0));
    const out = dropouts(watches);
    const others = tally(watches).dropouts; // also those that are only counted
    // The finder sees more than a page can, so it comes first.
    if (found && watched) {
      // A site that was down is no drop of this connection.
      const outages = realOutages(found.outages).filter((o) => o.fault !== "site");
      const site = realOutages(found.outages).length - outages.length;
      const evidence = [`Problem finder, ${span(found.hours.map((h) => h.at))}: ${foundText({ ...found, outages })}`, ...(site ? [`Not counted: ${site} ${site === 1 ? "time" : "times"} when only the site it watches had trouble.`] : [])];
      const sides = outages.map(sideOf);
      const where = side(sides);
      if (where === "home") return { says: "Likely at home: this computer's connection, or the router.", evidence, next: { text: "See each outage and what failed.", button: "Open the problem finder", go: "finder" } };
      if (where) return { says: "Likely the line or your provider, as your router still answered.", evidence, next: REPORT };
      if (outages.length) return { says: sides.includes("home") && sides.includes("provider") ? "The drops are real, but they don't all come from one place." : "The drops are real, but it isn't clear where they come from.", evidence, next: { text: "See each outage and what failed.", button: "Open the problem finder", go: "finder" } };
      // Drops that only this device had, or that the finder wasn't there to see.
      const seen = [...own, ...out];
      const missed = seen.filter((d) => found.hours.some((h) => d.start >= h.at && d.start < h.at + HOUR && h.watched >= HOUR / 2));
      if (watched >= DAY && missed.length && missed.length * 2 >= seen.length) return {
        says: "Likely this device's own connection: the problem finder saw no outage while it dropped out.",
        evidence: [`Drop monitor, ${span(seen.map((d) => d.start))}: ${seen.length} ${seen.length === 1 ? "dropout" : "dropouts"}, ${missed.length} of them while the problem finder was watching.`, ...evidence],
        next: { text: "See where the Wi-Fi is bad.", button: "Open the Wi-Fi walk", go: "walk" },
      };
      if (watched >= DAY && !seen.length) return { says: "The problem finder saw no outage, so it may be one device's Wi-Fi.", evidence, next: { ...MONITOR, text: "Let the drop monitor watch on the device that drops out." } };
    }
    const total = watches.reduce((t, w) => t + Math.max(0, w.end - w.start - w.paused), 0);
    if (left.dropouts > others) return { says: "Likely this device's own connection: it said it had no network.", evidence: [`${left.dropouts} of ${left.dropouts + others} dropouts from ${span([...own, ...out].map((d) => d.start))} were like that.`], next: { text: "See where the Wi-Fi is bad.", button: "Open the Wi-Fi walk", go: "walk" } };
    if (out.length) return { says: "The drops are real, but a page can't tell where they come from.", evidence: [`Drop monitor, ${span(out.map((d) => d.start))}: ${others} ${others === 1 ? "dropout" : "dropouts"} in ${lasted(total)} of watching.`], next: FINDER };
    if (total) return { says: "No drop has been seen here yet.", evidence: [`The drop monitor watched for ${lasted(total)}, last on ${date(Math.max(...watches.map((w) => w.end)))}.`], next: MONITOR };
    return { says: "Nothing has watched your connection yet.", evidence: [], next: MONITOR };
  }

  if (choice === "calls") {
    if (found && watched) {
      const bad = (["lag", "loss"] as const).map((kind) => ({ kind, hours: troubles(found, kind, k.found!) })).sort((a, b) => b.hours.length - a.hours.length)[0]!;
      const where = bad.hours.length >= HOURS ? side(bad.hours.map((t) => t.side)) : undefined;
      const evidence = [`Problem finder, ${span(found.hours.map((h) => h.at))}: ${bad.kind === "lag" ? "slow" : "lost"} pings in ${bad.hours.length} of ${found.hours.length} hours.`];
      const see = { text: "See when and where.", button: "Open the problem finder", go: "finder" } as const;
      if (where === "home") return { says: "Likely at home: Wi-Fi, or something busy on your network.", evidence, next: see };
      if (where && bad.kind === "lag") {
        // The router's counter knows best whether the home filled the line itself.
        const use = slowUse(found, k.found!);
        if (use.quiet >= (use.known + use.unknown) * MOST) return { says: "Likely on the line or at your provider, as it was also slow while your home was quiet.", evidence: [...evidence, providerUse(found, k.found!)], next: REPORT };
        const full = filled();
        if (full) return { ...full, evidence: [...evidence, ...full.evidence] };
      }
      if (where) return { says: "Likely on the line or at your provider, unless big transfers at home fill it.", evidence, next: see };
    }
    if (!recent.length) return { says: none("There's no recent test to go by."), evidence: [], next: first };
    const lag = delay();
    if (lag) return lag;
    const thin = DIRECTIONS.filter((key) => usual(key) < NEEDS[key] && !atLimit(usual(key), key));
    if (thin.length) return { says: `Likely the speed: your ${thin.join(" and ")} ${thin.length > 1 ? "are" : "is"} too slow for video calls.`, evidence: [measured()], next: { ...RUN, text: "Choose “Everything is slow” above to see why, or test again now." } };
    const evidence = [`Ping was usually ${ms(median(recent.map((e) => e.result.ping.median)))} ms and steady in ${tests(recent.length)} from ${span(recent.map((e) => e.at))}.`];
    return site.busyPing || found
      ? { says: "Your tests show no reason for it.", evidence, next: MONITOR }
      : { says: "Your tests show no reason for it, but this site can't measure ping while your connection is busy.", evidence, next: { ...FINDER, text: "The problem finder can: its command “finder lag” tests that from home." } };
  }

  if (choice === "times") {
    const hours = slowTimesHere(k.entries, k.crowded, k.unsure);
    const months = trend(k.entries, k.crowded, k.unsure).text;
    const changed = months.startsWith("Compared with") ? [months] : [];
    if (!hours.enough) return { says: "There aren't enough tests yet to compare times of day.", evidence: changed, next: { text: "Repeat the test for a few hours, on two days or more.", button: "Open “Repeat the test”", go: "repeat" } };
    if (hours.enough && hours.brief !== NO_SLOW) return { says: "Yes, it is slower at some times. Many people online at once is the usual reason, but heavy use at home looks the same.", evidence: [hours.text, ...changed], next: REPORT };
    return { says: "Your tests show no slow time of day.", evidence: [hours.text, ...changed], next: { text: "Repeat the test at the times that feel slow.", button: "Open “Repeat the test”", go: "repeat" } };
  }

  const lookups = found ? namesText(found).slice(0, 2) : [];
  const evidence = [...(recent.length ? [measured()] : []), ...lookups];
  if (!recent.length) return { says: none("A speed test can't judge other sites, but it can show whether your connection is fine."), evidence, next: { ...RUN, text: "Run a test while that site is slow." } };
  const slow = DIRECTIONS.filter((key) => usual(key) < (key === "download" ? COMFORT : NEEDS)[key] && !atLimit(usual(key), key));
  const lag = slow.length ? null : delay();
  if (lag) return { says: `It may be your connection, not that site or app. ${lag.says}`, evidence: [...evidence, ...lag.evidence], next: lag.next };
  return !slow.length
    ? { says: "Your connection looks fine, so it may be that site or app. A speed test can't show that.", evidence, next: { ...DEVICE, text: "See whether another device has the same trouble." } }
    : { says: `Your connection itself is slow, at ${slow.map((key) => `${speed(usual(key))} Mbps ${key === "download" ? "down" : "up"}`).join(" and ")}. That may be all it is.`, evidence, next: { text: "Choose “Everything is slow” above, or test again now.", button: "Run a test", go: "run" } };
}
