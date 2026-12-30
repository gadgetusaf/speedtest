import type { Result } from "../engine/index.ts";
import { speed } from "./format.ts";
import { site } from "./site.ts";

// The owner can say the most a visitor can get through this server. A result
// close to that says little about the visitor's own line, which may be faster.

/** From this share on, the server may be what held a test back. Our own judgment. */
const NEAR = 0.9;
type Key = "download" | "upload";

export const atLimit = (mbps: number, key: Key): boolean => site.limits[key] > 0 && mbps >= +(site.limits[key] * NEAR).toFixed(6);
/** "at least 912" or just "912". */
export const least = (mbps: number, key: Key): string => `${atLimit(mbps, key) ? "at least " : ""}${speed(mbps)}`;
export const anyAtLimit = (rs: Result[]): Key[] => (["download", "upload"] as const).filter((key) => rs.some((r) => atLimit(r[key], key)));
export const LIMITED = "That's about all this server can deliver, so your line may be faster.";
