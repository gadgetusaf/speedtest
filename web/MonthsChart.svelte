<script lang="ts">
  import { axisTicks, speed } from "./format.ts";
  import { type Month, monthName } from "./trends.ts";
  import { across, leave, outside, steer } from "./tap.ts";
  import Words from "./Words.svelte";

  /** Oldest first. */
  let { months }: { months: Month[] } = $props();
  const hint = $props.id();

  const HEIGHT = 150;
  const M = { top: 10, right: 4, bottom: 24, left: 46 };
  /** Room for a month's name. The last one is wider than its narrow bars, so it moves in from the edge. */
  const LABEL = 42;
  const SERIES = ["download", "upload"] as const;
  let width = $state(600);
  let hover = $state<number | null>(null);
  let tip = $state(0); // its width, rounded

  const ticks = $derived(axisTicks(Math.max(...months.flatMap((m) => [m.download, m.upload]))));
  const slot = $derived(Math.min(120, (width - M.left - M.right) / months.length));
  const bar = $derived(Math.max(3, Math.min(22, slot / 2 - 4)));
  const x = $derived((i: number) => M.left + slot * (i + 0.5));
  const y = $derived((v: number) => HEIGHT - M.bottom - (v / ticks.at(-1)!) * (HEIGHT - M.top - M.bottom));
  const at = $derived(hover === null ? undefined : months[hover]);

  /** Rounded at the top only; 2 px between the pair. */
  function shape(i: number, side: number, mbps: number): string {
    const [left, top, base] = [x(i) + (side ? 1 : -1 - bar), y(mbps), y(0)];
    const r = Math.min(4, bar / 2, base - top);
    return `M${left} ${base}V${top + r}q0 ${-r} ${r} ${-r}h${bar - 2 * r}q${r} 0 ${r} ${r}V${base}Z`;
  }
  function onmove(e: PointerEvent) {
    const i = Math.floor((across(e) - M.left) / slot);
    hover = i >= 0 && i < months.length ? i : null;
  }
</script>

<p class="title">Typical speed by month, at all hours, Mbps <span><i class="download"></i>Download</span> <span><i class="upload"></i>Upload</span></p>
<div class="plot" bind:clientWidth={width} {@attach outside(() => (hover = null))}>
  <span id={hint} hidden>The left and right arrow keys read each value.</span>
  <!-- Focusable so the arrow keys can read values, like the pointer does. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <svg viewBox="0 0 {width} {HEIGHT}" preserveAspectRatio="xMinYMid" role="img" aria-label="Typical download and upload speed for each month, in Mbps. The table below has every value." aria-describedby={hint} tabindex="0"
    onpointermove={onmove} onpointerdown={onmove} onpointerleave={leave(() => (hover = null))} onpointercancel={() => (hover = null)}
    onblur={() => (hover = null)} onkeydown={(e) => (hover = steer(e, hover, months.length - 1))}>
    <!-- Striped, so that color is never the only difference. -->
    <pattern id="stripes" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect class="upload" width="6" height="6" /><rect class="gap" width="2" height="6" /></pattern>
    {#each ticks as t (t)}
      <line class={t === 0 ? "axis" : "grid"} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
      <text class="ytick" x={M.left - 8} y={y(t)} dy="4">{t >= 10000 ? `${t / 1000}K` : t.toLocaleString("en-US")}</text>
    {/each}
    {#each months as m, i (m.month)}
      {#if slot >= 44 || (months.length - 1 - i) % 3 === 0}<text class="month" x={Math.min(x(i), width - LABEL / 2)} y={HEIGHT - 5}>{monthName(m.month, true)}</text>{/if}
      {#each SERIES as s, side (s)}<path class={[s, { dim: hover !== null && hover !== i }]} d={shape(i, side, m[s])} />{/each}
    {/each}
  </svg>
  <!-- Always here, so that screen readers hear what appears in it. -->
  <div class={{ tip: at }} role="status" bind:offsetWidth={tip} style:left="{Math.max(tip / 2 + 1, Math.min(width - tip / 2 - 1, x(hover ?? 0)))}px">
    {#if at}{#key at}
      <span>{monthName(at.month, true)}, {at.count} {at.count === 1 ? "test" : "tests"}</span>
      <span>Down <b>{speed(at.download)}</b>, up <b>{speed(at.upload)}</b></span>
    {/key}{/if}
  </div>
</div>
<details>
  <summary>Show as a table</summary>
  <div class="scroll"><table>
    <thead><tr><th scope="col">Month</th><th scope="col">Down Mbps</th><th scope="col">Up Mbps</th><th scope="col">Tests</th></tr></thead>
    <tbody>
      {#each months as m (m.month)}
        <tr><th scope="row">{monthName(m.month, true)}</th><td translate="no">{speed(m.download)}</td><td translate="no">{speed(m.upload)}</td><td translate="no">{m.count}</td></tr>
      {/each}
    </tbody>
  </table></div>
</details>

<style>
  .title { font-size: 0.875rem; color: var(--ink-2); margin-top: 0.75rem; }
  .plot { position: relative; margin-top: 0.5rem; min-width: 0; }
  svg { display: block; width: 100%; touch-action: pan-y pinch-zoom; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytick { text-anchor: end; }
  .grid { stroke: var(--grid); }
  .axis { stroke: var(--axis); }
  .month { text-anchor: middle; }
  path.download, i.download { fill: var(--download); background: var(--download); }
  path.upload { fill: url(#stripes); stroke: var(--upload); }
  rect.upload { fill: var(--upload); }
  rect.gap { fill: var(--surface); }
  i.upload { background: repeating-linear-gradient(45deg, var(--surface) 0 1.5px, var(--upload) 1.5px 4.5px); border: 1px solid var(--upload); }
  .title span { display: inline-block; margin-right: 0.75rem; white-space: nowrap; }
  .title i { display: inline-block; width: 10px; height: 10px; margin-right: 0.4rem; border-radius: 2px; }
  .dim { opacity: 0.5; }
  .tip {
    position: absolute; top: 0; transform: translateX(-50%); pointer-events: none;
    padding: 0.4rem 0.6rem; border-radius: 6px; font-size: 0.8125rem; line-height: 1.4; white-space: nowrap;
    background: var(--surface); color: var(--ink-2); box-shadow: 0 0 0 1px var(--axis), 0 4px 12px #0002;
  }
  .tip span { display: block; }
  .tip b { color: var(--ink); }
  details { margin-block: 0.5rem 0.75rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.6rem; }
  table { width: 100%; max-width: 30rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.3rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
</style>
