// A speed test in another tab fills the same connection, so tabs tell each other.
const CHANNEL = "speedtest.testing";
const me = Math.random();

/** Says if another tab tests. The function it returns ends that. */
export function hearTests(say: (on: boolean) => void): (() => void) | undefined {
  if (!("BroadcastChannel" in globalThis)) return;
  const tabs = new BroadcastChannel(CHANNEL);
  let limit: ReturnType<typeof setTimeout> | undefined;
  tabs.onmessage = ({ data }) => {
    if (typeof data?.on !== "boolean" || data.from === me) return;
    clearTimeout(limit);
    say(data.on);
    // That tab may be closed before it says that it's done.
    if (data.on) limit = setTimeout(() => say(false), 90_000);
  };
  return () => {
    tabs.close();
    clearTimeout(limit);
    say(false);
  };
}

/** Tells the others that this tab tests, until the function it returns is called. */
export function tellTest(): (() => void) | undefined {
  if (!("BroadcastChannel" in globalThis)) return;
  const tabs = new BroadcastChannel(CHANNEL);
  tabs.postMessage({ from: me, on: true });
  return () => {
    tabs.postMessage({ from: me, on: false });
    tabs.close();
  };
}
