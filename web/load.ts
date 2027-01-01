// Gets the tools, which come after the page itself.
export type Later = typeof import("./later.ts");

/** Stylesheets that didn't arrive. The bundler asks for each only once. */
const failed = new Set<HTMLLinkElement>();
const styleAgain = (old: HTMLLinkElement) => new Promise<void>((ok, no) => {
  const link = old.cloneNode() as HTMLLinkElement;
  link.onload = () => { failed.delete(old); old.remove(); ok(); };
  link.onerror = () => { link.remove(); no(new Error("no stylesheet")); };
  document.head.append(link);
});

/** Whether opening the page anew would help: the site was updated, and no longer has the files
 * of this page, or the browser remembers that a script failed. Not while the site can't be reached,
 * as then this page would be lost too. */
export async function reloadHelps(script: string, tries: number, get: () => Promise<Response> = () => fetch("/", { cache: "no-store" })): Promise<boolean> {
  try {
    const r = await get();
    return r.ok && (!(await r.text()).includes(script) || tries > 1);
  } catch {
    return false;
  }
}

let tries = 0;
/** The tools, or what to offer instead. */
export async function loadTools(): Promise<Later | "again" | "reload"> {
  const hear = (e: Event) => { if (e.target instanceof HTMLLinkElement && e.target.rel === "stylesheet") failed.add(e.target); };
  addEventListener("error", hear, true);
  try {
    await Promise.all([...failed].map(styleAgain));
    return await import("./later.ts");
  } catch {
    return (await reloadHelps(new URL(import.meta.url).pathname, ++tries)) ? "reload" : "again";
  } finally {
    removeEventListener("error", hear, true);
  }
}
