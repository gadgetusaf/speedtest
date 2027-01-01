import type { Fault, Found, Outage } from "./finder.ts";
import { HOME, homeFrom as fromLink, HOMES_KEY, LETTERS, readKey } from "./codes.ts";
import { MAX_FINDER_FILE, readFinderFile, sideOf } from "./finder.ts";
import { dateTime } from "./format.ts";
import { gunzip } from "./move.ts";

/** Homes whose problem finder reports to this site. What it sends is sealed with a key that
 * is only in the home's link, after the #. server/homes.go has the whole protocol. */

export { fromLink, HOMES_KEY, readKey };
export const MAX_HOMES = 50;
const MAX_NAME = 40;

type Bytes = Uint8Array<ArrayBuffer>;
const bytes = (s: string): Bytes => new TextEncoder().encode(s);
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export function fromBase64(s: string): Bytes {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

export const showKey = (key: string) => key.match(/.{1,4}/g)!.join("-");
export const toLink = (page: string, key: string) => page + HOME + key;

function rawKey(key: string): Bytes {
  let n = [...key].reduce((sum, c) => sum * 32n + BigInt(LETTERS.indexOf(c)), 0n);
  const raw = new Uint8Array(16);
  for (let i = 15; i >= 0; i--, n >>= 8n) raw[i] = Number(n & 255n);
  return raw;
}

export interface Secrets { id: string; seal: CryptoKey; remove: string; read: string }
export async function secrets(key: string): Promise<Secrets> {
  const from = await crypto.subtle.importKey("raw", rawKey(key), "HKDF", false, ["deriveBits", "deriveKey"]);
  const how = (what: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: bytes(`speedtest home 1 ${what}`) });
  const get = async (what: string, n: number) => hex(await crypto.subtle.deriveBits(how(what), from, n * 8));
  const [id, remove, read, seal] = await Promise.all([
    get("id", 16), get("delete", 32), get("read", 32),
    crypto.subtle.deriveKey(how("seal"), from, { name: "AES-GCM", length: 256 }, false, ["decrypt"]),
  ]);
  return { id, remove, read, seal };
}

export const KINDS = ["state", "results", "name"] as const;
export type Kind = (typeof KINDS)[number];
/** Fails if anything was changed, or belongs to another home, kind or version. */
export async function unseal(s: Pick<Secrets, "id" | "seal">, kind: Kind, version: number, data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.subarray(0, 12), additionalData: bytes(`speedtest home 1 ${s.id} ${kind} ${version}`) }, s.seal, data.subarray(12)));
}

/** What the finder says each minute. */
export interface HomeState {
  at: number;
  /** Outages going on. */
  open: Omit<Outage, "end">[];
  /** Of the last results that this site took: their version, and when they were made. */
  results: number;
  made: number;
  /** The date of the finder's version, such as 2027-01-31. Older and self-built ones don't say. */
  finder?: string;
}
const FAULTS: Record<Fault, true> = { home: true, line: true, outside: true, beyond: true, unclear: true, dns: true, site: true, ipv4: true, ipv6: true };
const time = (v: unknown): v is number => typeof v === "number" && v > 0 && v <= 8.64e15;
const day = (v: unknown): v is string => typeof v === "string" && /^2\d{3}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v));
const goodVersion = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** Whoever has the link could have written it, so it is read as strictly as a file. */
export function readState(data: Bytes): HomeState | null {
  try {
    const s = JSON.parse(new TextDecoder().decode(data)) as Partial<Record<keyof HomeState, unknown>> | null;
    if (!time(s?.at) || !Array.isArray(s.open) || s.open.length > 5) return null;
    const open = (s.open as Outage[]).map((o) => {
      if (!time(o?.start) || typeof o.fault !== "string" || !Object.hasOwn(FAULTS, o.fault)) throw new Error("not an outage"); // leaving it out would look fine
      return { start: o.start, fault: o.fault, ...(o.offline === true && { offline: true }), ...(o.vpn === true && { vpn: true }) };
    });
    return { at: s.at, open, results: goodVersion(s.results) ? s.results : 0, made: time(s.made) ? s.made : 0, ...(day(s.finder) && { finder: s.finder }) };
  } catch {
    return null;
  }
}
export const tidyHomeName = (s: string) => [...s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim()].slice(0, MAX_NAME).join("").trim();
export function readName(data: Bytes): string {
  try {
    const n = (JSON.parse(new TextDecoder().decode(data)) as { name?: unknown } | null)?.name;
    return typeof n === "string" ? tidyHomeName(n) : "";
  } catch {
    return "";
  }
}
export async function readResults(data: Bytes): Promise<Found | null> {
  try {
    return readFinderFile(await gunzip(data, MAX_FINDER_FILE));
  } catch {
    return null;
  }
}

