import { median } from "../engine/stats.ts";
import { lasted } from "./drops.ts";
import { PARTS, partOf } from "./hours.ts";

/** Results of the problem finder, a program people run at home. It writes the
 * file that is read here; server/cmd/finder/store.go has the other end. */

export type Fault = "home" | "line" | "outside" | "beyond" | "unclear" | "dns" | "site";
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
}
export interface Found {
  /** Of the finder, so its next file adds to this one. */
  id: string;
  /** When the file was written. */
  made: number;
  /** Both oldest first. */
  outages: Outage[];
  hours: Hour[];
}

/** 90 days of results take well under 1 MB. */
export const MAX_FINDER_FILE = 5_000_000;
const MAX_OUTAGES = 2000;
const MAX_HOURS = 24 * 91;
const HOUR = 3_600_000;

const FAULTS: Record<Fault, string> = {
  home: "At home: this computer's Wi-Fi or cable, or the router",
  line: "Modem, line or provider",
  outside: "After your router",
  beyond: "Provider's network or beyond",
  unclear: "Unclear: your router doesn't answer pings",
  dns: "Name lookups (DNS)",
  site: "The site you're watching",
};
export const faultText = (o: Outage) =>
  o.offline ? "At home: the computer had no network" : o.fault === "outside" && o.vpn ? "After your router, perhaps the VPN" : FAULTS[o.fault];

export type Side = "home" | "provider" | "other";
export const SIDES: { side: Side; name: string }[] = [
  { side: "home", name: "At home" }, { side: "provider", name: "Line or provider" }, { side: "other", name: "Other" },
];
/** Whose side it was on. It counts for the provider only if the router was shown to work. */
export const sideOf = (o: Outage): Side =>
  o.fault === "home" ? "home" : o.fault === "line" || o.fault === "beyond" || (o.fault === "outside" && !o.vpn) ? "provider" : "other";

const num = (v: unknown, max = 8.64e15): v is number => typeof v === "number" && v >= 0 && v <= max;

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
      ...(goodNames(h.names) && { names: { ...(h.names.skipped && { skipped: h.names.skipped }), services: h.names.services.map((s) => [...s]) } }) }];
  });
  return trim({ id: f.id, made: f.made, outages, hours });
}

/** The pings, the lookups and the visits to the site can find a fault at the same moment. */
const checkOf = (o: Outage) => (o.fault === "dns" || o.fault === "site" ? o.fault : "");
const outageKey = (o: Outage) => `${o.start}${checkOf(o)}`;
/** Of two with the same key, the later one stays. */
const join = <T>(key: (x: T) => number | string, ...lists: T[][]) => [...new Map(lists.flat().map((x) => [key(x), x])).values()];
function trim(f: Found): Found {
  return {
    ...f,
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

/** Adds a file to what is here. Where they overlap, the newer one knows more. */
export function merge(have: Found | null, file: Found): Found {
  if (have?.id !== file.id) return file;
  const [older, newer] = have.made <= file.made ? [have, file] : [file, have];
  return trim({ id: file.id, made: newer.made, outages: join(outageKey, older.outages, newer.outages), hours: join((h) => h.at, older.hours, newer.hours) });
}

/** What happened in the last `days`, or ever if 0. Dates after `now` stay, as the
 * finder's clock may have been set back, unless there is an `end`. */
export function since(f: Found, days: number, now: number, end = Infinity): Found {
  if (!days) return f;
  const from = now - days * 24 * HOUR;
  return { ...f, outages: f.outages.filter((o) => o.end > from && o.start <= end), hours: f.hours.filter((h) => h.at + HOUR > from && h.at <= end) };
}

const total = (os: Outage[]) => os.reduce((t, o) => t + o.end - o.start, 0);
const count = (n: number, what = "outage") => `${n} ${what}${n === 1 ? "" : "s"}`;

export function foundText(f: Found): string {
  const watched = f.hours.reduce((t, h) => t + h.watched, 0);
  if (!watched) return "Nothing was watched in this period.";
  if (!f.outages.length) return `Watched for ${lasted(watched)}: no outages.`;
  const sides = SIDES.flatMap(({ side, name }) => {
    const n = f.outages.filter((o) => sideOf(o) === side).length;
    return n ? [`${n} ${side === "home" ? name.toLowerCase() : side === "provider" ? "from the line or provider" : "other"}`] : [];
  });
  return `Watched for ${lasted(watched)}: ${count(f.outages.length)}, ${lasted(total(f.outages))} in total. ${sides.join(", ")}.`;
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
  const from = f.hours[0]?.at ?? Infinity;
  const hours = measured(all);
  const where = places(hours.map((h) => h.steps!), kind);
  return hours.flatMap((h, i) => {
    const place = where[i];
    return place && h.at >= from ? [{ at: h.at, place, side: placeSide(place, h.vpn > h.rounds / 2), share: rate(h.steps!, 2, kind) }] : [];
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
  if (troubles(f, "lag", all).some((t) => t.place === "line" || t.place === "after" || t.place === "inside")) out.push(MAYBE_OWN);
  return out;
}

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
  return (["loss", "lag"] as const).flatMap((kind) => {
    const n = troubles(f, kind, all).filter((t) => t.side === "provider").length;
    if (!n) return [];
    return [`In ${n} of ${count(total, "hour")}, ${WHAT[kind]} after the home router.${kind === "lag" ? " Heavy use at home can cause this too." : ""}`];
  }).join(" ");
}

/** For the report: outages the provider can't blame on this home. */
export function providerOutages(f: Found): { text: string; longest: Outage[] } | null {
  const theirs = f.outages.filter((o) => sideOf(o) === "provider");
  const watched = f.hours.reduce((t, h) => t + h.watched, 0);
  if (!watched) return null;
  const text = theirs.length
    ? `A program on a computer at home checked the connection every 2 seconds for ${lasted(watched)}. It found ${count(theirs.length)}, ${lasted(total(theirs))} in total, in which the home router still answered but the internet didn't.`
    : `A program on a computer at home checked the connection every 2 seconds for ${lasted(watched)} and found no outages beyond the home router.`;
  return { text, longest: theirs.toSorted((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 5) };
}

const KEY = "speedtest.finder";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Hours are saved and backed up as plain lists, a third of the size. Name lookups have a
 * list of their own beside them, which older pages skip. */
export const packFound = (f: Found) => ({
  ...f, ...(f.hours.some((h) => h.names) && { names: f.hours.map((h) => (h.names ? [h.names.skipped ?? 0, ...h.names.services.flat()] : 0)) }), hours: f.hours.map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing, ...(h.steps || h.providerPing ? [h.providerPing ?? 0, ...(h.steps ?? []).flat()] : [])]),
});
const unpackNames = (n: unknown) =>
  Array.isArray(n) && n.length === 17 ? { skipped: n[0], services: [1, 5, 9, 13].map((i) => n.slice(i, i + 4)) } : undefined;
export function unpackFound(from: unknown): Found | null {
  const s = from as { hours?: unknown; names?: unknown } | null | undefined;
  const names: unknown[] = Array.isArray(s?.names) ? s.names : [];
  if (!Array.isArray(s?.hours)) return null;
  const hours = (s.hours as unknown[]).flatMap((h, i) => {
    if (!Array.isArray(h)) return [];
    const [at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing, providerPing, ...s] = h as unknown[];
    return [{ at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing, providerPing, steps: [s.slice(0, 3), s.slice(3, 6), s.slice(6)], names: unpackNames(names[i]) }];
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
