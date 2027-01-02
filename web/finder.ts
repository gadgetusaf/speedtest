import { median } from "../engine/stats.ts";
import { lasted } from "./drops.ts";
import { dateTime, speed } from "./format.ts";
import { PARTS, partOf } from "./hours.ts";

/** Results of the problem finder, a program people run at home. It writes the
 * file that is read here; server/cmd/finder/store.go has the other end. */

export type Fault = "home" | "line" | "outside" | "beyond" | "unclear" | "dns" | "site" | "ipv4" | "ipv6";
export interface Outage {
  /** ms since 1970. */
  start: number;
  end: number;
  fault: Fault;
  /** The computer itself had no network. */
  offline?: boolean;
  vpn?: boolean;
  /** Newer finders, for failed name lookups: whether a public service still answered. */
  elsewhere?: "yes" | "no";
}
/** Name lookups at the usual service, then at Cloudflare, Google and Quad9. Each has the
 * lookups asked and failed, and the typical and the slow time (one in ten takes longer), ms. */
export interface Names {
  /** Times nothing was asked because of a VPN. */
  skipped?: number;
  services: number[][];
}
/** Pings sent, lost and answered slowly: to the router, the provider and the internet. */
export type Steps = number[][];
export interface Hour {
  at: number;
  /** ms of this hour that were watched. */
  watched: number;
  rounds: number;
  /** Pings to the internet that got lost on the way. */
  lost: number;
  /** Rounds in which the router and the provider could be checked. */
  router: number;
  provider: number;
  vpn: number;
  /** Typical ping, ms; 0 if there is none. */
  routerPing: number;
  internetPing: number;
  /** Newer finders only, and only if there is one. */
  providerPing?: number;
  steps?: Steps;
  names?: Names;
  use?: Use;
}
/** What the home did with its line, by its router's counter. All but the first three are only
 * about `judged` seconds, so if that is 0, they aren't known; usage.go says more.
 * [known s, MB down, MB up, judged s, busy s, slow pings, those while busy, those while quiet] */
export type Use = number[];
/** A speed test by the finder: Mbps, ms and bytes. */
export interface SpeedTest {
  at: number;
  down: number;
  up: number;
  ping: number;
  jitter: number;
  /** Ping during each transfer, if any got through. */
  downPing?: number;
  upPing?: number;
  data: number;
  /** What else the home was doing. */
  home: "quiet" | "busy" | "unknown";
  /** Under 80% of usual. It only counts if the one 10 minutes later, with `again`, is low too. */
  low?: boolean;
  again?: boolean;
  /** Done because an outage had ended. */
  after?: boolean;
  crowded?: boolean;
  /** Someone at home asked for it, so it doesn't count for what is usual. */
  asked?: boolean;
  /** How the computer was connected. Older finders don't say, which is the same as unknown. */
  how?: "cable" | "wifi" | "unknown";
  /** Mbps of the computer's network port. */
  port?: number;
  /** The traffic went through a VPN, which has a speed of its own. */
  vpn?: boolean;
}
export interface Found {
  /** Of the finder, so its next file adds to this one. */
  id: string;
  /** When the file was written. */
  made: number;
  /** Both oldest first. */
  outages: Outage[];
  hours: Hour[];
  /** Newer finders that test the speed, oldest first. Left out if there are none. */
  tests?: SpeedTest[];
}

/** 90 days of results take well under 1 MB. */
export const MAX_FINDER_FILE = 5_000_000;
const MAX_OUTAGES = 2000;
const MAX_HOURS = 24 * 91;
const MAX_TESTS = 2 * MAX_HOURS; // each may be done twice
const HOUR = 3_600_000;

const FAULTS: Record<Fault, string> = {
  home: "At home: this computer's Wi-Fi or cable, or the router",
  line: "Modem, line or provider",
  outside: "After your router",
  beyond: "Provider's network or beyond",
  unclear: "Unclear: your router doesn't answer pings",
  dns: "Name lookups (DNS)",
  site: "The site you're watching",
  ipv4: "IPv4 only: IPv6 still worked",
  ipv6: "IPv6 only: IPv4 still worked",
};
export const faultText = (o: Outage) =>
  o.offline ? "At home: the computer had no network" : o.fault === "outside" && o.vpn ? "After your router, perhaps the VPN" : o.fault === "unclear" && o.vpn ? "Unclear, perhaps the VPN" : FAULTS[o.fault];

export type Side = "home" | "provider" | "other";
export const SIDES: { side: Side; name: string }[] = [
  { side: "home", name: "At home" }, { side: "provider", name: "Line or provider" }, { side: "other", name: "Other" },
];
/** Whose side it was on. It counts for the provider only if the router was shown to work. */
export const sideOf = (o: Outage): Side =>
  o.fault === "home" ? "home" : o.fault === "line" || o.fault === "beyond" || (o.fault === "outside" && !o.vpn) ? "provider" : "other";

