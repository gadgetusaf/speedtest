const meta = (name: string) =>
  typeof document === "undefined" ? undefined : document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;

function readLimits(text = ""): { download: number; upload: number } {
  const [download, upload] = text.split(",").map((v) => (+v > 0 && +v < Infinity ? +v : 0));
  return { download: download ?? 0, upload: upload ?? 0 };
}

/** How this copy of the site is set up. The server writes it into the page. */
export const site = {
  name: meta("application-name") || "Speed test",
  /** Like #0a7d4f; empty for the usual look. */
  accent: meta("accent") ?? "",
  /** False if something in front of the server adds delay of its own under load,
   * which would be blamed on the visitor's connection. */
  busyPing: meta("busy-ping") !== "hide",
  /** The most this server can deliver, in Mbps; 0 if the owner didn't say. */
  limits: readLimits(meta("limits")),
  /** What the owner's log keeps of addresses: full, short or none. Empty if tests aren't logged. */
  log: meta("test-log") ?? "",
  /** How long short links last; 0 if this site has none. */
  linkDays: Number(meta("short-links")) || 0,
  /** People can look after homes here, with a problem finder in each. */
  homes: meta("homes") === "on",
  /** The owner allows a test of one minute, which can move several GB. */
  longTest: meta("long-test") === "on",
  /** The owner's iPhone shortcut that reads the Wi-Fi signal; empty if there is none. */
  shortcut: meta("signal-shortcut")?.match(/^https:\/\/www\.icloud\.com\/shortcuts\/[\w-]+\/?$/)?.[0] ?? "",
};

/** What visitors are told before they start a test, or "" if nothing is kept. */
export function logNotice(log: string): string {
  if (!log) return "";
  const address = { full: "your IP address", short: "part of your IP address" }[log];
  return `This site keeps a record of each test: the results${address ? `, your browser and ${address}` : " and your browser"}.`;
}

/** Black or white, whichever is easier to read on the color. */
export function inkOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000000" : "#ffffff";
}

export function applyAccent(style: CSSStyleDeclaration): void {
  if (!/^#[0-9a-f]{6}$/.test(site.accent)) return;
  style.setProperty("--accent", site.accent);
  style.setProperty("--accent-ink", inkOn(site.accent));
  // Keeps a color close to the page's own visible.
  style.setProperty("--accent-edge", "var(--axis)");
}
