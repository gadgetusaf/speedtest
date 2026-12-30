// The Wi-Fi signal, which browsers can't see but an Apple Shortcut can. It comes
// in the address, after the #, which browsers never send to the server.

export interface Signal {
  /** Strength in dBm, such as -61: closer to 0 is stronger. */
  rssi: number | null;
  noise: number | null;
  channel: number | null;
  /** Mbps the device and the access point agreed on: to this device, and from it. */
  rx: number | null;
  tx: number | null;
}
/** The order in the address. */
const FIELDS = ["rssi", "noise", "channel", "rx", "tx"] as const;
type Field = (typeof FIELDS)[number];
/** What each can be. A 0 means that the phone doesn't know. */
const RANGE: Record<Field, [number, number]> = { rssi: [-120, -10], noise: [-130, -10], channel: [1, 233], rx: [0.1, 100_000], tx: [0.1, 100_000] };
const UNIT: Record<Field, RegExp> = { rssi: /dbm?$/, noise: /dbm?$/, channel: /$/, rx: /(mbps|mbit\/s|mb\/s)$/, tx: /(mbps|mbit\/s|mb\/s)$/ };
const LONGEST = 200;
const HASH = "#signal=";

/** Undefined if it can't be this field's value; null if it is empty or unknown. */
function value(field: Field, text: string): number | null | undefined {
  const s = text.toLowerCase().replaceAll("\u2212", "-").replace(/\s/g, "").replace(UNIT[field], "").replace(",", ".");
  if (s === "" || /^-?0+(\.0+)?$/.test(s)) return null;
  const v = /^-?\d{1,6}(\.\d{1,6})?$/.test(s) ? Number(s) : NaN;
  const [least, most] = RANGE[field];
  return v >= least && v <= most && (field !== "channel" || Number.isInteger(v)) ? v : undefined;
}

/** Each way to read these parts as the five fields, if a comma may also be a decimal one. */
function readings(parts: string[], i = 0): Signal[] {
  const field = FIELDS[i];
  if (!field) return parts.length ? [] : [{} as Signal];
  const [a = "", b = "", ...rest] = parts;
  const take = (text: string, left: string[]) => {
    const v = value(field, text);
    return v === undefined ? [] : readings(left, i + 1).map((s) => ({ ...s, [field]: v }));
  };
  return [...take(a, parts.slice(1)), ...(/^\s*[-\u2212]?\d+$/.test(a) && /^\d{1,2}(\D|$)/.test(b) ? take(`${a},${b}`, rest) : [])];
}

/** Such as "#signal=-61,-92,36,866,780". Fields can be empty, and have units. In
 * languages with decimal commas, semicolons between them are clearer.
 * Undefined if the address isn't one of these; null if it can't be read. */
export function fromHash(hash: string): Signal | null | undefined {
  if (!hash.startsWith(HASH)) return undefined;
  if (hash.length > LONGEST) return null;
  let text: string;
  try {
    text = decodeURIComponent(hash.slice(HASH.length));
  } catch {
    return null;
  }
  const split = text.includes(";");
  const parts = text.split(split ? ";" : ",");
  while (parts.length < FIELDS.length) parts.push("");
  if (parts.length > (split ? FIELDS.length : 2 * FIELDS.length)) return null;
  // With just enough parts, each is a field. With more, some commas were decimal ones.
  const all = parts.length === FIELDS.length ? plain(parts) : readings(parts);
  if (!all.length) return null;
  // Where they disagree, nobody knows.
  return Object.fromEntries(FIELDS.map((f) => [f, all.every((s) => s[f] === all[0]![f]) ? all[0]![f] : null])) as unknown as Signal;
}
function plain(parts: string[]): Signal[] {
  const vs = FIELDS.map((f, i) => value(f, parts[i]!));
  return vs.includes(undefined) ? [] : [Object.fromEntries(FIELDS.map((f, i) => [f, vs[i]])) as unknown as Signal];
}

/** From storage, where anything can be. */
export function cleanSignal(from: unknown): Signal | null {
  const o = (typeof from === "object" && from !== null ? from : {}) as Record<string, unknown>;
  const s = Object.fromEntries(FIELDS.map((f) => [f, typeof o[f] === "number" ? (value(f, `${o[f]}`) ?? null) : null])) as unknown as Signal;
  return s.rssi === null ? null : s;
}

export type Strength = "strong" | "fair" | "weak";
export const strength = (rssi: number): Strength => (rssi >= -60 ? "strong" : rssi >= -70 ? "fair" : "weak");
/** "-61 dBm, fair" */
export const signalText = (rssi: number) => `${Math.round(rssi)} dBm, ${strength(rssi)}`;
/** Closer to the noise than this, Wi-Fi has to slow down. Our own judgment. */
const CLEAR = 20;
const loud = (s: Signal) => s.rssi !== null && s.noise !== null && s.rssi - s.noise < CLEAR;

export function detailText(s: Signal): string {
  const rates = [s.rx !== null && `${Math.round(s.rx)} Mbps to this device`, s.tx !== null && `${Math.round(s.tx)} Mbps from it`].filter(Boolean).join(" and ");
  return [
    s.channel !== null && `Channel ${s.channel}.`,
    s.noise !== null && `Noise ${Math.round(s.noise)} dBm.`,
    rates && `The Wi-Fi link runs at ${rates}; real speeds are lower.`,
  ].filter(Boolean).join(" ");
}

/** What one signal says when there is no walk to add it to. */
export function signalVerdict(s: Signal): { headline: string; notes: string[] } {
  if (s.rssi === null) return { headline: "The shortcut found no Wi-Fi signal.", notes: ["Check that Wi-Fi is on and connected, then run it again."] };
  const how = strength(s.rssi);
  const notes = [{
    strong: "If the internet is slow in this spot, distance from the router isn't the reason. Suspect a crowded channel, this device, the router or your provider.",
    fair: "That's enough for most things. Closer to the router it would be faster.",
    weak: "Expect slow or broken connections in this spot. Try moving the router closer or into the open, or add a mesh unit or access point near here.",
  }[how]];
  if (loud(s)) notes.push(`The noise is only ${Math.max(0, Math.round(s.rssi - s.noise!))} dB below the signal, which also slows Wi-Fi down. Other networks or devices nearby can cause that.`);
  const more = detailText(s);
  if (more) notes.push(more);
  return { headline: `The Wi-Fi signal here is ${how} (${Math.round(s.rssi)} dBm).`, notes };
}