/** Without those of IPv6 alone, in which programs go on over IPv4. They can last for months. */
export const realOutages = (os: Outage[]) => os.filter((o) => o.fault !== "ipv6");

const num = (v: unknown, max = 8.64e15): v is number => typeof v === "number" && v >= 0 && v <= max && !Object.is(v, -0); // -0 is never written, so it is damage

const goodSteps = (s: unknown): s is Steps =>
  Array.isArray(s) && s.length === 3 && s.every((c) => Array.isArray(c) && c.length === 3 && c.every((n) => num(n, 1e5) && Number.isInteger(n)) && c[1] + c[2] <= c[0]);

const goodTimes = (s: unknown): s is number[] => {
  if (!Array.isArray(s) || s.length !== 4 || !s.every((v) => num(v, 1e5))) return false;
  const [asked, failed, typical, slow] = s as [number, number, number, number];
  return Number.isInteger(asked) && Number.isInteger(failed) && failed <= asked && typical <= slow;
};
const goodNames = (n: unknown): n is Names => {
  const { skipped = 0, services } = (n ?? {}) as Partial<Record<keyof Names, unknown>>;
  return num(skipped, 1e5) && Number.isInteger(skipped) && Array.isArray(services) && services.length === 4 && services.every(goodTimes);
};

const goodUse = (u: unknown): u is Use => {
  if (!Array.isArray(u) || u.length !== 8 || !u.every((v) => num(v, 1e9))) return false;
  const [known, , , judged, busy, slow, slowBusy, slowQuiet] = u as [number, number, number, number, number, number, number, number];
  const near = 1; // each is rounded, more than once
  return known > 0 && known <= 7200 && judged <= known + near && busy <= judged + near && slow <= 1e5 && slowBusy + slowQuiet <= slow;
};

function cleanTest(from: unknown): SpeedTest[] {
  const t = from as Partial<Record<keyof SpeedTest, unknown>> | null;
  if (!num(t?.at) || t.at === 0 || !num(t.down, 1e6) || !num(t.up, 1e6) || !t.down || !t.up || !num(t.ping, 1e5) || !num(t.jitter, 1e5) || !num(t.data, 1e15)) return [];
  const { at, down, up, ping, jitter, data } = t as SpeedTest;
  const some = (key: "downPing" | "upPing" | "port", max: number) => (num(t[key], max) && t[key] > 0 ? { [key]: t[key] } : {});
  const home = t.home === "quiet" || t.home === "busy" ? t.home : "unknown";
  return [{ at, down, up, ping, jitter, ...some("downPing", 1e5), ...some("upPing", 1e5), data, home, ...(t.low === true && { low: true }), ...(t.again === true && { again: true }), ...(t.after === true && { after: true }), ...(t.crowded === true && { crowded: true }), ...(t.asked === true && { asked: true }), ...((t.how === "cable" || t.how === "wifi" || t.how === "unknown") && { how: t.how }), ...some("port", 1e6), ...(t.vpn === true && { vpn: true }) }];
}

/** Files and storage can hold anything, so only what makes sense is copied. */
function clean(from: unknown): Found | null {
  const f = from as Partial<Record<keyof Found, unknown>> | null;
  if (typeof f?.id !== "string" || !/^[\w-]{1,64}$/.test(f.id) || !num(f.made) || !Array.isArray(f.outages) || !Array.isArray(f.hours)) return null;
  const outages = (f.outages as Outage[]).flatMap((o) =>
    num(o?.start) && num(o.end) && o.end >= o.start && typeof o.fault === "string" && Object.hasOwn(FAULTS, o.fault)
      ? [{ start: o.start, end: o.end, fault: o.fault, ...(o.offline === true && { offline: true }), ...(o.vpn === true && { vpn: true }), ...((o.elsewhere === "yes" || o.elsewhere === "no") && { elsewhere: o.elsewhere }) }] : []);
  const hours = (f.hours as Hour[]).flatMap((h) => {
    if (!num(h?.at) || !num(h.watched, 2 * HOUR) || !num(h.rounds, 1e5) || h.rounds < 1) return [];
    if (![h.lost, h.router, h.provider, h.vpn].every((n) => num(n, h.rounds)) || ![h.routerPing, h.internetPing].every((n) => num(n, 1e5))) return [];
    const { at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing } = h;
    return [{ at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing, ...(num(h.providerPing, 1e5) && h.providerPing > 0 && { providerPing: h.providerPing }), ...(goodSteps(h.steps) && { steps: h.steps.map((s) => [...s]) }),
      ...(goodNames(h.names) && { names: { ...(h.names.skipped && { skipped: h.names.skipped }), services: h.names.services.map((s) => [...s]) } }), ...(goodUse(h.use) && { use: [...h.use] }) }];
  });
  return trim({ id: f.id, made: f.made, outages, hours, tests: Array.isArray(f.tests) ? f.tests.flatMap(cleanTest) : [] });
}

