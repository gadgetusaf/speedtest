<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import type { Phase } from "../engine/index.ts";
  import { type Crowded, SURE, type Unsure } from "./crowded.ts";
  import { add, ENDED, type Kept, loadKept, MOST, type Msg, NAMES, type Place, placeAfter, saveKept, type Seen, stepOf, toMsg } from "./help.ts";
  import { LIFE, Line, type Link, newMe, stayAwake } from "./helpline.ts";
  import { ms, speed } from "./format.ts";
  import type { Entry } from "./record.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";

  interface Props {
    /** A helper's code from the address or the tool; null if it was broken. */
    incoming: string | null | undefined;
    phase: Phase | null;
    live: Record<Phase, number>;
    /** The last test run on this page. */
    latest: Entry | null;
    /** Why the last test didn't finish. */
    message: string;
    entries: Entry[];
    crowded: Crowded;
    unsure?: Unsure;
    /** Tests on mobile data. */
    mobile?: Crowded;
    /** Any test is running or being repeated. */
    busy: boolean;
    /** Asks about data if it has to, then tests; null if it didn't finish. */
    test: (name?: string) => Promise<Entry | null>;
    stop: () => void;
  }
  let { incoming = $bindable(), phase, live, latest, message, entries, crowded, unsure = SURE, mobile, busy, test, stop }: Props = $props();

  /** `again` is the code, if it is worth another try. */
  type View = { at: "off" } | { at: "asking"; code: string } | { at: "on" } | { at: "over"; text: string; again: string | null };
  let view = $state.raw<View>({ at: "off" });
  let kept = $state.raw<Kept | null>(null);
  let link = $state<Link>("connecting");
  /** Where the test that a step started is taken, while it runs. */
  let testing = $state<Place | null>(null);
  let failed = $state("");
  let card = $state<HTMLElement>();
  let line: Line | null = null;
  /** Did the last test end without a result? */
  let unfinished = false;
  /** A test that already ran when they agreed. It isn't theirs to see. */
  let earlier = false;
  /** For a moment after the step changed, so that a press meant for the old one does nothing. */
  let fresh = $state(false);
  const FRESH = 1200;
  let settling: ReturnType<typeof setTimeout> | undefined;
  /** Tests already dealt with, and the one from before, which isn't theirs to see. */
  let known = new Set<number>();
  /** Twice a second at most, so that the test isn't disturbed. */
  const EVERY = 600;
  const works = typeof crypto.subtle === "object";

  const RUN: { phase: Phase; name: string; unit: string }[] = [
    { phase: "ping", name: "Ping", unit: "ms" }, { phase: "download", name: "Download", unit: "Mbps" }, { phase: "upload", name: "Upload", unit: "Mbps" },
  ];
  /** Which part of the test runs; -1 before the first. */
  const part = $derived(RUN.findIndex((r) => r.phase === phase));

  const step = $derived(kept?.step && kept.n > kept.did ? stepOf(kept.step) : null);
  const news = $derived({
    connecting: "Connecting…",
    waiting: "Waiting for the other person. Keep this page open.",
    connected: "The other person is connected.",
    away: "The other person's connection was lost. This goes on when they're back.",
    lost: "Your connection was lost. Trying again…",
  }[link]);

  function set(change: Partial<Kept>) {
    if (!kept) return;
    kept = { ...kept, ...change };
    saveKept("helped", kept);
  }
  // The button just pressed may be gone, so move focus rather than lose it, but not from elsewhere on the page.
  async function focus(always = false) {
    const here = document.activeElement;
    const ours = always || !here || here === document.body || !!card?.contains(here);
    await tick();
    if (!ours || (card?.contains(document.activeElement) && document.activeElement !== card)) return;
    card?.focus({ preventScroll: true });
    // On a small phone the middle of a tall card would hide how it starts.
    card?.scrollIntoView({ block: card.offsetHeight > innerHeight * 0.8 ? "start" : "center" });
  }
  function finish(text: string, again: string | null = null) {
    line = null;
    kept = null;
    saveKept("helped", null);
    view = { at: "over", text, again };
    void focus(true);
  }

  function agree() {
    if (view.at !== "asking") return;
    begin({ code: view.code, ...newMe(), peer: null, until: Date.now() + LIFE, n: 0, step: null, did: 0, place: "here", vpnOff: false, paused: false, tests: [] });
  }
  /** They got no place with the code, so it is still good. It asks for their consent again. */
  function retry() {
    if (view.at !== "over" || view.again === null) return;
    view = { at: "asking", code: view.again };
    void focus(true);
  }
  function begin(k: Kept, back = false) {
    kept = k;
    saveKept("helped", k);
    view = { at: "on" };
    link = "connecting";
    failed = "";
    unfinished = false;
    // After a reload, all that this page has tested came after they agreed.
    earlier = !back && phase !== null;
    known = new Set([...(latest && !back ? [latest.at] : []), ...k.tests.map((t) => t.at)]);
    const mine = (line = new Line({
      role: "helped", code: k.code, me: k, peer: k.peer, back, until: k.until,
      onlink: (l) => (link = l),
      onend: (why) => { if (line === mine) finish(ENDED.helped[why], !kept?.peer && (why === "refused" || why === "busy") ? k.code : null); },
      onpeer: (peer) => set({ peer }),
      greet: () => [...seen().map(toMsg), now(), ...(kept?.did ? [{ t: "did" as const, n: kept.did }] : [])],
      hear,
    }));
    void mine.start();
    void focus(true);
  }

  // A deleted test stops counting, so they're looked up each time.
  const seen = (): Seen[] => (kept?.tests ?? []).flatMap(({ at, ...how }) => {
    const entry = entries.find((e) => e.at === at) ?? (latest?.at === at ? latest : null);
    return entry ? [{ ...how, entry, crowded: crowded.has(at), hidden: unsure.hidden.has(at), shared: unsure.shared.has(at), mobile: mobile?.has(at) ?? false }] : [];
  }).reduce(add, [] as Seen[]);
  const now = (): Msg => (phase && !earlier ? { t: "live", phase, value: live[phase] } : { t: "still", failed: unfinished });

  function hear(m: Msg) {
    if (m.t !== "step" || !kept) return;
    if (m.n <= kept.did) return line?.send({ t: "did", n: kept.did });
    if (m.n <= kept.n) return; // it is on screen already
    failed = "";
    const first = step === null;
    set({ n: m.n, step: m.step });
    if (m.step !== "done") {
      fresh = true;
      clearTimeout(settling);
      settling = setTimeout(() => (fresh = false), FRESH);
      // Only for the first one, or changing steps could keep moving the page.
      return first ? void focus() : undefined;
    }
    const old = line;
    finish("All done. They can't see your tests any more.");
    old?.stop();
  }
  function share(e: Entry, place: Place) {
    if (!kept || known.has(e.at)) return;
    known.add(e.at);
    if (earlier) return;
    set({ tests: [...kept.tests, { at: e.at, place, vpnOff: kept.vpnOff, paused: kept.paused }].slice(-MOST) });
    const s = seen().find((x) => x.entry.at === e.at);
    if (s) line?.send(toMsg(s));
  }
  // They may say only after the test that it ran on mobile data, or take it back.
  let away = new Set<number>();
  $effect(() => {
    void mobile;
    untrack(() => {
      const all = seen();
      for (const s of all) if (s.mobile !== away.has(s.entry.at)) line?.send(toMsg(s));
      away = new Set(all.flatMap((s) => (s.mobile ? s.entry.at : [])));
    });
  });
  async function press() {
    if (!kept?.step || testing || fresh) return;
    const { n, step: name } = kept;
    const mine = line;
    const place = placeAfter(name, kept.place);
    set({ place, vpnOff: kept.vpnOff || name === "vpn", paused: kept.paused || name === "pause" });
    if (stepOf(name).test) {
      failed = "";
      testing = place;
      const e = await test(NAMES[place]);
      if (e && line === mine) share(e, place);
      testing = null;
      if (line !== mine) return; // stopped meanwhile
      if (!e) return void (failed = message || "No test was run.");
    }
    if (!kept || n <= kept.did) return;
    set({ did: n });
    line?.send({ t: "did", n });
    void focus();
  }

  // Also tests started with the page's own buttons, as this said they would be seen.
  $effect(() => { if (latest) untrack(() => share(latest, testing ?? "own")); });
  let was = false;
  $effect(() => {
    const runs = phase !== null;
    untrack(() => {
      if (was && !runs) {
        unfinished = !earlier && !latest;
        earlier = false;
        line?.send(now());
      }
      was = runs;
    });
  });
  $effect(() => {
    if (view.at !== "on") return;
    let said = "";
    const timer = setInterval(() => {
      const m = now();
      const text = JSON.stringify(m);
      if (m.t !== "live" || text === said || !line || line.busy) return;
      said = text;
      line.send(m);
    }, EVERY);
    const sleep = stayAwake();
    return () => { clearInterval(timer); sleep(); };
  });

  // Phones drop pages from memory; what they agreed to goes on until Stop.
  const before = works ? loadKept("helped", Date.now(), LIFE) : null;
  if (before) begin(before, true);
  $effect(() => {
    if (incoming === undefined) return;
    const code = incoming;
    incoming = undefined;
    untrack(() => {
      if (kept && code === kept.code) return;
      if (kept) quit(); // one helper at a time
      if (!works) view = { at: "over", text: "This needs the site's secure address, starting with https://.", again: null };
      else if (code) view = { at: "asking", code };
      else view = { at: "over", text: "That link's code is damaged. Ask for the link again, or open Tools, then “Help someone”, and type the code there.", again: null };
      void focus(true);
    });
  });
  /** This card goes, so the focus moves to the main button. */
  function close() {
    view = { at: "off" };
    document.querySelector<HTMLElement>(".meter > button")?.focus();
  }
  function quit() {
    const old = line;
    finish(ENDED.helped.stopped);
    old?.stop();
  }
  onDestroy(() => {
    clearTimeout(settling);
    line?.leave();
  });
