import { speed } from "../format.ts";

// Is it the Wi-Fi or the internet line? The phone tests to a computer at home, and that
// computer tests its own way to the internet.

export interface Speeds {
  /** Mbps. For the phone's test, what comes from the finder's computer to the phone. */
  download: number;
  upload: number;
}
const DIRECTIONS = ["download", "upload"] as const;
type Key = (typeof DIRECTIONS)[number];

/** How the finder's computer is connected. Unknown is never taken for a cable. */
export type How = "cable" | "wifi" | "unknown";

export interface Seen {
  phone: Speeds;
  /** Null if the finder has no site to test its line with, or couldn't. */
  line: Speeds | null;
  how: How;
  /** Speed of its network port in Mbps; 0 if unknown. */
  port: number;
  /** Other people were using the site, or the home its line, so `line` may be too low. */
  crowded: boolean;
  busy: boolean;
  /** Its internet traffic goes through a VPN. */
  vpn: boolean;
  /** It may be too slow itself for what the phone could get. */
  slow: boolean;
}

/** Below this share of the line, the Wi-Fi is the limit; above the other, the line is. */
const LESS = 0.8;
const MORE = 1.25;
/** From this share of its port on, the port may be what held a test back. */
export const AT_PORT = 0.8;
/** From this share of what the finder's computer sends to itself, it may be too slow.
 * Real networks cost it more than that. Our own judgment. */
const AT_PACE = 0.5;
export const tooSlow = (phone: Speeds, pace: number) => pace > 0 && Math.max(phone.download, phone.upload) >= AT_PACE * pace;

export type Kind = "wifi" | "line" | "same" | "unclear";

export function judge(s: Seen, key: Key): Kind {
  const [phone, line] = [s.phone[key], s.line?.[key] ?? 0];
  if (!(phone > 0 && line > 0)) return "unclear";
  const share = +(phone / line).toFixed(6);
  // `line` may only be too low, which makes this more certain.
  if (share < LESS) return s.slow ? "unclear" : "wifi";
  // Both went over the finder's own Wi-Fi, which may be the limit of both.
  if (s.how === "wifi") return "unclear";
  if (share > MORE) return s.crowded || s.busy ? "unclear" : "line";
  const atPort = (v: number) => s.port > 0 && v >= AT_PORT * s.port;
  // Nor are they the same if one of them may be too low.
  return (atPort(phone) && atPort(line)) || s.crowded || s.busy || s.slow || s.vpn ? "unclear" : "same";
}

export const SHORT: Record<Kind, string> = { wifi: "Wi-Fi is the limit", line: "line is the limit", same: "about the same", unclear: "not clear" };
/** The line looks like the limit, but the finder's Wi-Fi or its VPN could be it too. */
export const unsure = (kind: Kind, s: Seen) => kind === "line" && (s.vpn || s.how !== "cable");
export function short(kind: Kind, s: Seen): string {
  if (!unsure(kind, s)) return SHORT[kind];
  return s.vpn ? "line or VPN is the limit" : "line is probably the limit";
}

function headline(kind: Kind, s: Seen): string {
  switch (kind) {
    case "wifi": return s.how === "cable" ? "Your Wi-Fi is the limit here." : "The limit is somewhere in your Wi-Fi.";
    case "line":
      if (s.vpn) return "Your internet line is the limit, or the VPN on the finder's computer.";
      return s.how === "cable" ? "Your internet line is the limit." : "Your internet line is probably the limit.";
    case "same": return "Your Wi-Fi and your internet line are about the same here.";
    default: return "This can't tell what the limit is.";
  }
}

/** Why there is no clear answer, and what would give one. */
function reason(s: Seen, key: Key): string {
  const share = s.phone[key] / (s.line?.[key] || Infinity);
  const slow = "The finder's computer may be too slow itself to send more. Try with a faster one.";
  if (share > 0 && share < LESS && s.slow) return slow;
  if (s.how === "wifi") return "The finder's computer uses Wi-Fi itself, so both tests went over it. Connect that computer with a cable and test again.";
  if (s.crowded) return "Other people were using the speed test site, which can slow the line's test. Try again later.";
  if (s.busy) return "Your home was using the internet at the same time, which can slow the line's test. Pause downloads and streams, then try again.";
  if (s.slow) return slow;
  if (s.vpn) return "The finder's computer uses a VPN, which can slow the line's test. Turn it off there if you can, then test again.";
  return `Both reach about what the network port of the finder's computer can do (${speed(s.port)} Mbps).`;
}

export interface Verdict {
  headline: string;
  notes: string[];
  download: Kind;
  upload: Kind;
}

/** Null without a test of the line, as then there is nothing to compare. */
export function verdict(s: Seen): Verdict | null {
  if (!s.line) return null;
  const [download, upload] = [judge(s, "download"), judge(s, "upload")];
  const notes: string[] = [];
  const kinds = new Set([download, upload]);
  if (download === "unclear") notes.push(reason(s, "download"));
  if (upload === download) notes.push(`The same goes for upload.`);
  else notes.push(`For upload: ${headline(upload, s)}${upload === "unclear" ? ` ${reason(s, "upload")}` : ""}`);
  if (kinds.has("wifi")) notes.push("Test again closer to the router and in other rooms. Where it gets faster, distance or walls are the reason.");
  if (kinds.has("line")) notes.push("Better Wi-Fi wouldn't make this faster. Your plan, your provider or the speed test site sets this limit.");
  if (s.how === "unknown") notes.push("It isn't known if the finder's computer is on a cable. If it uses Wi-Fi, this says nothing sure about your line.");
  const all = [s.phone.download, s.phone.upload, s.line.download, s.line.upload];
  if (s.port > 0 && !notes.some((n) => n.includes("network port")) && Math.max(...all) >= AT_PORT * s.port)
    notes.push(`The network port of the finder's computer runs at ${speed(s.port)} Mbps, so the real speeds may be higher.`);
  return { headline: headline(download, s), notes, download, upload };
}

/** "Phone to home: 94 Mbps down, 40 Mbps up." */
export const numbers = (s: Pick<Seen, "phone" | "line">): string[] => {
  const text = (v: Speeds) => `${speed(v.download)} Mbps down, ${speed(v.upload)} Mbps up`;
  return [`Phone to home: ${text(s.phone)}.`, ...(s.line ? [`Home to internet: ${text(s.line)}.`] : [])];
};

export function howText(how: How, port: number): string {
  switch (how) {
    case "cable": return `The finder's computer is on a cable${port > 0 ? ` with ${speed(port)} Mbps` : ""}.`;
    case "wifi": return "The finder's computer uses Wi-Fi itself, so this can't tell your Wi-Fi and your line apart well. A cable would be better.";
    default: return "It isn't known if the finder's computer is on a cable. With a cable this works best.";
  }
}