/** A home as this browser keeps it. */
export interface Home {
  key: string;
  /** The name given here, only for this browser. */
  name?: string;
  /** The name from the home itself, for when the site can't be reached. */
  given?: string;
  /** The highest version seen of each, so that an old one isn't taken for news. */
  seen: Partial<Record<Kind, number>>;
  /** This browser's address for messages, if they are on. */
  push?: string;
}
export const nameOf = (h: Home) => h.name || h.given || "Home";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export function loadHomes(store: Pick<Storage, "getItem">): Home[] {
  let from: unknown;
  try {
    from = JSON.parse(store.getItem(HOMES_KEY) ?? "[]");
  } catch {
    return [];
  }
  const homes = (Array.isArray(from) ? from : []).flatMap((x: Partial<Record<keyof Home, unknown>> | null): Home[] => {
    const key = typeof x?.key === "string" ? readKey(x.key) : null;
    if (!key) return [];
    const name = (v: unknown) => (typeof v === "string" ? tidyHomeName(v) : "");
    const seen: Home["seen"] = {};
    for (const k of KINDS) {
      const v = (x!.seen as Home["seen"] | undefined)?.[k];
      if (goodVersion(v)) seen[k] = v;
    }
    return [{ key, ...(name(x!.name) && { name: name(x!.name) }), ...(name(x!.given) && { given: name(x!.given) }), seen, ...(typeof x!.push === "string" && x!.push.startsWith("https://") && { push: x!.push }) }];
  });
  return [...new Map(homes.map((h) => [h.key, h])).values()].slice(0, MAX_HOMES);
}
/** Changes what is saved now, as another tab may have changed it since. `unsaved` is what the
 * page has if its last change couldn't be saved: what is saved lacks that change. */
export function changeHomes(store: Store, edit: (homes: Home[]) => Home[], unsaved?: Home[]): Home[] {
  const next = edit(unsaved ?? loadHomes(store));
  if (next.length) store.setItem(HOMES_KEY, JSON.stringify(next));
  else store.removeItem(HOMES_KEY);
  return next;
}
export const updateHome = (homes: Home[], key: string, more: Partial<Home>): Home[] =>
  homes.map((h) => {
    if (h.key !== key) return h;
    const next = { ...h, ...more, seen: { ...h.seen } };
    for (const k of KINDS) if (more.seen?.[k]) next.seen[k] = Math.max(more.seen[k], h.seen[k] ?? 0);
    for (const k of ["name", "given", "push"] as const) if (!next[k]) delete next[k];
    return next;
  });

/** What this site says about a home, opened and checked. */
export interface View {
  heard: number;
  /** Null if the site was away itself, and can't tell. */
  silent: boolean | null;
  state: HomeState | null;
  name: string;
  results: { version: number; size: number } | null;
  /** The last silence that is over. */
  away: [number, number] | null;
  /** The site's key for messages; empty if it sends none. */
  push: string;
  /** Parts that are older than what this browser has seen, or that couldn't be opened. */
  older: Kind[];
  damaged: Kind[];
  seen: Home["seen"];
}
export type Trouble = "gone" | "unreachable" | "busy";
export class HomeError extends Error {
  readonly why: Trouble;
  constructor(why: Trouble) {
    super(why);
    this.why = why;
  }
}