/** The pings, the lookups, the visits to the site and the checks of IPv6 can find a fault at the same moment. */
const checkOf = (o: Outage) => (o.fault === "dns" || o.fault === "site" || o.fault === "ipv6" ? o.fault : "");
const outageKey = (o: Outage) => `${o.start}${checkOf(o)}`;
/** Of two with the same key, the later one stays. */
const join = <T>(key: (x: T) => number | string, ...lists: T[][]) => [...new Map(lists.flat().map((x) => [key(x), x])).values()];
function trim({ tests: all = [], ...f }: Found): Found {
  const tests = join((t) => t.at, all).toSorted((a, b) => a.at - b.at).slice(-MAX_TESTS);
  return {
    ...f,
    ...(tests.length && { tests }),
    outages: join(outageKey, f.outages).toSorted((a, b) => a.start - b.start || checkOf(a).localeCompare(checkOf(b))).slice(-MAX_OUTAGES),
    hours: join((h) => h.at, f.hours).toSorted((a, b) => a.at - b.at).slice(-MAX_HOURS),
  };
}

/** Null if it isn't one of the finder's files. */
export function readFinderFile(text: string): Found | null {
  try {
    const f = JSON.parse(text) as { app?: unknown; version?: unknown } | null;
    const found = f?.app === "speedtest-finder" && f.version === 1 ? clean(f) : null;
    return found?.hours.length ? found : null;
  } catch {
    return null;
  }
}

/** The same for a file that someone picked. Windows PowerShell saves what `finder export -o -`
 * prints as UTF-16, whose first two bytes can't be read as anything else. */
export async function openFinderFile(file: Blob): Promise<Found | null> {
  if (file.size > MAX_FINDER_FILE) return null;
  const text = await file.text();
  return readFinderFile(text.startsWith("\ufffd\ufffd") ? new TextDecoder("utf-16le").decode(await file.arrayBuffer()) : text);
}

/** Adds a file to what is here. Where they overlap, the newer one knows more. */
export function merge(have: Found | null, file: Found): Found {
  if (have?.id !== file.id) return file;
  const [older, newer] = have.made <= file.made ? [have, file] : [file, have];
  return trim({ id: file.id, made: newer.made, outages: join(outageKey, older.outages, newer.outages), hours: join((h) => h.at, older.hours, newer.hours), tests: [...(older.tests ?? []), ...(newer.tests ?? [])] });
}

/** What happened in the last `days`, or ever if 0. Dates after `now` stay, as the
 * finder's clock may have been set back, unless there is an `end`. */
export function since(f: Found, days: number, now: number, end = Infinity): Found {
  if (!days) return f;
  const from = now - days * 24 * HOUR;
  return { ...f, outages: f.outages.filter((o) => o.end > from && o.start <= end), hours: f.hours.filter((h) => h.at + HOUR > from && h.at <= end), ...(f.tests && { tests: f.tests.filter((t) => t.at > from && t.at <= end) }) };
}

/** The outages in the time that was watched. Once the hours are full, the oldest ones go,
 * and outages from back then can still be here. */
export const covered = (f: Found): Outage[] =>
  f.hours.length < MAX_HOURS ? f.outages : f.outages.filter((o) => o.end > f.hours[0]!.at);

/** Where the numbers don't tell all, as only so much is kept. */
export function keptText(f: Found): string {
  const [first, oldest] = [f.hours[0], f.outages[0]];
  if (!first || !oldest) return "";
  const early = f.outages.length - covered(f).length;
  if (early) return `${early} of these outages ${early === 1 ? "is" : "are"} older than the hours that are kept here, so the time watched doesn't include ${early === 1 ? "it" : "them"}.`;
  return f.outages.length >= MAX_OUTAGES && oldest.start > first.at
    ? `Only the latest ${MAX_OUTAGES} outages are kept here. There may have been more before ${dateTime(oldest.start)}.` : "";
}

const total = (os: Outage[]) => os.reduce((t, o) => t + o.end - o.start, 0);
const count = (n: number, what = "outage") => `${n} ${what}${n === 1 ? "" : "s"}`;

