import type { Result } from "../engine/index.ts";
import type { Link } from "./answer.ts";
import { ms, speed } from "./format.ts";
import { CLOSE_SHARE, DIRECTIONS, LOW_SHARE, NO_PLAN, type Plan, share } from "./plan.ts";
import { atLimit } from "./limit.ts";
import { site } from "./site.ts";

export type Grade = "A+" | "A" | "B" | "C" | "D" | "F";
export type Level = "Good" | "Fair" | "Poor";

export interface Rating {
  name: string;
  level: Level;
  why: string;
}
export interface Advice {
  title: string;
  detail: string;
}
/** What is known besides the numbers, so that the advice doesn't contradict the answer. */
export interface Aside {
  /** Something other than the connection may have slowed this test. */
  doubtful?: boolean;
  /** Saved tests point away from Wi-Fi. */
  notWifi?: boolean;
}
export interface Diagnosis {
  headline: string;
  /** Null if no ping got through while the connection was busy. */
  busy: { grade: Grade; added: number; ping: number; during: "downloading" | "uploading" | "busy" } | null;
  ratings: Rating[];
  advice: Advice[];
}

/** Upper limits on added ping, ms. These bands are widely used by bufferbloat tests. */
export const GRADES: [Grade, number][] = [["A+", 5], ["A", 30], ["B", 60], ["C", 200], ["D", 400], ["F", Infinity]];

/** Mbps. Netflix's recommended minimums for 1080p and 4K. */
const HD = 5;
const UHD = 15;
/** Mbps each way: roughly what Zoom uses for 1080p, and for 720p. */
const CALL = { good: 4, fair: 1.5 };
/** Ms there and back. ITU-T G.114 puts comfortable talk at up to 150 ms each way. */
const CALL_PING = { good: 150, fair: 300 };
/** Ms. Common guidance: under 50 suits most games; over 150 lags often. */
const GAME_PING = { good: 50, fair: 150 };
/** Mbps the consoles ask for. */
const GAME = { download: 3, upload: 1 };
/**
 * Share of pings that spike before we call the connection unsteady: over the
 * whole test, or in the idle phase alone. Steady links show none at all;
 * a 300 ms dropout every 2 s shows up as about 7% overall.
 */
const SPIKY = { overall: 0.05, idle: 0.08, fewIdle: 0.15 };
/** In a short idle phase, one or two spikes are already a big share. */
export const MANY_IDLE = 40;
/** The idle phase counts as at most this many pings overall, its length in older tests. Now it
 * has up to 50, which would thin out the spikes of a busy connection. */
const IDLE_WEIGHT = 20;

const LEVELS: Level[] = ["Poor", "Fair", "Good"];
const worst = (...levels: Level[]) => LEVELS[Math.min(...levels.map((l) => LEVELS.indexOf(l)))]!;
const byPing = (ping: number, limit: { good: number; fair: number }): Level =>
  ping < limit.good ? "Good" : ping <= limit.fair ? "Fair" : "Poor";

function busyPing(r: Result): Diagnosis["busy"] {
  const down = r.downloadPing?.median ?? -1;
  const up = r.uploadPing?.median ?? -1;
  const ping = Math.max(down, up);
  if (ping < 0) return null;
  // Rounded, as 35.3 - 5.3 is a hair under 30.
  const added = Math.max(0, +(ping - r.ping.median).toFixed(6));
  // Blame one direction only if it is clearly worse than the other.
  const alike = Math.min(down, up) - r.ping.median >= added * 0.7;
  const during = alike ? "busy" : up > down ? "uploading" : "downloading";
  return { grade: GRADES.find(([, limit]) => added < limit)![0], added, ping, during };
}

function streaming(r: Result): Rating {
  const d = r.download;
  const count = Math.floor(d / UHD);
  const name = "Streaming";
  if (d >= UHD) return { name, level: "Good", why: count === 1 ? "Room for one 4K stream." : `Room for ${count > 10 ? "more than 10" : `about ${count}`} 4K streams at once.` };
  if (d >= HD) return { name, level: "Fair", why: "Fine for HD. 4K needs about 15 Mbps." };
  return { name, level: "Poor", why: "Video may buffer or drop in quality. HD needs about 5 Mbps." };
}

/** Rates delay when idle and when busy, and says which one is the problem. */
function byDelay(r: Result, busy: number, limit: { good: number; fair: number }): { level: Level; why: string } | null {
  const idle = byPing(r.ping.median, limit);
  const level = worst(idle, byPing(busy, limit));
  if (level === "Good") return null;
  return level === idle
    ? { level, why: `Ping is ${ms(r.ping.median)} ms even when idle, so expect ${level === "Poor" ? "constant" : "some"} delay.` }
    : { level, why: `${idle === "Good" ? "Fine" : "Usable"} on its own, but ping hits ${ms(busy)} ms when the connection is busy.` };
}