/** The number and the secrets are in headers, as addresses end up in logs. */
async function ask(s: Secrets, method: string, path: string, more: { remove?: boolean; body?: string; ms?: number } = {}): Promise<Response> {
  const r = await fetch(`/api/home${path}`, {
    method, cache: "no-store", body: more.body ?? null, signal: AbortSignal.timeout(more.ms ?? 15_000),
    headers: { "X-Home": s.id, ...(more.remove ? { "X-Home-Delete": s.remove } : { "X-Home-Read": s.read }) },
  }).catch(() => null);
  // A proxy can say 404 too, in other words, and so does a site whose homes are only turned off.
  if (r?.status === 404) throw new HomeError(/^no (such home|results yet)$/.test((await r.text().catch(() => "")).trim()) ? "gone" : "unreachable");
  if (r?.status === 429) throw new HomeError("busy");
  if (!r || r.status === 403 || r.status >= 500) throw new HomeError("unreachable");
  return r;
}

export async function look(s: Secrets, seen: Home["seen"]): Promise<View> {
  const r = await ask(s, "GET", "");
  const v = (await r.json().catch(() => null)) as Record<string, any> | null;
  if (!r.ok || !time(v?.heard) || !(v.silent === null || typeof v.silent === "boolean")) throw new HomeError("unreachable");
  const view: View = { heard: v.heard, silent: v.silent, state: null, name: "", results: null, away: null, push: typeof v.push === "string" ? v.push : "", older: [], damaged: [], seen: {} };
  const open = async <T>(kind: Kind, read: (b: Bytes) => T | null): Promise<T | null> => {
    const part = v[kind] as { version?: unknown; data?: unknown } | null;
    const had = seen[kind] ?? 0;
    if (!part) {
      if (had) view.older.push(kind); // it was there before
      return null;
    }
    try {
      if (!goodVersion(part.version)) throw new Error("no version");
      const got = read(await unseal(s, kind, part.version, fromBase64(String(part.data))));
      if (got === null) throw new Error("not readable");
      view.seen[kind] = part.version;
      if (part.version < had) view.older.push(kind);
      return got;
    } catch {
      view.damaged.push(kind);
      return null;
    }
  };
  view.state = await open("state", readState);
  view.name = (await open("name", readName)) ?? "";
  if (goodVersion(v.results?.version) && time(v.results.size)) view.results = { version: v.results.version, size: v.results.size };
  const newest = Math.max(seen.results ?? 0, view.state?.results ?? 0);
  if ((view.results?.version ?? 0) < newest) view.older.push("results");
  if (Array.isArray(v.away) && v.away.length === 2 && v.away.every(time)) view.away = [v.away[0]!, v.away[1]!];
  return view;
}

/** Null if there are none yet. Those older than `least` don't count as read. */
export async function getResults(s: Secrets, least = 0): Promise<{ version: number; found: Found | null } | null> {
  const r = await ask(s, "GET", "/results", { ms: 120_000 }).catch((e: unknown) => {
    if (e instanceof HomeError && e.why === "gone") return null; // look says so if it is the home itself
    throw e;
  });
  if (!r) return null;
  const version = Number(r.headers.get("X-Home-Version"));
  if (!(version >= least)) return { version, found: null };
  const data = await r.arrayBuffer().catch(() => null);
  if (!data) throw new HomeError("unreachable"); // it broke off halfway, which says nothing about the results
  try {
    return { version, found: await readResults(await unseal(s, "results", version, new Uint8Array(data))) };
  } catch {
    return { version, found: null };
  }
}
/** For everyone. It is fine if someone else was faster. */
export async function deleteHome(s: Secrets): Promise<void> {
  const r = await ask(s, "DELETE", "", { remove: true });
  if (!r.ok) throw new HomeError("unreachable");
}
export async function setPush(s: Secrets, endpoint: string, on: boolean): Promise<"ok" | "unknown" | "full"> {
  const r = await ask(s, "POST", "/push", { body: JSON.stringify({ endpoint, on }) });
  return r.ok ? "ok" : r.status === 409 ? "full" : "unknown";
}

/** "19:02" if that was today, or else with the date. */
export function clock(at: number, now = Date.now()): string {
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString() ? d.toLocaleTimeString(undefined, { timeStyle: "short" }) : dateTime(at);
}

/** How old the finder there is. Nobody here knows which one is the newest, so it doesn't say. */
export const finderText = (s: HomeState): string =>
  s.finder
    ? `The finder there is from ${new Date(s.finder).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })}.`
    : "The finder there doesn't say which version it is, so it may be an old one.";