export function foundText(f: Found): string {
  const watched = f.hours.reduce((t, h) => t + h.watched, 0);
  if (!watched) return "Nothing was watched in this period.";
  const outages = realOutages(f.outages);
  const six = f.outages.filter((o) => o.fault === "ipv6");
  const note = six.length ? ` IPv6 failed ${count(six.length, "time")} while IPv4 worked, for ${lasted(total(six))} in total. Sites may open slowly then.` : "";
  if (!outages.length) return `Watched for ${lasted(watched)}: no outages.${note}`;
  const sides = SIDES.flatMap(({ side, name }) => {
    const n = outages.filter((o) => sideOf(o) === side).length;
    return n ? [`${n} ${side === "home" ? name.toLowerCase() : side === "provider" ? "from the line or provider" : "other"}`] : [];
  });
  return `Watched for ${lasted(watched)}: ${count(outages.length)}, ${lasted(total(outages))} in total. ${sides.join(", ")}.${note}`;
}

/** Typical pings, and what the finder couldn't check. */
export function detailText(f: Found): string {
  const sum = (key: "rounds" | "lost" | "router" | "provider" | "vpn") => f.hours.reduce((t, h) => t + h[key], 0);
  const typical = (key: "routerPing" | "internetPing" | "providerPing") => median(f.hours.flatMap((h) => h[key] || []));
  const rounds = sum("rounds");
  if (!rounds) return "";
  const show = (n: number) => (n < 10 ? n.toFixed(1) : `${Math.round(n)}`);
  const [router, provider, internet] = [typical("routerPing"), typical("providerPing"), typical("internetPing")];
  const steps = [router && `${show(router)} ms to the router`, provider && `${show(provider)} ms to the provider`].filter(Boolean);
  return [
    internet && `Typical ping ${show(internet)} ms to the internet${steps.length > 1 ? ", " : steps.length ? " and " : ""}${steps.join(" and ")}, with ${((100 * sum("lost")) / rounds).toFixed(1)}% of pings lost.`,
    sum("router") < rounds / 2 && "The router didn't answer reliably, so problems at home may be listed as unclear.",
    sum("vpn") > rounds / 2
      ? "The finder's computer used a VPN, which hides the provider."
      : sum("provider") < rounds / 2 && "The provider's first step didn't answer reliably, so problems there are listed as after your router.",
  ].filter(Boolean).join(" ");
}

export type Place = "home" | "line" | "beyond" | "inside" | "after" | "unclear";
const PLACES: Record<Place, string> = {
  home: "at home", line: "on the line to the provider", after: "after the router", inside: "at home or on the line", beyond: "in the provider's network or beyond", unclear: "unclear where",
};
export const placeText = (p: Place) => PLACES[p];
export const placeSide = (p: Place, vpn: boolean): Side =>
  p === "home" ? "home" : p === "line" || p === "beyond" || (p === "after" && !vpn) ? "provider" : "other";

/** The finder places these the same way; server/cmd/finder/place.go says why. */
export type Kind = "loss" | "lag";
const WORTH: Record<Kind, number> = { loss: 0.01, lag: 0.05 };
const MIN_PINGS = 300;
function rate(s: Steps, step: number, kind: Kind): number {
  const [sent = 0, lost = 0, slow = 0] = s[step]!;
  return kind === "loss" ? (sent ? lost / sent : 0) : sent > lost ? slow / (sent - lost) : 0;
}
/** Whether the router and the provider can be used as evidence. */
function judges(hours: Steps[], kind: Kind): boolean[] {
  const calm = hours.filter((s) => s[2]![0]! >= MIN_PINGS && rate(s, 2, kind) < WORTH[kind] / 2);
  const sum = [0, 1, 2].map((i) => [0, 1, 2].map((j) => calm.reduce((t, s) => t + s[i]![j]!, 0)));
  return [0, 1].map((i) => rate(sum, i, kind) - rate(sum, 2, kind) < WORTH[kind] / 2);
}
function placeOf(s: Steps, kind: Kind, judge: boolean[]): Place | null {
  const all = rate(s, 2, kind);
  if (s[2]![0]! < MIN_PINGS || all < WORTH[kind]) return null;
  // One that never answered proves nothing: not even that it wasn't slow.
  const [byRouter, byProvider] = [0, 1].map((i) => judge[i] && s[i]![1]! < s[i]![0]! && s[i]![0]! >= Math.floor(s[2]![0]! / 2) && rate(s, i, kind) <= all * 1.5 + WORTH[kind]);
  const provider = byProvider ? Math.min(rate(s, 1, kind), all) : all;
  const router = Math.min(rate(s, 0, kind), provider);
  const enough = (all * 2) / 3 - 1e-9; // shares are rarely exact
  if (!byRouter && !byProvider) return "unclear";
  if (!byRouter && provider >= enough) return "inside";
  if (byRouter && router >= enough) return "home";
  if (all - provider >= enough) return "beyond";
  if (byRouter && provider - router >= enough) return byProvider ? "line" : "after";
  return "unclear";
}
/** Where each hour's pings got lost or slow; null where that isn't worth a word. */
export function places(hours: Steps[], kind: Kind): (Place | null)[] {
  const judge = judges(hours, kind);
  return hours.map((s) => placeOf(s, kind, judge));
}