function calls(r: Result, busy: number): Rating {
  const name = "Video calls";
  const slowest = Math.min(r.download, r.upload);
  const which = r.upload <= r.download ? "Upload" : "Download";
  const room: Level = slowest >= CALL.good ? "Good" : slowest >= CALL.fair ? "Fair" : "Poor";
  const delay = byDelay(r, busy, CALL_PING);
  if (delay && worst(room, delay.level) === delay.level) return { name, ...delay };
  const jumps = unsteady(r);
  if (room === "Good" && jumps && jumps.max > CALL_PING.good)
    return { name, level: "Fair", why: `Fast enough, but expect short freezes: ping jumps as high as ${ms(jumps.max)} ms.` };
  if (room === "Good") return { name, level: room, why: `Enough speed for HD both ways, with little delay${r.downloadPing || r.uploadPing ? "" : " when idle"}.` };
  return {
    name,
    level: room,
    why: room === "Fair"
      ? `Works, but ${which.toLowerCase()} is tight for a sharp picture.`
      : `${which} is too slow for reliable video. Audio should still work.`,
  };
}

function gaming(r: Result, busy: number): Rating {
  const name = "Online games";
  if (r.download < GAME.download || r.upload < GAME.upload)
    return { name, level: "Poor", why: "Too slow for most online games, which need about 3 Mbps down and 1 up." };
  const delay = byDelay(r, busy, GAME_PING);
  if (delay) return { name, ...delay };
  const jumps = unsteady(r);
  if (jumps) return { name, level: "Fair", why: `Ping is usually low, but jumps as high as ${ms(jumps.max)} ms.` };
  return { name, level: "Good", why: `Ping is low${r.downloadPing || r.uploadPing ? " and stays low when the connection is busy" : " when idle"}.` };
}

/** Load holds up everything else. On a link that is far away to begin with, such as a
 * satellite's, a little more on top isn't what people feel, and no router setting helps. */
export const heldUp = (r: Result, busy: NonNullable<Diagnosis["busy"]>): boolean =>
  busy.added >= 60 && (r.ping.median <= GAME_PING.fair || busy.added >= r.ping.median / 2);

/** What that ping harms. As in the ratings, calls put up with more of it than games. */
export const suffers = (busy: NonNullable<Diagnosis["busy"]>) => (busy.ping < CALL_PING.good ? "games" : "calls and games");

/** High ping that is mostly there when idle too, even if it takes some load to pass the limit. */
export const distant = (r: Result, busy: Diagnosis["busy"]) =>
  r.ping.median > GAME_PING.fair || (busy !== null && busy.added < 60 && busy.ping > GAME_PING.fair);

/** Spikes over the whole test, or null if the connection was steady. */
export function unsteady(r: Result): { spikes: number; count: number; max: number } | null {
  const pings = [r.ping, r.downloadPing, r.uploadPing].filter((p) => p !== null);
  const sum = (key: "spikes" | "count") => pings.reduce((total, p) => total + p[key], 0);
  const spikes = sum("spikes");
  const count = sum("count");
  const idle = r.ping;
  const weight = Math.min(1, IDLE_WEIGHT / idle.count);
  const overall = (spikes - idle.spikes * (1 - weight)) / (count - idle.count * (1 - weight));
  if (overall < SPIKY.overall && idle.spikes / idle.count < (idle.count < MANY_IDLE ? SPIKY.fewIdle : SPIKY.idle)) return null;
  return { spikes, count, max: Math.max(...pings.filter((p) => p.spikes > 0).map((p) => p.max)) };
}

const DOUBT: Advice = { title: "Don't go by this test alone", detail: "Something other than the connection may have slowed it, so it can't tell what to fix." };

