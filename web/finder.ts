import { median } from "../engine/stats.ts";
import { lasted } from "./drops.ts";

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
}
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

/** Files and storage can hold anything, so only what makes sense is copied. */
function clean(from: unknown): Found | null {
  const f = from as Partial<Record<keyof Found, unknown>> | null;
  if (typeof f?.id !== "string" || !/^[\w-]{1,64}$/.test(f.id) || !num(f.made) || !Array.isArray(f.outages) || !Array.isArray(f.hours)) return null;
  const outages = (f.outages as Outage[]).flatMap((o) =>
    num(o?.start) && num(o.end) && o.end >= o.start && Object.hasOwn(FAULTS, o.fault)
      ? [{ start: o.start, end: o.end, fault: o.fault, ...(o.offline === true && { offline: true }), ...(o.vpn === true && { vpn: true }) }] : []);
  const hours = (f.hours as Hour[]).flatMap((h) => {
    if (!num(h?.at) || !num(h.watched, 2 * HOUR) || !num(h.rounds, 1e5) || h.rounds < 1) return [];
    if (![h.lost, h.router, h.provider, h.vpn].every((n) => num(n, h.rounds)) || ![h.routerPing, h.internetPing].every((n) => num(n, 1e5))) return [];
    const { at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing } = h;
    return [{ at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing }];
  });
  return trim({ id: f.id, made: f.made, outages, hours });
}

function trim(f: Found): Found {
  return {
    ...f,
    outages: f.outages.toSorted((a, b) => a.start - b.start).slice(-MAX_OUTAGES),
    hours: f.hours.toSorted((a, b) => a.at - b.at).slice(-MAX_HOURS),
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
  const join = <T>(key: (x: T) => number, a: T[], b: T[]) => [...new Map([...a, ...b].map((x) => [key(x), x])).values()];
  return trim({ id: file.id, made: newer.made, outages: join((o) => o.start, older.outages, newer.outages), hours: join((h) => h.at, older.hours, newer.hours) });
}

/** What happened in the last `days`, or ever if 0. */
export function since(f: Found, days: number, now: number): Found {
  if (!days) return f;
  const from = now - days * 24 * HOUR;
  return { ...f, outages: f.outages.filter((o) => o.end > from), hours: f.hours.filter((h) => h.at + HOUR > from) };
}

const total = (os: Outage[]) => os.reduce((t, o) => t + o.end - o.start, 0);
const count = (n: number) => `${n} ${n === 1 ? "outage" : "outages"}`;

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
  const typical = (key: "routerPing" | "internetPing") => median(f.hours.flatMap((h) => h[key] || []));
  const rounds = sum("rounds");
  if (!rounds) return "";
  const [router, internet] = [typical("routerPing"), typical("internetPing")];
  const show = (n: number) => (n < 10 ? n.toFixed(1) : `${Math.round(n)}`);
  return [
    internet && `Typical ping ${show(internet)} ms to the internet${router ? ` and ${show(router)} ms to the router` : ""}, with ${((100 * sum("lost")) / rounds).toFixed(1)}% of pings lost.`,
    sum("router") < rounds / 2 && "The router didn't answer reliably, so problems at home may be listed as unclear.",
    sum("vpn") > rounds / 2
      ? "The finder's computer used a VPN, which hides the provider."
      : sum("provider") < rounds / 2 && "The provider's first step didn't answer reliably, so problems there are listed as after your router.",
  ].filter(Boolean).join(" ");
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

/** Hours are saved as plain lists, a third of the size. */
export function loadFound(store: Store): Found | null {
  try {
    const s = JSON.parse(store.getItem(KEY) ?? "null") as { hours?: unknown } | null;
    if (!Array.isArray(s?.hours)) return null;
    const hours = (s.hours as unknown[]).flatMap((h) => {
      if (!Array.isArray(h)) return [];
      const [at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing] = h as unknown[];
      return [{ at, watched, rounds, lost, router, provider, vpn, routerPing, internetPing }];
    });
    return clean({ ...s, hours });
  } catch {
    return null;
  }
}
export function saveFound(store: Store, f: Found | null): void {
  if (!f) return store.removeItem(KEY);
  const hours = f.hours.map((h) => [h.at, h.watched, h.rounds, h.lost, h.router, h.provider, h.vpn, h.routerPing, h.internetPing]);
  store.setItem(KEY, JSON.stringify({ ...f, hours }));
}