export interface Trouble { at: number; place: Place; side: Side; /** Of the pings, 0 to 1. */ share: number }
const measured = (f: Found) => f.hours.filter((h) => (h.steps?.[2]![0] ?? 0) >= MIN_PINGS);
/** Hours with much loss or lag. `all` is everything known, which shows which steps to trust. */
export function troubles(f: Found, kind: Kind, all = f): Trouble[] {
  const mine = new Set(f.hours.map((h) => h.at)); // `all` may go on after the period, too
  const hours = measured(all);
  const where = places(hours.map((h) => h.steps!), kind);
  return hours.flatMap((h, i) => {
    const place = where[i];
    return place && mine.has(h.at) ? [{ at: h.at, place, side: placeSide(place, h.vpn > h.rounds / 2), share: rate(h.steps!, 2, kind) }] : [];
  });
}

const WHAT: Record<Kind, string> = { loss: "at least 1% of pings got lost", lag: "at least 5% of pings took 60 ms longer than usual" };
const MAYBE_OWN = "Slow pings on the line often come from big downloads or uploads at home, not from the provider.";

/** One line each. None if the finder is too old to tell. */
export function troubleText(f: Found, all = f): string[] {
  const total = measured(f).length;
  if (!total) return [];
  const out = (["loss", "lag"] as const).map((kind) => {
    const bad = troubles(f, kind, all);
    if (!bad.length) return `In none of ${count(total, "hour")} ${WHAT[kind]}.`;
    const where = (Object.keys(PLACES) as Place[]).flatMap((p) => {
      const n = bad.filter((t) => t.place === p).length;
      return n ? [`${n} ${PLACES[p]}`] : [];
    });
    // The same rule of two thirds, and more than one day, before naming a time.
    const part = PARTS.find((p) => {
      const those = bad.filter((t) => partOf(t.at) === p);
      return those.length >= 3 && those.length * 3 >= bad.length * 2 && new Set(those.map((t) => new Date(t.at).toDateString())).size > 1;
    });
    return `In ${bad.length} of ${count(total, "hour")} ${WHAT[kind]}: ${where.join(", ")}.${part ? ` Mostly ${part.toLowerCase()}.` : ""}`;
  });
  // Where the router's counter told what the home used, useText says it better.
  if (slowUse(f, all).unknown && troubles(f, "lag", all).some((t) => t.place === "line" || t.place === "after" || t.place === "inside")) out.push(MAYBE_OWN);
  return out;
}

/** As the finder writes MB. */
function dataText(mb: number): string {
  if (mb >= 1e6) return `${(mb / 1e6).toFixed(1)} TB`;
  if (mb >= 1e4) return `${(mb / 1e3).toFixed(0)} GB`;
  return mb >= 1e3 ? `${(mb / 1e3).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

/** What the home was doing in the hours with slow pings, but for those with the trouble
 * between the finder's computer and the router. `all` is as in `troubles`. */
export function slowUse(f: Found, all: Found): { busy: number; quiet: number; known: number; unknown: number; onLine: boolean } {
  const s = { busy: 0, quiet: 0, known: 0, unknown: 0, onLine: true };
  const use = new Map(f.hours.map((h) => [h.at, h]));
  for (const t of troubles(f, "lag", all)) {
    if (t.place === "home") continue;
    const h = use.get(t.at)!;
    const [, , , judged = 0, , slow = 0, slowBusy = 0, slowQuiet = 0] = h.use ?? [];
    if (judged * 1000 < 0.8 * h.watched || slow === 0 || slow < 0.8 * h.steps![2]![2]!) {
      s.unknown++;
      continue;
    }
    s.known++;
    // Two thirds, as for placing them. What is in between is neither.
    if (slowBusy * 3 >= slow * 2) s.busy++;
    else if (slowQuiet * 3 >= slow * 2) {
      s.quiet++;
      s.onLine &&= t.place === "line" || t.place === "after";
    }
  }
  return s;
}
const slowHours = (n: number) => `${n} slow ${n === 1 ? "hour" : "hours"}`;

/** What the home used, and if that explains the slow hours. usage.go says the same. */
export function useText(f: Found, all = f): string[] {
  const sum = (i: number) => f.hours.reduce((t, h) => t + (h.use?.[i] ?? 0), 0);
  const known = sum(0);
  if (!known) return [];
  const watched = f.hours.reduce((t, h) => t + h.watched, 0) / 1000;
  const share = Math.min(100, Math.floor((100 * known) / Math.max(1, watched)));
  const s = slowUse(f, all);
  return [
    `Your router counted ${dataText(sum(1))} received and ${dataText(sum(2))} sent, in ${share}% of the time watched and without the finder's own speed tests.`,
    s.known && s.busy && `In ${s.busy} of ${slowHours(s.known)} your home was using most of the line.`,
    s.known && s.quiet && `In ${s.quiet} of ${slowHours(s.known)} ${s.onLine ? "the line" : "the connection"} was slow while your home was quiet.`,
    s.known && s.unknown && `For ${s.unknown} more, it isn't known what your home was using.`,
  ].filter((x) => typeof x === "string");
}

