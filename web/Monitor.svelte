<script lang="ts">
  import { hearTests } from "./tabs.ts";
  import { onDestroy, tick } from "svelte";
  import { keepAwake } from "./awake.ts";
  import { blockedText } from "./blocked.ts";
  import { dateTime } from "./format.ts";
  import { AFTER, cutOff, frozeCount, frozeText, lasted, MAX_WATCHES, seenAt, type Watch, watchText, worthSaving } from "./drops.ts";
  import { type Found, realOutages } from "./finder.ts";
  import { monitorNews, type State } from "./tools.ts";
  import type { FromMonitor, ToMonitor } from "./monitor.worker.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";
  import Watched from "./Watched.svelte";

  interface Props {
    /** Newest first. */
    watches: Watch[];
    /** What the problem finder saw, if its results were opened. */
    found: Found | null;
    /** Without `save` they are only shown. */
    onchange: (w: Watch[], save: boolean) => void;
    /** A speed test fills the connection, which would look like trouble. */
    testing: boolean;
    report: (s: State) => void;
  }
  let { watches, found, onchange, testing, report }: Props = $props();

  const HOURS = 12;
  let worker = $state.raw<Worker | null>(null);
  let problem = $state("");
  let all = $state(false);
  let started = $state(0);
  let button = $state<HTMLElement>();
  let undoButton = $state<HTMLElement>();
  /** It reached its time limit, which happens when nobody is looking. */
  let finished = $state(false);
  /** What was deleted last, to undo it. */
  let gone = $state.raw<Watch[] | null>(null);
  let awake = $state(false);
  /** The device slept, and nothing has answered since. */
  let waking = $state(false);
  /** The site restarted, and nothing has answered since. */
  let restarting = $state(false);
  /** The site answers again, but the browser hasn't let a new connection through yet. */
  let back = $state(false);
  /** It connected, but has never had an answer. */
  let mute = $state(false);
  /** Another tab here is running a speed test. */
  let elsewhere = $state(false);

  const paused = $derived(testing || elsewhere);
  const shown = $derived(watches[0]);
  const time = (at: number) => new Date(at).toLocaleTimeString();
  /** Is the session on show the one under way? */
  const live = $derived(worker !== null && shown !== undefined && shown.start === started);
  /** When the dropout that is still going on began. */
  const since = $derived(live && !paused ? shown?.since : undefined);
  const brief = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" });
  /** The session under way, as it was last saved. */
  let kept: Watch | undefined;
  /** Which of the earlier sessions are open. */
  let opened = $state<Record<number, boolean>>({});

  function start() {
    problem = "";
    started = 0;
    finished = false;
    gone = null;
    waking = restarting = back = mute = false;
    let loaded = false;
    const w = new Worker(new URL("./monitor.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<FromMonitor>) => {
      const { watch, failed, blocked } = e.data;
      loaded = true;
      if (failed) {
        problem = "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
        w.terminate();
        worker = null;
        return;
      }
      // The same watch each time, only longer.
      if (watch.pings > 0) {
        const save = worker !== w || blocked || worthSaving(kept, watch); // always its last words
        if (save) kept = watch;
        onchange([watch, ...watches.filter((w) => w.start !== watch.start)], save);
      }
      if (worker !== w) return; // last words, maybe with another one running already
      if (blocked) {
        problem = blockedText;
        w.terminate();
        worker = null;
        return;
      }
      waking = e.data.waking === true;
      restarting = e.data.restarting === true;
      back = e.data.back === true;
      mute = watch.pings === 0 && watch.since !== undefined && watch.end - watch.since > 10_000;
      if (watch.pings > 0) started = watch.start;
      if (watch.end - watch.start > HOURS * 3_600_000) {
        stop();
        finished = true;
      }
    };
    w.onerror = () => {
      if (live && shown) onchange([cutOff(shown), ...watches.slice(1)], true); // nothing will end its dropout now
      problem = loaded ? "The monitor stopped unexpectedly." : "The monitor couldn't start. The site may have been updated since you opened it, so reload the page and try again.";
      w.terminate(); // an error alone doesn't end it
      worker = null;
    };
    worker = w;
    if (paused) tell("pause");
  }
  async function clear() {
    finished = false;
    problem = "";
    gone = watches;
    onchange([], true);
    await tick();
    undoButton?.focus({ preventScroll: true }); // the one just pressed disappears
  }
  function undo() {
    if (gone) onchange(gone, true);
    gone = null;
    button?.focus({ preventScroll: true });
  }
  const tell = (m: ToMonitor) => worker?.postMessage(m);
  function stop() {
    const w = worker;
    tell("stop");
    worker = null;
    setTimeout(() => w?.terminate(), 1000); // after its last words
  }
  $effect(() => {
    if (worker) tell(paused ? "pause" : "resume");
  });
  // A speed test in another tab fills the same connection, so tabs tell each other.
  $effect(() => (worker ? hearTests((on) => (elsewhere = on)) : undefined));
  // A new copy, or what was saved last would count as newer, which doesn't know that a dropout goes on.
  function save() {
    if (live && shown) onchange([{ ...shown }, ...watches.slice(1)], true);
  }
  /** The page may be closed because nothing loads any more. */
  function leave() {
    kept = undefined; // if Back brings the page back, the dropout may go on
    save();
  }
  $effect(() => {
    if (!worker) return;
    const end = keepAwake((held) => (awake = held));
    return () => {
      end();
      awake = false;
    };
  });
  const deaf = $derived(paused || waking || restarting || back || !started);
  const pressed = $derived(shown?.froze?.at(-1));
  /** Trouble is known at once; no trouble only after a check that is under way. */
  const frozen = $derived(
    !shown || pressed === undefined ? ""
    : worker && !seenAt(shown, pressed) && shown.end < pressed + AFTER ? "Checking…"
    : `${time(pressed)}: ${frozeText(shown, pressed)}`,
  );
  const outages = $derived(realOutages(found?.outages ?? []).filter((o) => !o.offline));
  const status = $derived(problem || (worker ? (testing ? "Paused during the speed test."
    : elsewhere ? "Paused during a speed test in another tab."
    : since !== undefined ? "No answer right now."
    : waking ? "Reconnecting after sleep."
    : restarting ? "This site is restarting. Reconnecting."
    : back ? "This site answers again. Reconnecting."
    : mute ? "No answer yet. Something may be blocking WebSockets."
    : "Watching.") : finished ? `Finished after ${HOURS} hours.` : ""));
  $effect(() => report({
    on: worker ? (paused ? "Paused" : "Watching") : "",
    news: problem ? "It stopped. Open this to see why" : monitorNews(worker && !started ? [] : watches, worker !== null),
    say: paused ? "" : status,
  }));
  onDestroy(() => worker?.terminate());
</script>

<svelte:window onpagehide={leave} />
<!-- A phone may end a hidden page without another word. -->
<svelte:document onvisibilitychange={() => { if (document.hidden) save(); }} />

<p class="note">
  <Words text={worker ? `${awake ? "Keep this page open and in view, and the screen stays on." : "Keep this page open and your device awake."} It stops ${live && shown ? `at ${brief(shown.start + HOURS * 3_600_000)}` : `after ${HOURS} hours`}.`
    : `Catches dropouts and lag that a speed test misses. It checks every 2 seconds, uses very little data and stops after ${HOURS} hours. Keep this page open and your device awake.`} />
</p>
<div class="row">
  <button class="quiet" bind:this={button} onclick={once(() => (worker ? stop() : start()))} onkeydown={held}><Words text={worker ? "Stop watching" : "Start watching"} /></button>
  <span class="state">
    {#if worker}<i class={{ dot: true, down: since !== undefined, idle: paused || waking || restarting || back || mute }}></i>{/if}
    <span role="status"><Words text={status || (gone && !shown ? "Monitor history deleted." : "")} /></span>
    {#if since !== undefined && shown}<span class="note"><Words text={`${lasted(shown.end - since)} so far`} /></span>{/if}
  </span>
  {#if gone && !shown}<button class="quiet" bind:this={undoButton} onclick={undo}>Undo</button>{/if}
</div>
{#if worker}
  <div class="row">
    <!-- Never off, only faded, so that a pause doesn't take the keyboard's place away. -->
    <button class="quiet froze" aria-disabled={deaf} onclick={() => { if (!deaf) tell("froze"); }}>It just froze</button>
    <span class={{ answer: live && frozen !== "" }} role="status"><Words text={live ? frozen : ""} /></span>
  </div>
  <p class="note">Press it when a call or game freezes, on this device or another one here. Losses between two checks are missed, and trouble at this site looks the same as trouble at home.</p>
{/if}

{#if shown}
  {#if !live}<h3><Words text={`Last session, ${dateTime(shown.start)}`} /></h3>{/if}
  <Watched watch={shown} {since} {live} {outages} bind:all />
  <p class="note">A dropout can also be this site's server or its proxy restarting. If other sites kept working at that time, it wasn't your connection.</p>
  <div class="row">
    {#if shown.drops.length > 8}<button class="quiet" onclick={() => (all = !all)}><Words text={all ? "Show latest 8" : `Show all ${shown.drops.length}`} /></button>{/if}
    {#if !worker}<button class="quiet" onclick={clear}>Delete monitor history</button>{/if}
  </div>
  {#if watches.length > 1}
    <details>
      <summary><Words text={`Earlier sessions (${watches.length - 1})`} /></summary>
      <ul>
        {#each watches.slice(1) as w (w.start)}
          <li>
            <details bind:open={opened[w.start]}>
              <summary>{dateTime(w.start)}: {watchText([w])} {frozeCount(w, outages)}</summary>
              {#if opened[w.start]}<Watched watch={w} {outages} all />{/if}
            </details>
          </li>
        {/each}
      </ul>
      {#if watches.length >= MAX_WATCHES}<p>Only the latest {MAX_WATCHES} sessions are kept.</p>{/if}
    </details>
  {/if}
{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .froze { min-height: 3.5rem; padding-inline: 1.75rem; font-size: 1.125rem; font-weight: 600; }
  .state { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; }
  .dot { width: 0.625rem; height: 0.625rem; border-radius: 50%; background: var(--good); }
  .dot.idle { background: var(--axis); }
  .dot.down { border-radius: 1.5px; background: var(--poor); }
  .answer { flex: 1 1 14rem; max-width: 32rem; padding-left: 0.75rem; border-left: 4px solid var(--axis); }
  h3 { margin: 1.25rem 0 0; font-size: 1rem; font-weight: 600; }
  details { font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.625rem; }
  ul { margin: 0; padding: 0; list-style: none; }
  li + li { border-top: 1px solid var(--grid); }
</style>
