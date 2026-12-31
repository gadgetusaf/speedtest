/** Keeps the screen on while the page is in view, as a sleeping phone stops everything here.
 * `tell` hears whether that works right now. Returns what ends it. */
export function keepAwake(tell: (held: boolean) => void): () => void {
  let lock: WakeLockSentinel | null = null;
  let over = false;
  async function ask() {
    if (over || lock || document.visibilityState !== "visible") return;
    const got = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;
    if (!got) return;
    if (over || lock) return void got.release();
    lock = got;
    // Browsers take it back when the page is hidden or the battery is low.
    got.onrelease = () => {
      if (lock !== got) return;
      lock = null;
      if (!over) tell(false);
    };
    tell(true);
  }
  const back = () => void ask();
  document.addEventListener("visibilitychange", back);
  void ask();
  return () => {
    over = true;
    document.removeEventListener("visibilitychange", back);
    void lock?.release();
  };
}
