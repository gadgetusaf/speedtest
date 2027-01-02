<script lang="ts">
  import { cutText, type Drop, frozeCount, lasted, tally, type Watch, watchText } from "./drops.ts";
  import { dateTime, ms } from "./format.ts";
  import Words from "./Words.svelte";

  interface Props {
    watch: Watch;
    /** When the dropout that is still going on began. */
    since?: number;
    /** Is it the one under way? */
    live?: boolean;
    /** What the problem finder saw. */
    outages: { start: number; end: number }[];
    /** Every event is listed, not only the latest. */
    all?: boolean;
  }
  let { watch, since, live = false, outages, all = $bindable(false) }: Props = $props();

  let width = $state(600);
  const events = $derived(watch.drops.toReversed());
  const sum = $derived(tally([watch]));
  const matched = $derived(frozeCount(watch, outages));
  const time = (at: number) => new Date(at).toLocaleTimeString();
  const x = (at: number) => ((at - watch.start) / Math.max(1, watch.end - watch.start)) * width;
  const wide = (d: Pick<Drop, "start" | "end">) => Math.max(3, x(d.end) - x(d.start));
  const count = (n: number) => n.toLocaleString("en-US");
  const what = (d: Drop) => (d.kind === "spike" ? `Ping up to ${ms(d.worst!)} ms` : d.offline ? "Dropout, this device was offline" : "Dropout");
  /** Nothing is cut from a session while it is open here. */
  const left = $derived(live ? "" : cutText(watch, dateTime));
  /** Before this, an empty timeline doesn't mean that nothing happened. */
  const known = $derived(left ? Math.min(width, Math.max(0, x(watch.drops[0]!.start))) : 0);
</script>

<!-- The tiles say the same at a glance; the sentence is for screen readers. -->
<p class="spoken"><Words text={`${watchText([watch])}${watch.usual ? ` Usual ping ${ms(watch.usual)} ms.` : ""}`} /></p>
<div class="tiles" aria-hidden="true">
  <div><span>Dropouts</span><b translate="no" class={{ bad: sum.dropouts > 0 || since !== undefined }}>{count(sum.dropouts)}</b><span><Words text={since !== undefined ? "and one right now" : sum.dropouts ? `${lasted(sum.time)} in total` : ""} /></span></div>
  <div><span>Lag spikes</span><b translate="no">{count(sum.spikes)}</b><span><Words text={sum.worst ? `up to ${ms(sum.worst)} ms` : ""} /></span></div>
  <div><span>Usual ping</span><b translate="no">{watch.usual ? `${ms(watch.usual)} ms` : "–"}</b></div>
  <div><span>Time watched</span><b><Words text={lasted(Math.max(0, watch.end - watch.start - watch.paused))} /></b></div>
</div>
{#if matched}<p><Words text={matched} /></p>{/if}
<div class="plot" bind:clientWidth={width}>
  <svg {width} height="44" role="img" aria-label="Timeline of dropouts and lag spikes. The list below has each one.">
    <rect class="base" x={known} y="14" width={width - known} height="4" rx="2" />
    {#if known}<rect class="base gone" y="14" width={known} height="4" rx="2" />{/if}
    {#each watch.drops as d (d.start + d.kind)}
      <rect class={d.kind} x={Math.min(width - wide(d), x(d.start))} y={d.kind === "dropout" ? 2 : 8} width={wide(d)} height={d.kind === "dropout" ? 28 : 16} rx="1.5" />
    {/each}
    {#if since !== undefined}
      <rect class="dropout" x={Math.min(width - wide({ start: since, end: watch.end }), x(since))} y="2" width={wide({ start: since, end: watch.end })} height="28" rx="1.5" />
    {/if}
    {#each watch.froze ?? [] as at}<path class="press" d="M{Math.min(width - 4, Math.max(4, x(at)))} 7v23m-4-30h8l-4 7z" />{/each}
    <text y="42">{time(watch.start)}</text><text class="end" x={width} y="42">{time(watch.end)}</text>
  </svg>
</div>
{#if events.length || watch.froze?.length}
  <p class="legend">
    {#if events.length}<span><i class="dropout"></i>Dropout</span><span><i class="spike"></i>Lag spike</span>{/if}
    {#if watch.froze?.length}<span><svg width="8" height="16" aria-hidden="true"><path class="press" d="M4 7v9m-4-16h8l-4 7z" /></svg>You said it froze</span>{/if}
  </p>
{/if}
{#if events.length}
  <div class="scroll"><table>
    <thead><tr><th scope="col">Started</th><th scope="col">What happened</th><th scope="col">Lasted</th></tr></thead>
    <tbody>
      {#each all ? events : events.slice(0, 8) as d (d.start + d.kind)}
        <tr><th scope="row">{time(d.start)}</th><td><i class={d.kind}></i>{what(d)}</td><td>{d.end - d.start < 1500 ? "a moment" : lasted(d.end - d.start)}</td></tr>
      {/each}
    </tbody>
  </table></div>
{/if}
{#if left}<p class="note">{left}</p>{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .plot { margin-top: 0.75rem; min-width: 0; }
  svg { display: block; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .end { text-anchor: end; }
  .base { fill: var(--axis); }
  .gone { opacity: 0.35; }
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
  .spoken { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: 0.625rem; max-width: 46rem; margin-block: 0.75rem; }
  .tiles div { display: flex; flex-direction: column; min-width: 0; padding: 0.625rem 0.75rem; border: 1px solid var(--grid); border-radius: 0.875rem; }
  .tiles span { font-size: 0.8125rem; line-height: 1.4; color: var(--ink-2); }
  .tiles b { font-size: 1.25rem; font-weight: 600; line-height: 1.4; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .tiles .bad { font-weight: 700; color: var(--poor); }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
</style>
