<script lang="ts">
  import { axisTicks, dateTime, speed } from "./format.ts";
  import type { Entry } from "./record.ts";
  import { across, leave, outside, steer } from "./tap.ts";
  import Words from "./Words.svelte";

  /** Newest first, as stored. */
  let { entries }: { entries: Entry[] } = $props();
  const hint = $props.id();

  const HEIGHT = 170;
  const M = { top: 10, right: 12, bottom: 24, left: 46 };
  const SERIES = [{ name: "Download", key: "download" }, { name: "Upload", key: "upload" }] as const;
  let width = $state(600);
  let hover = $state<number | null>(null);
  let tip = $state(0); // its width, rounded

  const shown = $derived(entries.slice(0, 30).reverse());
  const ticks = $derived(axisTicks(Math.max(...shown.flatMap((e) => [e.result.download, e.result.upload]))));
  const x = $derived((i: number) => M.left + (i / Math.max(1, shown.length - 1)) * (width - M.left - M.right));
  const y = $derived((v: number) => HEIGHT - M.bottom - (v / ticks.at(-1)!) * (HEIGHT - M.top - M.bottom));
  const path = (key: "download" | "upload") => shown.map((e, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(e.result[key]).toFixed(1)}`).join("");
  /** Thirty dots on a phone would run together, so there they are smaller. */
  const small = $derived((width - M.left - M.right) / Math.max(1, shown.length - 1) < 14);
  /** Under the first and last test: their days, unless it is the same one. */
  const ends = $derived.by(() => {
    if (!shown.length) return ["", ""];
    const [a, b] = [new Date(shown[0]!.at), new Date(shown.at(-1)!.at)];
    if (a.toDateString() === b.toDateString()) return ["Oldest", "Newest"];
    const form: Intl.DateTimeFormatOptions = a.getFullYear() === b.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", year: "numeric" };
    return [a, b].map((d) => d.toLocaleDateString(undefined, form));
  });
  const at = $derived(hover === null ? undefined : shown[hover]);

  function onmove(e: PointerEvent) {
    const i = Math.round(((across(e) - M.left) / (width - M.left - M.right)) * (shown.length - 1));
    hover = Math.max(0, Math.min(shown.length - 1, i));
  }
</script>

<div class="legend">
  <span><Words text={`Last ${shown.length} tests, Mbps`} /></span>
  {#each SERIES as s (s.key)}<span><i class={s.key}></i>{s.name}</span>{/each}
</div>
<div class="plot" bind:clientWidth={width} {@attach outside(() => (hover = null))}>
  <span id={hint} hidden>The left and right arrow keys read each value.</span>
  <!-- Focusable so the arrow keys can read values, like the pointer does. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <svg {width} height={HEIGHT} role="img" aria-label="Download and upload speed for your last {shown.length} tests, in Mbps. The table below has every value." aria-describedby={hint} tabindex="0"
    onpointermove={onmove} onpointerdown={onmove} onpointerleave={leave(() => (hover = null))} onpointercancel={() => (hover = null)}
    onblur={() => (hover = null)} onkeydown={(e) => (hover = steer(e, hover, shown.length - 1))}>
    {#each ticks as t (t)}
      <line class={t === 0 ? "axis" : "grid"} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
      <text class="ytick" x={M.left - 8} y={y(t)} dy="4">{t >= 10000 ? `${t / 1000}K` : t.toLocaleString("en-US")}</text>
    {/each}
    {#key ends.join()}<text x={M.left} y={HEIGHT - 5}>{ends[0]}</text>
    <text class="end" x={width - M.right} y={HEIGHT - 5}>{ends[1]}</text>{/key}
    {#if at && hover !== null}<line class="axis" x1={x(hover)} x2={x(hover)} y1={M.top} y2={y(0)} />{/if}
    {#each SERIES as s (s.key)}
      <path class={s.key} d={path(s.key)} />
      {#each shown as e, i (e.at)}<circle class={[s.key, { small }]} cx={x(i)} cy={y(e.result[s.key])} r={(small ? 2.5 : 4) + (hover === i ? 1.5 : 0)} />{/each}
    {/each}
  </svg>
  <!-- Always here, so that screen readers hear what appears in it. -->
  <div class={{ tip: at }} role="status" bind:offsetWidth={tip} style:left="{Math.max(tip / 2 + 1, Math.min(width - tip / 2 - 1, x(hover ?? 0)))}px">
    {#if at}{#key at}
      <span>{dateTime(at.at)}</span>
      {#if at.name}<span class="name">{at.name}</span>{/if}
      {#each SERIES as s (s.key)}<span><i class={s.key}></i><b>{speed(at.result[s.key])}</b> {s.name}</span>{/each}
    {/key}{/if}
  </div>
</div>

<style>
  .legend { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; margin-top: 1rem; font-size: 0.875rem; color: var(--ink-2); }
  .legend span, .tip span { display: flex; align-items: center; gap: 0.4rem; }
  i { width: 24px; height: 3px; border-radius: 2px; }
  i.download { background: var(--download); }
  /* Dashed, so that color is never the only difference. */
  i.upload { background: repeating-linear-gradient(90deg, var(--upload) 0 6px, transparent 6px 9px); }
  .plot { position: relative; margin-top: 0.5rem; min-width: 0; }
  svg { display: block; max-width: 100%; touch-action: pan-y pinch-zoom; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytick, .end { text-anchor: end; }
  .grid { stroke: var(--grid); }
  .axis { stroke: var(--axis); }
  path { fill: none; stroke-width: 2; stroke-linejoin: round; }
  path.download { stroke: var(--download); }
  path.upload { stroke: var(--upload); stroke-dasharray: 6 5; }
  circle { stroke: var(--surface); stroke-width: 2; }
  circle.small { stroke-width: 1; }
  circle.download { fill: var(--download); }
  circle.upload { fill: var(--upload); }
  .tip {
    position: absolute; top: 0; transform: translateX(-50%); pointer-events: none;
    padding: 0.4rem 0.6rem; border-radius: 6px; font-size: 0.8125rem; line-height: 1.4; white-space: nowrap;
    background: var(--surface); color: var(--ink-2); box-shadow: 0 0 0 1px var(--axis), 0 4px 12px #0002;
  }
  .tip .name { max-width: 14rem; white-space: normal; overflow-wrap: anywhere; }
  .tip b { color: var(--ink); }
</style>