/** The same for the provider, who needs to hear both. */
export function providerUse(f: Found, all = f): string {
  const s = slowUse(f, all);
  if (!s.quiet) return "";
  return [
    `In ${s.quiet} of ${slowHours(s.known)}, ${s.onLine ? "the line" : "the connection"} was slow while the home used at most 5% of its speed.`,
    s.busy && `In ${s.busy}, the home was using more than half of it.`,
    s.unknown && `For ${s.unknown} more, the use isn't known.`,
    "The home router counted the traffic.",
  ].filter(Boolean).join(" ");
}

const mbps = (n: number) => `${speed(n)} Mbps`;
/** The ones that were low twice in a row, 10 minutes apart. */
export const lowTests = (f: Found) => (f.tests ?? []).filter((t) => t.low && t.again);
/** Whether a speed is about what the computer's own port can do. The finder judges it the same way. */
export const fillsPort = (t: SpeedTest, mbps: number) => !!t.port && mbps >= 0.8 * t.port;
/** Those that the finder did by itself. People tend to ask for one when something feels slow. */
export const plannedTests = (f: Found) => (f.tests ?? []).filter((t) => !t.asked);
const isFair = (t: SpeedTest) => t.how !== "wifi" && !t.vpn;
/** For the provider: without those over Wi-Fi or through a VPN, which can be slower than the line.
 * If there are no others, `unfair` says so. */
export function fairTests(f: Found): { found: Found; unfair: boolean } {
  const tests = plannedTests(f);
  const unfair = tests.length > 0 && !tests.some(isFair);
  return { found: unfair ? f : { ...f, tests: (f.tests ?? []).filter((t) => t.asked || isFair(t)) }, unfair };
}
/** The same in words. */
export function providerTests(f: Found): string {
  const { found, unfair } = fairTests(f);
  const vpn = plannedTests(f).filter((t) => t.vpn).length;
  const wifi = plannedTests(f).filter((t) => t.how === "wifi" && !t.vpn).length;
  const where = [wifi && "over Wi-Fi at home", vpn && "through a VPN"].filter(Boolean).join(" or ");
  const left = (n: number, how: string) => !unfair && n > 0 && `${count(n, "more test")} ran ${how} and ${n === 1 ? "is" : "are"} left out here.`;
  return [
    testsText(found),
    unfair && `All of them ran ${where}, which may have been the limit, so they aren't compared with the plan.`,
    left(wifi, "over Wi-Fi at home"),
    left(vpn, "through a VPN"),
  ].filter(Boolean).join(" ");
}
/** What at home may be the reason for low tests, where something is known to fit. */
function homeReason(low: SpeedTest[], usual: { down: number; up: number }): string {
  const vpn = low.filter((t) => t.vpn).length;
  const wifi = low.filter((t) => t.how === "wifi" && !t.vpn).length;
  const port = low.filter((t) => {
    const slow = [t.down < 0.8 * usual.down && t.down, t.up < 0.8 * usual.up && t.up].filter((x) => x !== false);
    return isFair(t) && slow.length > 0 && slow.every((x) => fillsPort(t, x));
  }).length;
  const which = (n: number) => (n < low.length ? `${n} of them ${n === 1 ? "was" : "were"}` : n === 1 ? "It was" : "They were");
  return [
    vpn && `${which(vpn)} through a VPN, which may be the reason.`,
    wifi && `${which(wifi)} over Wi-Fi, which may be the reason.`,
    port && `${which(port)} about as fast as the computer's network port, which may be the reason.`,
  ].filter(Boolean).join(" ");
}
/** The finder's own speed tests in words. */
export function testsText(f: Found): string {
  const tests = plannedTests(f);
  const last = tests.at(-1);
  const asked = (f.tests ?? []).length - tests.length;
  const more = asked ? `Someone at home asked for ${count(asked, tests.length ? "more test" : "speed test")}, which ${asked === 1 ? "doesn't" : "don't"} count as usual.` : "";
  if (!tests.length) return more;
  // What is typical is about the line, unless all of them went through a VPN.
  const direct = tests.filter((t) => !t.vpn);
  const vpn = direct.length ? tests.length - direct.length : 0;
  const usual = (key: "down" | "up" | "ping") => median((vpn ? direct : tests).map((t) => t[key]));
  const low = lowTests(f).length;
  // As the finder does it: it takes more than five tests to know what is usual.
  const after = tests.length > 5 ? tests.filter((t) => t.after && !t.again).length : 0;
  const slow = lowTests(f).filter((t) => t.after).length;
  return [
    `The finder ran ${count(tests.length, "speed test")}. Typically ${mbps(usual("down"))} down, ${mbps(usual("up"))} up and a ping of ${briefly(usual("ping"))} ms.`,
    vpn && `Of these, ${vpn} went through a VPN, which can be slower than the line and isn't part of what is typical.`,
    low && `${low === 1 ? "Once" : `${low} times`} the speed was under 80% of usual, and still was 10 minutes later.`,
    homeReason(lowTests(f), { down: usual("down"), up: usual("up") }),
    after && `After outages it tested ${count(after, "time")}, ${slow ? `and ${slow} of them ${slow === 1 ? "was" : "were"} low like that` : "and the speed was never low twice in a row"}.`,
    last && fillsPort(last, Math.max(last.down, last.up)) && `The computer's network port runs at ${last.port} Mbps, so the line may be faster than that.`,
    more,
  ].filter(Boolean).join(" ");
}
/** What may explain a test's speed. */
export const testNote = (t: SpeedTest): string => [
  t.low ? (t.again ? "Low, for the second time" : "Low") : t.again ? "Not low any more" : "",
  { quiet: "Home was quiet", busy: "Home was using the line", unknown: "Home use unknown" }[t.home],
  t.crowded && "Others were testing",
  t.after && "After an outage",
  t.asked && "Someone at home asked for it",
  t.vpn && "Through a VPN",
  t.how === "wifi" && "Over Wi-Fi",
  fillsPort(t, Math.max(t.down, t.up)) && `About as fast as the computer's port, ${t.port} Mbps`,
].filter(Boolean).join(". ");

