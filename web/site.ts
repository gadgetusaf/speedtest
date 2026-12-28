/** How this copy of the site is set up. The server writes it into the page. */
export const site = {
  /** False if something in front of the server adds delay of its own under load,
   * which would be blamed on the visitor's connection. */
  busyPing: typeof document === "undefined" || document.querySelector<HTMLMetaElement>('meta[name="busy-ping"]')?.content !== "hide",
};