</script>

{#if view.at === "on"}
  <div class="bar" role="region" aria-label="Someone is helping">
    <p><i class={{ off: link !== "connected" }}></i><b>They can see your tests</b></p>
    <button class="quiet" onclick={quit}>Stop</button>
  </div>
{/if}
{#if view.at !== "off"}
  <section class="card" aria-label="Help from someone else" tabindex="-1" bind:this={card}>
    {#if view.at === "asking"}
      <h2>Someone wants to help with your internet</h2>
      <ul>
        <li><b>They see</b> the speed tests you run from now on, the results, and what you press here.</li>
        <li><b>They don't see</b> anything else: not your screen, your files or your earlier tests.</li>
        <li><b>They can't do anything</b> on this device. Each test starts only when you press its button.</li>
        <li><b>It ends</b> when you press Stop, or after an hour.</li>
      </ul>
      <p class="care"><b>Go on only if you know this person and asked for their help.</b> If someone called you out of the blue, press “No”.</p>
      <div class="row">
        <button class="main" onclick={agree}>Let them watch</button>
        <button class="quiet" onclick={close}>No, don't</button>
      </div>
    {/if}
    <!-- Always here, so that screen readers hear what appears in it. -->
    <div role="status">
      {#if view.at === "on"}
        <p class="note"><Words text={news} /></p>
        {#if step}
          <p class="ask"><Words text={step.ask + (step.test && kept?.place === "cable" && kept.step !== "test" ? " Unplug the network cable first." : "")} /></p>
        {:else}
          <p class="ask"><Words text={kept?.did ? "Thank you. Wait for the next step." : "Wait here for the first step."} /></p>
        {/if}
        {#if testing}<p>Testing. Stay where you are.</p>
        {:else if failed}<p><Words text={failed} /></p>{/if}
      {:else if view.at === "over"}<p><Words text={view.text} /></p>{/if}
    </div>
    {#if view.at === "on"}
      {#if testing}
        <!-- Said in words above; numbers that change all the time would talk over the call. -->
        <ol aria-hidden="true">
          {#each RUN as r, i (r.phase)}
            <li class={{ runs: part === i, past: part > i }}>{r.name}<b translate="no">{part >= i && live[r.phase] > 0 ? (r.phase === "ping" ? ms(live.ping) : speed(live[r.phase])) : "–"}</b>{r.unit}</li>
          {/each}
        </ol>
      {/if}
      {#if step}
        <div class="row">
          <!-- One button for both, so that it keeps the focus. A double click, or holding Enter, would stop the test it just started. -->
          <button class="main" aria-disabled={fresh && !testing} disabled={!testing && busy && step.test} onclick={once(() => (testing ? stop() : press()))} onkeydown={held}><Words text={testing ? "Stop the test" : failed && step.test ? "Try again" : step.button} /></button>
          {#if !testing && busy && step.test}<span class="note">Another test is running.</span>{/if}
        </div>
      {/if}
    {:else if view.at === "over"}
      <div class="row">
        {#if view.again}<button class="main" onclick={retry}>Try again</button>{/if}
        <button class="quiet" onclick={close}>Close</button>
      </div>
    {/if}
  </section>
{/if}

<style>
  .bar {
    position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0.25rem 1rem;
    padding: 0.4rem 1.25rem; background: var(--surface); border-bottom: 1px solid var(--axis);
  }
  .bar p { display: flex; align-items: center; gap: 0.5rem; }
  i { flex: none; width: 0.6rem; height: 0.6rem; border: 2px solid var(--good); border-radius: 50%; background: var(--good); }
  i.off { border-color: var(--ink-2); background: none; }
  .card { max-width: 40rem; margin: 1.25rem auto 0; padding: 1.25rem; background: var(--surface); border: 1px solid var(--axis); border-radius: 0.875rem; overflow-wrap: anywhere; scroll-margin-top: 4.5rem; }
  .card:focus { outline: none; }
  h2 { margin-bottom: 0.75rem; font-size: 1.25rem; font-weight: 600; }
  p + p { margin-top: 0.75rem; }
  .note { font-size: 0.875rem; color: var(--ink-2); }
  ul { display: grid; gap: 0.5rem; margin: 0 0 1rem; padding-left: 1.1rem; }
  .care { padding: 0.6rem 0.875rem; border-left: 4px solid var(--fair); background: var(--page); border-radius: 0.25rem; }
  ol { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.5rem; margin: 1rem 0 0; padding: 0; list-style: none; }
  ol li { padding-top: 0.4rem; border-top: 4px solid var(--grid); font-size: 0.8125rem; color: var(--ink-2); }
  ol b { display: block; font-size: 1.25rem; font-weight: 600; line-height: 1.3; color: var(--ink); font-variant-numeric: tabular-nums; }
  .past { border-color: var(--axis); }
  .runs { border-color: var(--accent); }
  .ask { font-size: 1.5rem; line-height: 1.35; font-weight: 600; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-top: 1rem; }
  .main {
    min-height: 3rem; padding: 0.6rem 1.5rem; border: 0; border-radius: 0.5rem; font: inherit; font-size: 1.125rem; font-weight: 600; cursor: pointer;
    color: var(--accent-ink); background: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-edge);
  }
  .main:disabled, .main[aria-disabled="true"] { opacity: 0.5; cursor: default; }
  @media (max-width: 42rem) { .card { margin-inline: 1.25rem; } }
</style>