const SERVICES = ["Cloudflare", "Google", "Quad9"];
const SLOWER_BY = 30; // ms that can be felt
const ADVICE_AFTER = 24; // hours compared
/** As the finder does it: the upper one of two in the middle. */
const middle = (v: number[]) => v.toSorted((a, b) => a - b)[v.length >> 1] ?? 0;
const briefly = (n: number) => (n < 10 ? (Math.round(n * 10) / 10).toFixed(1) : `${Math.round(n)}`);

/** Compares the name services in words. server/cmd/finder/names.go says the same. */
export function namesText(f: Found): string[] {
  const { text, advice } = speedText(f.hours);
  const failed = f.outages.filter((o) => o.fault === "dns" && o.elsewhere);
  const helped = failed.filter((o) => o.elsewhere === "yes").length;
  return [
    text,
    helped ? `When name lookups failed, a public service still answered in ${helped} of ${count(failed.length, "case")}. Changing the name service in the router's settings would have helped then.`
      : failed.length ? "When name lookups failed, the public services didn't answer either, so changing the name service wouldn't have helped." : "",
    advice || helped ? "Changing the name service isn't free: ad blockers, parental controls and company networks often work through the usual one." : "",
  ].filter(Boolean);
}

function speedText(all: Hour[]): { text: string; advice?: boolean } {
  const hours = all.flatMap((h) => h.names ?? []);
  const sum = (i: number, j: number) => hours.reduce((t, h) => t + h.services[i]![j]!, 0);
  const answered = (h: Names, i: number) => h.services[i]![0]! > h.services[i]![1]!;
  const usually = (i: number, j: number) => middle(hours.filter((h) => answered(h, i)).map((h) => h.services[i]![j]!));
  if (hours.reduce((t, h) => t + (h.skipped ?? 0), 0) * 3 > sum(0, 0)) // three names each time
    return { text: "The speed of name lookups can't be compared: this computer used a VPN, which often has a name service of its own." };
  if (!hours.some((h) => answered(h, 0))) return { text: "" }; // if it is dead, that is an outage
  const [best] = [1, 2, 3].filter((i) => sum(i, 0) && sum(i, 1) * 2 <= sum(i, 0)).sort((a, b) => usually(a, 2) - usually(b, 2));
  const start = `Looking up website names usually takes ${briefly(usually(0, 2))} ms at your usual service`;
  if (!best) // while one wasn't asked yet, it is too early to say that they are all blocked
    return { text: [1, 2, 3].every((i) => sum(i, 0)) ? `${start}. That can't be compared: the public services don't answer name lookups here, perhaps because they are blocked.` : "" };
  const name = SERVICES[best - 1]!;
  const text = `${start} and ${briefly(usually(best, 2))} ms at ${name}. One in ten takes longer than ${briefly(usually(0, 3))} ms at your usual service and ${briefly(usually(best, 3))} ms at ${name}.`;
  const compared = hours.filter((h) => answered(h, 0) && answered(h, best));
  const slower = compared.filter((h) => h.services[0]![2]! - h.services[best]![2]! >= SLOWER_BY).length;
  return compared.length >= ADVICE_AFTER && slower * 2 > compared.length
    ? { text: `${text} A faster one can make pages start sooner. You can change it in the router's settings.`, advice: true } : { text };
}

