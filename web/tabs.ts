// A speed test in another tab fills the same connection, so tabs tell each other.
const CHANNEL = "speedtest.testing";
const me = Math.random();

/** Says if another tab tests. The function it returns ends that. */
export function hearTests(say: (on: boolean) => void): (() => void) | undefined {
  if (!("BroadcastChannel" in globalThis)) return;
  const tabs = new BroadcastChannel(CHANNEL);
  let limit: ReturnType<typeof setTimeout> | undefined;
  tabs.postMessage({ from: me, ask: true }); // one may have begun before this page opened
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
  const tell = (on: boolean) => tabs.postMessage({ from: me, on });
  const bye = () => tell(false); // nothing below runs if the page is closed
  tabs.onmessage = ({ data }) => { if (data?.ask === true && data.from !== me) tell(true); };
  addEventListener("pagehide", bye);
  tell(true);
  return () => {
    removeEventListener("pagehide", bye);
    bye();
    tabs.close();
  };
}

/** Asks whether another tab tests right now, for when it matters. */
export function testsElsewhere(): Promise<boolean> {
  if (!("BroadcastChannel" in globalThis)) return Promise.resolve(false);
  const tabs = new BroadcastChannel(CHANNEL);
  return new Promise<boolean>((done) => {
    setTimeout(() => done(false), 300);
    tabs.onmessage = ({ data }) => { if (data?.on === true && data.from !== me) done(true); };
    tabs.postMessage({ from: me, ask: true });
  }).finally(() => tabs.close());
}