function advise(r: Result, busy: Diagnosis["busy"], plan: Plan, link: Link | null, { doubtful, notWifi }: Aside): Advice[] {
  const mobile = link === "mobile";
  const advice: Advice[] = [];
  // Where this server is what held the test back, the line can't be judged.
  const own = DIRECTIONS.filter((key) => !atLimit(r[key], key));
  if (busy && heldUp(r, busy)) {
    const pace = (key: (typeof DIRECTIONS)[number]) => speed(r[key] * 0.9);
    const start = own.length === 2 ? `${pace("download")} Mbps down and ${pace("upload")} up`
      : own[0] ? `${pace(own[0])} Mbps ${own[0] === "download" ? "down" : "up"} and 90% of your plan's ${own[0] === "download" ? "upload" : "download"}`
      : "90% of your plan's speeds";
    if (!mobile) advice.push({
      title: "Look for “Smart Queue” or “QoS” in your router's settings",
      detail: `It stops big transfers from holding up everything else. If it asks for speeds, start at about ${start}, then test again.`,
    });
    advice.push(
      busy.during === "uploading"
        ? { title: "Pause uploads during calls and games", detail: "Cloud backups and photo syncing are the usual culprits." }
        : busy.during === "busy"
        ? { title: "Pause big downloads and uploads during calls and games", detail: "Game updates, cloud backups and photo syncing are the usual culprits." }
        : { title: "Pause big downloads during calls and games", detail: "Game updates and system updates can wait until you're done." },
    );
  }
  const jumps = unsteady(r);
  if (jumps) {
    advice.push(mobile ? {
      title: "Try another spot, such as near a window",
      detail: `${jumps.spikes} of ${jumps.count} pings spiked, which is common on mobile data. If you use a VPN, test with it off too.`,
    } : link === "cable" ? {
      title: "Try another network cable or port",
      detail: `${jumps.spikes} of ${jumps.count} pings spiked. You're on a cable, so it isn't this device's Wi-Fi. If you use a VPN, test with it off too.`,
    } : notWifi ? {
      title: "Turn off any VPN, pause other downloads, then test again",
      detail: `${jumps.spikes} of ${jumps.count} pings spiked. What was found here before points to your line or the router, not to Wi-Fi.`,
    } : {
      title: "Try a network cable, or move closer to the router",
      detail: `${jumps.spikes} of ${jumps.count} pings spiked, which often means weak or crowded Wi-Fi. If you use a VPN, test with it off too.`,
    });
  }
  const far: Advice | null = distant(r, busy) ? {
    title: "Turn off any VPN and test again",
    detail: "High ping when idle usually means a long route: a VPN, a satellite link or a distant server.",
  } : null;
  if (far) advice.push(far);
  const low = own.filter((key) => (share(r, plan, key) ?? 1) < LOW_SHARE);
  const slow = own.filter((key) => r[key] < (key === "download" ? UHD : CALL.good));
  const unknown = slow.filter((key) => !plan[key]);
  const short = slow.filter((key) => (share(r, plan, key) ?? 1) < CLOSE_SHARE);
  const wired = link === "cable";
  const about: Advice | null =
    mobile ? (slow.length > 0 ? { title: "Test again in another spot", detail: "Mobile data changes from spot to spot, and with how many people use the same mast." } : null)
    : low.length > 0 ? {
      title: `You got ${low.map((key) => `${Math.round(share(r, plan, key)! * 100)}% of the ${key}`).join(" and ")} you pay for`,
      detail: wired ? "Try another cable or port. If it's still this low, call your provider with these results." : "Test once with a cable into the router. If it's still this low, call your provider with these results.",
    }
    : unknown.length > 0 ? {
      title: `Compare your ${unknown.join(" and ")} with the plan you pay for`,
      detail: `${wired ? "Try another cable or port." : "Test once with a cable into the router."} If it's still well below your plan, call your provider. If it matches, only a faster plan will help.`,
    }
    : short.length > 0 ? {
      title: `You got ${short.map((key) => `${Math.round(share(r, plan, key)! * 100)}% of the ${key}`).join(" and ")} you pay for`,
      detail: wired || notWifi ? "A little less than the plan is common." : "Wi-Fi often takes that much. Test once with a cable into the router: if that gets close to your plan, better Wi-Fi will help.",
    }
    : slow.length > 0 ? {
      title: `Only a faster plan will raise your ${slow.join(" and ")}`,
      detail: "You're already getting about what you pay for.",
    }
    : null;
  // When speed itself is the main problem, that comes first.
  if (about && (r.download < HD || r.upload < CALL.fair)) advice.unshift(about);
  else if (about) advice.push(about);
  if (doubtful) {
    // What slowed it can't have brought it up to the plan, and says nothing against another try.
    const sure = advice.filter((a) => a === far || (a === about && (mobile || !(low.length || unknown.length || short.length))));
    return sure.length === advice.length ? sure : [DOUBT, ...sure];
  }
  return advice.slice(0, 3);
}

function headline(r: Result, busy: Diagnosis["busy"]): string {
  const d = r.download;
  const speeds =
    d >= UHD * 4 ? "Fast enough for several 4K streams at once"
    : d >= UHD ? "Fast enough for 4K video"
    : d >= HD ? "Fast enough for HD video, but big downloads will take a while"
    : "Fine for browsing and messages, but video may buffer";
  const weak = r.upload < CALL.fair;
  const use = weak ? `${speeds}. Upload is too slow for video calls` : speeds;
  const jumps = unsteady(r);
  if (busy && heldUp(r, busy))
    return `${use}. When the connection is busy, ping climbs from ${ms(r.ping.median)} to ${ms(busy.ping)} ms, so ${suffers(busy)} may stutter.`;
  if (distant(r, busy))
    return `${use}. But ping is ${ms(r.ping.median)} ms even when idle, so calls and games will feel delayed.`;
  if (jumps) return `${use}. But it's unsteady: ping jumps as high as ${ms(jumps.max)} ms.`;
  return busy && d >= UHD && !weak ? `${use}, and it stays responsive when busy.` : `${use}.`;
}

/** Drops ping under load where this site can't measure it fairly. */
export const fair = (r: Result): Result => (site.busyPing ? r : { ...r, downloadPing: null, uploadPing: null });

export function diagnose(measured: Result, plan = NO_PLAN, link: Link | null = null, aside: Aside = {}): Diagnosis {
  const r = fair(measured);
  const busy = busyPing(r);
  const ping = Math.max(r.ping.median, busy?.ping ?? 0);
  return {
    headline: headline(r, busy),
    busy,
    ratings: [streaming(r), calls(r, ping), gaming(r, ping)],
    advice: advise(r, busy, plan, link, aside),
  };
}
