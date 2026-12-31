<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { keepAwake } from "./awake.ts";
  import { dateTime, ms } from "./format.ts";
  import { AFTER, cutOff, type Drop, dropouts, frozeCount, frozeText, lasted, seenAt, type Watch, watchText } from "./drops.ts";
  import { type Found, realOutages } from "./finder.ts";
  import { monitorNews, type State } from "./tools.ts";
  import type { FromMonitor, ToMonitor } from "./monitor.worker.ts";

  interface Props {
    /** Newest first. */
    watches: Watch[];
    /** What the problem finder saw, if its results were opened. */
    found: Found | null;
    onchange: (w: Watch[]) => void;
    /** A speed test fills the connection, which would look like trouble. */
    testing: boolean;
    report: (s: State) => void;
  }
  let { watches, found, onchange, testing, report }: Props = $props();

  const HOURS = 12;
  let worker = $state.raw<Worker | null>(null);
  let problem = $state("");
  let width = $state(600);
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
  /** It connected, but has never had an answer. */
  let mute = $state(false);
  /** Another tab here is running a speed test. */
  let elsewhere = $state(false);

  const paused = $derived(testing || elsewhere);
  const shown = $derived(watches[0]);
  const events = $derived((shown?.drops ?? []).toReversed());
  const time = (at: number) => new Date(at).toLocaleTimeString();
  const x = (at: number) => ((at - shown!.start) / Math.max(1, shown!.end - shown!.start)) * width;
  const wide = (d: Pick<Drop, "start" | "end">) => Math.max(3, x(d.end) - x(d.start));
  /** Is the session on show the one under way? */
  const live = $derived(worker !== null && shown !== undefined && shown.start === started);
  /** When the dropout that is still going on began. */
  const since = $derived(live && !paused ? shown?.since : undefined);
  const out = $derived(shown ? dropouts([shown]) : []);
  const worst = $derived(Math.max(0, ...events.map((d) => d.worst ?? 0)));
  const count = (n: number) => n.toLocaleString("en-US");
  const brief = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" });
  const what = (d: Drop) => (d.kind === "spike" ? `Ping up to ${ms(d.worst!)} ms` : d.offline ? "Dropout, this device was offline" : "Dropout");

  function start() {
    problem = "";
    started = 0;
    finished = false;
    gone = null;
    waking = mute = false;
    let loaded = false;
    const w = new Worker(new URL("./monitor.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<FromMonitor>) => {
      const { watch, failed } = e.data;
      loaded = true;
      if (failed) {
        problem = "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
        w.terminate();
        worker = null;
        return;
      }
      // The same watch each time, only longer.
      if (watch.pings > 0) onchange([watch, ...watches.filter((w) => w.start !== watch.start)]);
      if (worker !== w) return; // last words, maybe with another one running already
      waking = e.data.waking === true;
      mute = watch.pings === 0 && watch.since !== undefined && watch.end - watch.since > 10_000;
      if (watch.pings > 0) started = watch.start;
      if (watch.end - watch.start > HOURS * 3_600_000) {
        stop();
        finished = true;
      }
    };
    w.onerror = () => {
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
    onchange([]);
    await tick();
    undoButton?.focus({ preventScroll: true }); // the one just pressed disappears
  }
  function undo() {
    if (gone) onchange(gone);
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
  const CHANNEL = "speedtest.testing";
  const me = Math.random();
  $effect(() => {
    if (!worker || !("BroadcastChannel" in window)) return;
    const tabs = new BroadcastChannel(CHANNEL);
    let limit: ReturnType<typeof setTimeout> | undefined;
    tabs.onmessage = ({ data }) => {
      if (typeof data?.on !== "boolean" || data.from === me) return;
      clearTimeout(limit);
      elsewhere = data.on;
      // That tab may be closed before it says that it's done.
      if (elsewhere) limit = setTimeout(() => (elsewhere = false), 90_000);
    };
    return () => {
      tabs.close();
      clearTimeout(limit);
      elsewhere = false;
    };
  });
  $effect(() => {
    if (!testing || !("BroadcastChannel" in window)) return;
    const tabs = new BroadcastChannel(CHANNEL);
    tabs.postMessage({ from: me, on: true });
    return () => {
      tabs.postMessage({ from: me, on: false });
      tabs.close();
    };
  });
  /** The page may be closed because nothing loads any more. */
  function leave() {
    if (shown && since !== undefined) onchange([cutOff(shown), ...watches.slice(1)]);
  }
  $effect(() => {
    if (!worker) return;
    const end = keepAwake((held) => (awake = held));
    return () => {
      end();
      awake = false;
    };
  });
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

<p class="note">
  {#if worker}
    {awake ? "Keep this page open and in view, and the screen stays on." : "Keep this page open and your device awake."}
    It stops {live && shown ? `at ${brief(shown.start + HOURS * 3_600_000)}` : `after ${HOURS} hours`}.
  {:else}
    Catches dropouts and lag that a speed test misses. It checks every 2 seconds, uses very little data and stops after {HOURS} hours. Keep this page open and your device awake.
  {/if}
</p>
<div class="row">
  <button class="quiet" bind:this={button} onclick={() => (worker ? stop() : start())}>{worker ? "Stop watching" : "Start watching"}</button>
  <span class="state">
    {#if worker}<i class={{ dot: true, down: since !== undefined, idle: paused || waking || mute }}></i>{/if}
    <span role="status">{status || (gone && !shown ? "Monitor history deleted." : "")}</span>
    {#if since !== undefined && shown}<span class="note">{lasted(shown.end - since)} so far</span>{/if}
  </span>
  {#if gone && !shown}<button class="quiet" bind:this={undoButton} onclick={undo}>Undo</button>{/if}
</div>
{#if worker}
  <div class="row">
    <button class="quiet froze" disabled={paused || waking || !started} onclick={() => tell("froze")}>It just froze</button>
    <span class={{ answer: live && frozen !== "" }} role="status">{live ? frozen : ""}</span>
  </div>
  <p class="note">Press it when a call or game freezes, on this device or another one here. Losses between two checks are missed, and trouble at this site looks the same as trouble at home.</p>
{/if}

{#if shown}
  {#if !live}<h3>Last session, {dateTime(shown.start)}</h3>{/if}
  <!-- The tiles say the same at a glance; the sentence is for screen readers. -->
  <p class="spoken">{watchText([shown])}{shown.usual ? ` Usual ping ${ms(shown.usual)} ms.` : ""}</p>
  <div class="tiles" aria-hidden="true">
    <div><span>Dropouts</span><b class={{ bad: out.length > 0 || since !== undefined }}>{count(out.length)}</b><span>{since !== undefined ? "and one right now" : out.length ? `${lasted(out.reduce((t, d) => t + d.end - d.start, 0))} in total` : ""}</span></div>
    <div><span>Lag spikes</span><b>{count(shown.drops.length - out.length)}</b><span>{worst ? `up to ${ms(worst)} ms` : ""}</span></div>
    <div><span>Usual ping</span><b>{shown.usual ? `${ms(shown.usual)} ms` : "–"}</b></div>
    <div><span>Time watched</span><b>{lasted(Math.max(0, shown.end - shown.start - shown.paused))}</b></div>
  </div>
  {#if shown.froze?.length}<p>{frozeCount(shown, outages)}</p>{/if}
  <div class="plot" bind:clientWidth={width}>
    <svg {width} height="44" role="img" aria-label="Timeline of dropouts and lag spikes. The list below has each one.">
      <rect class="base" y="14" {width} height="4" rx="2" />
      {#each shown.drops as d (d.start + d.kind)}
        <rect class={d.kind} x={Math.min(width - wide(d), x(d.start))} y={d.kind === "dropout" ? 2 : 8} width={wide(d)} height={d.kind === "dropout" ? 28 : 16} rx="1.5" />
      {/each}
      {#if since !== undefined}
        <rect class="dropout" x={Math.min(width - wide({ start: since, end: shown.end }), x(since))} y="2" width={wide({ start: since, end: shown.end })} height="28" rx="1.5" />
      {/if}
      {#each shown.froze ?? [] as at}<path class="press" d="M{Math.min(width - 4, Math.max(4, x(at)))} 7v23m-4-30h8l-4 7z" />{/each}
      <text y="42">{time(shown.start)}</text><text class="end" x={width} y="42">{time(shown.end)}</text>
    </svg>
  </div>
  {#if events.length || shown.froze?.length}
    <p class="legend">
      {#if events.length}<span><i class="dropout"></i>Dropout</span><span><i class="spike"></i>Lag spike</span>{/if}
      {#if shown.froze?.length}<span><svg width="8" height="16" aria-hidden="true"><path class="press" d="M4 7v9m-4-16h8l-4 7z" /></svg>You said it froze</span>{/if}
    </p>
  {/if}
  {#if events.length}
    <table>
      <thead><tr><th scope="col">Started</th><th scope="col">What happened</th><th scope="col">Lasted</th></tr></thead>
      <tbody>
        {#each all ? events : events.slice(0, 8) as d (d.start + d.kind)}
          <tr><th scope="row">{time(d.start)}</th><td><i class={d.kind}></i>{what(d)}</td><td>{d.end - d.start < 1500 ? "a moment" : lasted(d.end - d.start)}</td></tr>
        {/each}
      </tbody>
    </table>
  {/if}
  <p class="note">A dropout can also be this site's server or its proxy restarting. If other sites kept working at that time, it wasn't your connection.</p>
  <div class="row">
    {#if events.length > 8}<button class="quiet" onclick={() => (all = !all)}>{all ? "Show latest 8" : `Show all ${events.length}`}</button>{/if}
    {#if !worker}<button class="quiet" onclick={clear}>Delete monitor history</button>{/if}
  </div>
  {#if watches.length > 1}
    <details>
      <summary>Earlier sessions ({watches.length - 1})</summary>
      <ul>{#each watches.slice(1) as w (w.start)}<li>{dateTime(w.start)}: {watchText([w])} {frozeCount(w, outages)}</li>{/each}</ul>
    </details>
  {/if}
{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .froze { min-height: 3.5rem; padding-inline: 1.75rem; font-size: 1.125rem; font-weight: 600; }
  .plot { margin-top: 0.75rem; min-width: 0; }
  svg { display: block; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .end { text-anchor: end; }
  .base { fill: var(--axis); }
  rect.dropout { fill: var(--poor); }
  rect.spike { fill: var(--fair); }
  .press { fill: var(--ink); stroke: var(--ink); stroke-width: 1; }
  .legend { margin-top: 0.5rem; display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; font-size: 0.875rem; color: var(--ink-2); }
  .legend span { display: inline-flex; align-items: center; gap: 0.4rem; }
  i { display: inline-block; flex: none; width: 4px; border-radius: 1.5px; }
  i.dropout { height: 16px; background: var(--poor); }
  i.spike { height: 9px; background: var(--fair); }
  td i { margin-right: 0.5rem; }
  td i.dropout { vertical-align: -0.15em; }
  td i.spike { vertical-align: 0.05em; }
  .state { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; }
  .dot { width: 0.625rem; height: 0.625rem; border-radius: 50%; background: var(--good); }
  .dot.idle { background: var(--axis); }
  .dot.down { border-radius: 1.5px; background: var(--poor); }
  .answer { flex: 1 1 14rem; max-width: 32rem; padding-left: 0.75rem; border-left: 4px solid var(--axis); }
  h3 { margin: 1.25rem 0 0; font-size: 1rem; font-weight: 600; }
  .spoken { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: 0.625rem; max-width: 46rem; margin-block: 0.75rem; }
  .tiles div { display: flex; flex-direction: column; min-width: 0; padding: 0.625rem 0.75rem; border: 1px solid var(--grid); border-radius: 0.875rem; }
  .tiles span { font-size: 0.8125rem; line-height: 1.4; color: var(--ink-2); }
  .tiles b { font-size: 1.25rem; font-weight: 600; line-height: 1.4; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .tiles .bad { color: var(--poor); }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
  details { font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.625rem; }
  ul { margin: 0; padding-left: 1.25rem; }
</style>