export interface Mood {
  text: string;
  /** Unknown is never shown as fine. */
  tone: "fine" | "trouble" | "unknown";
  note: string;
}
const LATE = 15 * 60_000;
const STALE = 2 * 3_600_000;
const PLACE = { home: "Problem at home", provider: "Problem at the provider", other: "Problem" } as const;
function openText(o: HomeState["open"][number], now: number): string {
  const since = `since ${clock(o.start, now)}`;
  if (o.fault === "dns") return `Website names can't be looked up ${since}`;
  if (o.fault === "site") return `The site it watches doesn't answer ${since}`;
  return `${PLACE[sideOf({ ...o, end: o.start })]} ${since}${o.fault === "unclear" ? ", unclear where" : ""}`;
}

/** How a home is doing, in words. Silence is only silence: nobody here knows its reason. */
export function moodOf(v: View, now = Date.now()): Mood {
  const heard = clock(v.heard, now);
  const s = v.state;
  if (v.silent) return { tone: "trouble", text: `Not heard from since ${heard}`, note: "The home's internet, its electricity or only the computer with the finder may be off. Nobody can tell from here." };
  if (v.silent === null) return { tone: "unknown", text: `Not heard from since ${heard}, but this site was away itself`, note: "It can tell more in about 10 minutes." };
  // The site may repeat an old answer, which looks like good news for ever.
  if (Math.abs(now - v.heard) > LATE) return { tone: "unknown", text: `Unclear: this site's last news is from ${heard}`, note: "This device's clock may be wrong, or something is wrong with this site." };
  if (v.damaged.includes("state")) return { tone: "unknown", text: "In touch, but its last message can't be read", note: "It was changed on the way or on this site, or the finder there is newer than this page. Reload the page to be sure." };
  if (v.older.includes("state")) return { tone: "unknown", text: "Unclear: this site sent an older message than before", note: "That can happen for some minutes after this site restarts. If it stays, something is wrong with this site." };
  if (!s) return { tone: "unknown", text: "In touch, but nothing sent yet", note: "" };
  if (Math.abs(v.heard - s.at) > LATE) return { tone: "unknown", text: `In touch, but its last message says it is from ${dateTime(s.at)}`, note: "The clock of the finder's computer may be wrong, or this site holds back newer messages." };
  const [worst] = s.open.toSorted((a, b) => +(a.fault === "dns" || a.fault === "site") - +(b.fault === "dns" || b.fault === "site") || a.start - b.start);
  if (worst) return { tone: "trouble", text: openText(worst, now), note: "" };
  if (!s.made) return { tone: "fine", text: "Online, no results yet", note: "" };
  return { tone: "fine", text: s.at - s.made > STALE ? `Online, last results from ${clock(s.made, now)}` : "Online", note: "" };
}
export const NO_NEWS: Record<Trouble, Mood> = {
  gone: { tone: "unknown", text: "This site has no such home", note: "It was deleted, or the link is wrong. You can remove it from this browser." },
  unreachable: { tone: "unknown", text: "This site can't be reached, so nothing is known now", note: "" },
  busy: { tone: "unknown", text: "Asked too often, so nothing is known now", note: "It works again in a few minutes." },
};

/** How a home is, as far as this page knows. `asked` is when it got the view. Null if that is
 * too long ago, as after a night's sleep: "Online" from then would look like news. */
export function moodNow(k: { view?: View; asked?: number; trouble?: Trouble } | undefined, now: number): Mood | null {
  if (k?.trouble) return NO_NEWS[k.trouble];
  if (!k?.view || k.asked === undefined || now - k.asked > LATE) return null;
  return moodOf(k.view, Math.max(now, k.asked));
}

/** For the closed row. */
export function homesNews(all: { name: string; mood: Mood | null }[]): string {
  if (!all.length) return "Look after a home from anywhere, with a problem finder there";
  const odd = all.filter((h) => h.mood && h.mood.tone !== "fine");
  if (odd.length) return odd.toSorted((a, b) => +(a.mood!.tone === "unknown") - +(b.mood!.tone === "unknown")).map((h) => `${h.name}: ${h.mood!.text}`).join(". ");
  if (all.some((h) => !h.mood)) return "Looking…";
  return all.length === 1 ? `${all[0]!.name}: ${all[0]!.mood!.text}` : `All ${all.length} are online`;
}
