<script lang="ts">
  import { axisTicks, speed } from "./format.ts";
  import { byHour, hourName } from "./hours.ts";
  import type { Entry } from "./record.ts";

  let { entries, table = true }: { entries: Entry[]; table?: boolean } = $props();

  const HEIGHT = 170;
  const M = { top: 10, right: 4, bottom: 24, left: 46 };
  let width = $state(600);
  let hover = $state<number | null>(null);

  const hours = $derived(byHour(entries));
  const ticks = $derived(axisTicks(Math.max(...hours.map((h) => h.download))));
  const slot = $derived((width - M.left - M.right) / 24);
  const bar = $derived(Math.max(2, Math.min(24, slot - 2)));
  const x = $derived((h: number) => M.left + slot * (h + 0.5));
  const y = $derived((v: number) => HEIGHT - M.bottom - (v / ticks.at(-1)!) * (HEIGHT - M.top - M.bottom));
  const at = $derived(hover === null ? undefined : hours[hover]);
  const tests = (n: number) => `${n} ${n === 1 ? "test" : "tests"}`;

  /** Rounded at the top only. */
  function shape(h: number, mbps: number): string {
    const [left, top, base] = [x(h) - bar / 2, y(mbps), y(0)];
    const r = Math.min(4, bar / 2, base - top);
    return `M${left} ${base}V${top + r}q0 ${-r} ${r} ${-r}h${bar - 2 * r}q${r} 0 ${r} ${r}V${base}Z`;
  }
  function onmove(e: PointerEvent) {
    hover = Math.max(0, Math.min(23, Math.floor((e.offsetX - M.left) / slot)));
  }
</script>

<p class="title">Typical download by hour, Mbps</p>
<div class="plot" bind:clientWidth={width}>
  <svg viewBox="0 0 {width} {HEIGHT}" preserveAspectRatio="xMinYMid" role="img" aria-label="Typical download speed for each hour of the day, in Mbps." onpointermove={onmove} onpointerdown={onmove} onpointerleave={() => (hover = null)}>
    {#each ticks as t (t)}
      <line class={t === 0 ? "axis" : "grid"} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
      <text class="ytick" x={M.left - 8} y={y(t)} dy="4">{t >= 10000 ? `${t / 1000}K` : t.toLocaleString("en-US")}</text>
    {/each}
    {#each [0, 6, 12, 18] as h (h)}<text x={x(h) - bar / 2} y={HEIGHT - 5}>{hourName(h)}</text>{/each}
    {#each hours as h (h.hour)}
      {#if h.count}<path class={{ dim: hover !== null && hover !== h.hour }} d={shape(h.hour, h.download)} />{/if}
    {/each}
  </svg>
  {#if at}
    <div class="tip" style:left="{Math.max(80, Math.min(width - 84, x(at.hour)))}px">
      <span>{hourName(at.hour)} to {hourName((at.hour + 1) % 24)}</span>
      {#if at.count}<span><b>{speed(at.download)}</b> Mbps, {tests(at.count)}</span>{:else}<span>No tests</span>{/if}
    </div>
  {/if}
</div>
{#if table}
  <details>
    <summary>Show as a table</summary>
    <table>
      <thead><tr><th scope="col">Hour</th><th scope="col">Down Mbps</th><th scope="col">Up Mbps</th><th scope="col">Tests</th></tr></thead>
      <tbody>
        {#each hours.filter((h) => h.count) as h (h.hour)}
          <tr><th scope="row">{hourName(h.hour)}</th><td>{speed(h.download)}</td><td>{speed(h.upload)}</td><td>{h.count}</td></tr>
        {/each}
      </tbody>
    </table>
  </details>
{/if}

<style>
  .title { font-size: 0.875rem; color: var(--ink-2); margin-top: 0.75rem; }
  .plot { position: relative; margin-top: 0.5rem; min-width: 0; }
  svg { display: block; width: 100%; touch-action: pan-y; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytick { text-anchor: end; }
  .grid { stroke: var(--grid); }
  .axis { stroke: var(--axis); }
  path { fill: var(--download); }
  .dim { opacity: 0.5; }
  .tip {
    position: absolute; top: 0; transform: translateX(-50%); pointer-events: none;
    padding: 0.4rem 0.6rem; border-radius: 6px; font-size: 0.8125rem; line-height: 1.4; white-space: nowrap;
    background: var(--surface); color: var(--ink-2); box-shadow: 0 0 0 1px var(--axis), 0 4px 12px #0002;
  }
  .tip span { display: block; }
  .tip b { color: var(--ink); }
  /* A phone's narrow chart would otherwise fill half the page. */
  @media print { svg { max-height: 150px; } }
  details { margin-top: 0.5rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.4rem; }
  table { width: 100%; max-width: 30rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.3rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
</style>