/** For the report: loss and lag after the home router. */
export function providerTroubles(f: Found, all = f): string {
  const total = measured(f).length;
  const use = slowUse(f, all);
  const maybeOwn = use.unknown > 0 || use.known > use.quiet; // not if the home was quiet each time
  return (["loss", "lag"] as const).flatMap((kind) => {
    const n = troubles(f, kind, all).filter((t) => t.side === "provider").length;
    if (!n) return [];
    return [`In ${n} of ${count(total, "hour")}, ${WHAT[kind]} after the home router.${kind === "lag" && maybeOwn ? " Heavy use at home can cause this too." : ""}`];
  }).join(" ");
}

/** For the report: outages the provider can't blame on this home. */
export function providerOutages(f: Found): { text: string; longest: Outage[] } | null {
  const theirs = covered(f).filter((o) => sideOf(o) === "provider");
  const watched = f.hours.reduce((t, h) => t + h.watched, 0);
  if (!watched) return null;
  // These may have been the provider's too, so the report can't say that there were none.
  const unplaced = covered(f).filter((o) => o.fault === "unclear" || (o.fault === "outside" && o.vpn));
  const start = `A program on a computer at home checked the connection every 2 seconds for ${lasted(watched)}`;
  const text = theirs.length
    ? `${start}. It found ${count(theirs.length)}, ${lasted(total(theirs))} in total, in which the home router still answered but the internet didn't.${unplaced.length ? ` For ${unplaced.length} more, ${lasted(total(unplaced))} in total, it couldn't tell where the problem was.` : ""}`
    : unplaced.length
      ? `${start}. It found no outages that were surely beyond the home router, but for ${count(unplaced.length)}, ${lasted(total(unplaced))} in total, it couldn't tell where the problem was.`
      : `${start} and found no outages beyond the home router.`;
  return { text, longest: theirs.toSorted((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 5) };
}

const KEY = "speedtest.finder";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Hours are saved and backed up as plain lists, a third of the size. Name lookups and the
 * home's use have lists of their own beside them, which older pages skip. */
export const packFound = (f: Found) => ({
  ...f, ...(f.hours.some((h) => h.use) && { use: f.hours.map((h) => h.use ?? 0) }), ...(f.hours.some((h) => h.names) && { names: f.hours.map((h) => (h.names ? [h.names.skipped ?? 0, ...h.names.services.flat()] : 0)) }), hours: f.hours.map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing, ...(h.steps || h.providerPing ? [h.providerPing ?? 0, ...(h.steps ?? []).flat()] : [])]),
});
const unpackNames = (n: unknown) =>
  Array.isArray(n) && n.length === 17 ? { skipped: n[0], services: [1, 5, 9, 13].map((i) => n.slice(i, i + 4)) } : undefined;
export function unpackFound(from: unknown): Found | null {
  const s = from as { hours?: unknown; names?: unknown; use?: unknown } | null | undefined;
  const use: unknown[] = Array.isArray(s?.use) ? s.use : [];
  const names: unknown[] = Array.isArray(s?.names) ? s.names : [];
  if (!Array.isArray(s?.hours)) return null;
  const hours = (s.hours as unknown[]).flatMap((h, i) => {
    if (!Array.isArray(h)) return [];
    const [at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing, providerPing, ...s] = h as unknown[];
    return [{ at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing, providerPing, steps: [s.slice(0, 3), s.slice(3, 6), s.slice(6)], names: unpackNames(names[i]), use: use[i] }];
  });
  return clean({ ...s, hours });
}

export function loadFound(store: Store): Found | null {
  try {
    return unpackFound(JSON.parse(store.getItem(KEY) ?? "null"));
  } catch {
    return null;
  }
}
export function saveFound(store: Store, f: Found | null): void {
  if (!f) return store.removeItem(KEY);
  store.setItem(KEY, JSON.stringify(packFound(f)));
}
