import type { Result } from "../engine/index.ts";
import { median } from "../engine/stats.ts";
import { LOW_SHARE, type Plan } from "./plan.ts";
import { speed } from "./format.ts";
import { site } from "./site.ts";

/** A limit to suggest: 70% of the plan, or of what is usual here. 0 if unknown. */
export function suggestLimit(recent: Result[], plan: Plan): number {
  const full = plan.download || (recent.length ? median(recent.slice(0, 10).map((r) => r.download)) : 0);
  // Below what this server can deliver, or every test would be slow.
  const v = Math.min(full, site.limits.download || Infinity) * LOW_SHARE;
  return v >= 10 ? Math.round(v) : +v.toFixed(v < 1 ? 2 : 1);
}
export const isSlow = (r: Result, limit: number) => limit > 0 && r.download < limit;

export type Permission = "granted" | "denied" | "unsupported";

/** Only call this from a click: browsers ignore or punish asking otherwise. */
export async function askPermission(): Promise<Permission> {
  if (typeof Notification === "undefined") return "unsupported";
  const p = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  return p === "granted" ? "granted" : "denied";
}

export async function notifySlow(r: Result, limit: number): Promise<void> {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const title = `Slow: ${speed(r.download)} Mbps`;
  // It takes the place of the one before, which browsers do in silence unless told.
  const options = { body: `Download is below your limit of ${speed(limit)} Mbps.`, tag: "slow", renotify: true, icon: "/icon-192.png" };
  // Android only allows notifications through the service worker.
  const worker = await navigator.serviceWorker?.getRegistration();
  if (worker) await worker.showNotification(title, options);
  else new Notification(title, options);
}
