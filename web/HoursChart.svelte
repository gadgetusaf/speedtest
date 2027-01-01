<script lang="ts">
  import { axisTicks, speed } from "./format.ts";
  import { byHour, hourName, MIN_TESTS } from "./hours.ts";
  import type { Entry } from "./record.ts";
  import { across, leave, outside, steer } from "./tap.ts";
  import Words from "./Words.svelte";

  let { entries, table = true }: { entries: Entry[]; table?: boolean } = $props();
  const hint = $props.id();

  const HEIGHT = 170;
  const M = { top: 10, right: 4, bottom: 24, left: 46 };
  let width = $state(600);
  let hover = $state<number | null>(null);
  let tip = $state(0); // its width, rounded

  const hours = $derived(byHour(entries));
  const ticks = $derived(axisTicks(Math.max(...hours.map((h) => h.download))));
  const slot = $derived((width - M.left - M.right) / 24);
  const bar = $derived(Math.max(2, Math.min(24, slot - 2)));
  const x = $derived((h: number) => M.left + slot * (h + 0.5));
  const y = $derived((v: number) => HEIGHT - M.bottom - (v / ticks.at(-1)!) * (HEIGHT - M.top - M.bottom));
  /** One or two tests can be luck, so those bars look less sure. */
  const thin = (n: number) => n > 0 && n < MIN_TESTS;
  const at = $derived(hover === null ? undefined : hours[hover]);
  const tests = (n: number) => `${n} ${n === 1 ? "test" : "tests"}`;

  /** Rounded at the top only. */
  function shape(h: number, mbps: number): string {
    const [left, top, base] = [x(h) - bar / 2, y(mbps), y(0)];
    const r = Math.min(4, bar / 2, base - top);
    return `M${left} ${base}V${top + r}q0 ${-r} ${r} ${-r}h${bar - 2 * r}q${r} 0 ${r} ${r}V${base}Z`;
  }
  function onmove(e: PointerEvent) {
    hover = Math.max(0, Math.min(23, Math.floor((across(e) - M.left) / slot)));
  }
</script>

<p class="title"><Words text={`Typical download by hour, Mbps${hours.some((h) => thin(h.count)) ? `. Pale bars have fewer than ${MIN_TESTS} tests.` : ""}`} /></p>
<div class="plot" bind:clientWidth={width} {@attach outside(() => (hover = null))}>
  <span id={hint} hidden>The left and right arrow keys read each value.</span>
  <!-- Focusable so the arrow keys can read values, like the pointer does. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <svg viewBox="0 0 {width} {HEIGHT}" preserveAspectRatio="xMinYMid" role="img" aria-label="Typical download speed for each hour of the day, in Mbps." aria-describedby={hint} tabindex="0"
    onpointermove={onmove} onpointerdown={onmove} onpointerleave={leave(() => (hover = null))} onpointercancel={() => (hover = null)}
    onblur={() => (hover = null)} onkeydown={(e) => (hover = steer(e, hover, 23))}>
    {#each ticks as t (t)}
      <line class={t === 0 ? "axis" : "grid"} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
      <text class="ytick" x={M.left - 8} y={y(t)} dy="4">{t >= 10000 ? `${t / 1000}K` : t.toLocaleString("en-US")}</text>
    {/each}
    {#each [0, 6, 12, 18] as h (h)}<text x={x(h) - bar / 2} y={HEIGHT - 5}>{hourName(h)}</text>{/each}
    {#each hours as h (h.hour)}
      {#if h.count}<path class={{ thin: thin(h.count), dim: hover !== null && hover !== h.hour }} d={shape(h.hour, h.download)} />{/if}
    {/each}
  </svg>
  <!-- Always here, so that screen readers hear what appears in it. -->
  <div class={{ tip: at }} role="status" bind:offsetWidth={tip} style:left="{Math.max(tip / 2 + 1, Math.min(width - tip / 2 - 1, x(at?.hour ?? 0)))}px">
    {#if at}{#key at}
      <span>{hourName(at.hour)} to {hourName((at.hour + 1) % 24)}</span>
      {#if at.count}<span><b>{speed(at.download)}</b> Mbps, {tests(at.count)}</span>{:else}<span>No tests</span>{/if}
    {/key}{/if}
  </div>
</div>
{#if table}
  <details>
    <summary>Show as a table</summary>
    <div class="scroll"><table>
      <thead><tr><th scope="col">Hour</th><th scope="col">Down Mbps</th><th scope="col">Up Mbps</th><th scope="col">Tests</th></tr></thead>
      <tbody>
        {#each hours.filter((h) => h.count) as h (h.hour)}
          <tr><th scope="row">{hourName(h.hour)}</th><td translate="no">{speed(h.download)}</td><td translate="no">{speed(h.upload)}</td><td translate="no">{h.count}</td></tr>
        {/each}
      </tbody>
    </table></div>
  </details>
{/if}

<style>
  .title { font-size: 0.875rem; color: var(--ink-2); margin-top: 0.75rem; }
  .plot { position: relative; margin-top: 0.5rem; min-width: 0; }
  svg { display: block; width: 100%; touch-action: pan-y pinch-zoom; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytick { text-anchor: end; }
  .grid { stroke: var(--grid); }
  .axis { stroke: var(--axis); }
  path { fill: var(--download); }
  .thin { fill-opacity: 0.35; stroke: var(--download); }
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
  summary { cursor: pointer; padding-block: 0.6rem; }
  table { width: 100%; max-width: 30rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.3rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
</style>
