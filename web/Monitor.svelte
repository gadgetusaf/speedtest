<script lang="ts">
  import { onDestroy } from "svelte";
  import { dateTime, ms } from "./format.ts";
  import { type Drop, lasted, type Watch, watchText } from "./drops.ts";
  import { monitorNews, type State } from "./tools.ts";
  import type { FromMonitor, ToMonitor } from "./monitor.worker.ts";

  interface Props {
    /** Newest first. */
    watches: Watch[];
    onchange: (w: Watch[]) => void;
    /** A speed test fills the connection, which would look like trouble. */
    testing: boolean;
    report: (s: State) => void;
  }
  let { watches, onchange, testing, report }: Props = $props();

  const HOURS = 12;
  let worker = $state.raw<Worker | null>(null);
  let problem = $state("");
  let width = $state(600);
  let all = $state(false);
  let started = $state(0);
  let button = $state<HTMLElement>();

  const shown = $derived(watches[0]);
  const events = $derived((shown?.drops ?? []).toReversed());
  const time = (at: number) => new Date(at).toLocaleTimeString();
  const x = (at: number) => ((at - shown!.start) / Math.max(1, shown!.end - shown!.start)) * width;
  const wide = (d: Drop) => Math.max(3, x(d.end) - x(d.start));
  const what = (d: Drop) => (d.kind === "spike" ? `Ping up to ${ms(d.worst!)} ms` : d.offline ? "Dropout, this device was offline" : "Dropout");

  function start() {
    problem = "";
    started = 0;
    const w = new Worker(new URL("./monitor.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<FromMonitor>) => {
      const { watch, failed } = e.data;
      if (failed) {
        problem = "Couldn't connect to the monitor. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
        w.terminate();
        worker = null;
        return;
      }
      if (watch.pings === 0) return;
      // The same watch each time, only longer.
      onchange([watch, ...watches.filter((w) => w.start !== watch.start)]);
      started = watch.start;
      if (worker && watch.end - watch.start > HOURS * 3_600_000) stop();
    };
    w.onerror = () => {
      problem = "The monitor stopped unexpectedly.";
      w.terminate(); // an error alone doesn't end it
      worker = null;
    };
    worker = w;
    if (testing) tell("pause");
  }
  function clear() {
    onchange([]);
    button?.focus({ preventScroll: true }); // the one just pressed disappears
  }
  const tell = (m: ToMonitor) => worker?.postMessage(m);
  function stop() {
    const w = worker;
    tell("stop");
    worker = null;
    setTimeout(() => w?.terminate(), 1000); // after its last words
  }
  $effect(() => {
    if (worker) tell(testing ? "pause" : "resume");
  });
  const status = $derived(problem || (worker ? (testing ? "Paused during the speed test." : shown?.since && shown.start === started ? "No answer right now." : "Watching.") : ""));
  $effect(() => report({
    on: worker ? (testing ? "Paused" : "Watching") : "",
    news: problem ? "It stopped. Open this to see why" : monitorNews(worker && !started ? [] : watches, worker !== null),
    say: testing ? "" : status,
  }));
  onDestroy(() => worker?.terminate());
</script>

<p class="note">
  Catches dropouts and lag that a speed test misses, by checking the connection every 2 seconds. Uses very little data. Keep this page open and your device awake; it stops after {HOURS} hours.
</p>
<div class="row">
  <button class="quiet" bind:this={button} onclick={() => (worker ? stop() : start())}>{worker ? "Stop watching" : "Start watching"}</button>
  <span class="note" role="status">{status}</span>
</div>

{#if shown}
  <p>{watchText([shown])}{shown.usual ? ` Usual ping ${ms(shown.usual)} ms.` : ""}</p>
  <div class="plot" bind:clientWidth={width}>
    <svg {width} height="44" role="img" aria-label="Timeline of dropouts and lag spikes. The list below has each one.">
      <rect class="base" y="14" {width} height="4" rx="2" />
      {#each shown.drops as d (d.start + d.kind)}
        <rect class={d.kind} x={Math.min(width - wide(d), x(d.start))} y={d.kind === "dropout" ? 2 : 8} width={wide(d)} height={d.kind === "dropout" ? 28 : 16} rx="1.5" />
      {/each}
      <text y="42">{time(shown.start)}</text><text class="end" x={width} y="42">{time(shown.end)}</text>
    </svg>
  </div>
  {#if events.length}
    <p class="legend"><i class="dropout"></i>Dropout <i class="spike"></i>Lag spike</p>
    <table>
      <thead><tr><th scope="col">Started</th><th scope="col">What happened</th><th scope="col">Lasted</th></tr></thead>
      <tbody>
        {#each all ? events : events.slice(0, 8) as d (d.start + d.kind)}
          <tr><th scope="row">{time(d.start)}</th><td>{what(d)}</td><td>{d.end - d.start < 1500 ? "a moment" : lasted(d.end - d.start)}</td></tr>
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
      <ul>{#each watches.slice(1) as w (w.start)}<li>{dateTime(w.start)}: {watchText([w])}</li>{/each}</ul>
    </details>
  {/if}
{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .plot { margin-top: 0.75rem; min-width: 0; }
  svg { display: block; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .end { text-anchor: end; }
  .base { fill: var(--axis); }
  rect.dropout { fill: var(--poor); }
  rect.spike { fill: var(--fair); }
  .legend { margin-top: 0.5rem; display: flex; align-items: center; gap: 0.4rem; font-size: 0.875rem; color: var(--ink-2); }
  .legend i { width: 4px; border-radius: 1.5px; }
  .legend .dropout { height: 16px; background: var(--poor); }
  .legend .spike { height: 9px; margin-left: 0.75rem; background: var(--fair); }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
  details { font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.4rem; }
  ul { margin: 0; padding-left: 1.25rem; }
</style>
