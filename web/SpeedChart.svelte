<script lang="ts">
  import { axisTicks, speed } from "./format.ts";
  import { across, leave, outside, steer } from "./tap.ts";

  export interface Point {
    /** Seconds since data started flowing. */
    s: number;
    mbps: number;
  }
  interface Props {
    download: Point[];
    upload: Point[];
    warmup: number;
    /** Seconds a direction can take. */
    length: number;
    /** The test is over, so no more readings will come. */
    ended?: boolean;
    /** Only this direction was tested. */
    only?: "download" | "upload";
  }
  let { download, upload, warmup, length, ended = false, only }: Props = $props();

  const HEIGHT = 220;
  const M = { top: 12, right: 10, bottom: 26, left: 46 };
  let width = $state(600);
  let hover = $state<number | null>(null);
  let tip = $state(0); // its width, rounded

  const series = $derived([
    { name: "Download", key: "download", points: download },
    { name: "Upload", key: "upload", points: upload },
  ].filter((s) => !only || s.key === only));
  const ticks = $derived(axisTicks(Math.max(...download.map((p) => p.mbps), ...upload.map((p) => p.mbps), 0)));
  const top = $derived(ticks.at(-1)!);
  const empty = $derived(download.length === 0 && upload.length === 0);
  /** Most tests end early; then the chart ends with them, instead of being half empty.
   * One on a slow line can take longer than planned, and the chart with it. */
  const end = $derived.by(() => {
    const last = Math.max(0, ...download.map((p) => p.s), ...upload.map((p) => p.s));
    return Math.max(ended && last > 0 ? warmup + 1 : length, Math.ceil(last - 0.25));
  });
  const x = $derived((s: number) => M.left + (Math.min(s, end) / end) * (width - M.left - M.right));
  const y = $derived((v: number) => HEIGHT - M.bottom - (v / top) * (HEIGHT - M.top - M.bottom));
  const line = (points: Point[]) => points.map((p, i) => `${i ? "L" : "M"}${x(p.s).toFixed(1)} ${y(p.mbps).toFixed(1)}`).join("");
  const area = (points: Point[]) => `${line(points)}L${x(points.at(-1)!.s)} ${y(0)}L${x(points[0]!.s)} ${y(0)}Z`;

  /** The reading nearest to `s`, if that series has got that far. */
  function near(points: Point[], s: number): Point | undefined {
    let best: Point | undefined;
    for (const p of points) if (!best || Math.abs(p.s - s) < Math.abs(best.s - s)) best = p;
    return best && Math.abs(best.s - s) <= 0.5 ? best : undefined;
  }
  function cell(points: Point[], s: number): string {
    const p = near(points, s);
    return p ? speed(p.mbps) : "–";
  }
  function onmove(e: PointerEvent) {
    const s = ((across(e) - M.left) / (width - M.left - M.right)) * end;
    hover = Math.round(Math.max(0, Math.min(end, s)) * 10) / 10;
  }
  /** The chart gets shorter when a test ends early, and a reading past its end moves with it. */
  const at = $derived(hover === null ? null : Math.min(hover, end));
  const readout = $derived(at === null ? [] : series.map((s) => ({ ...s, point: near(s.points, at) })));
  const readable = $derived(readout.some((r) => r.point));
  const seconds = $derived(Array.from({ length: end + 1 }, (_, i) => i));
</script>

<div class="legend">
  {#each series as s (s.key)}<span><i class={s.key}></i>{s.name}</span>{/each}
</div>

<div class="plot" bind:clientWidth={width} {@attach outside(() => (hover = null))}>
  <!-- Focusable so the arrow keys can read values, like the pointer does. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <svg
    {width}
    height={HEIGHT}
    role="img"
    aria-label="Speed over time in Mbps. Use the left and right arrow keys to read values, or open the table below."
    tabindex="0"
    onpointermove={onmove}
    onpointerdown={onmove}
    onpointerleave={leave(() => (hover = null))}
    onblur={() => (hover = null)}
    onpointercancel={() => (hover = null)}
    onkeydown={(e) => (hover = steer(e, at, end, 0.5, 0))}
  >
    <rect class="warmup" x={x(0)} y={M.top} width={Math.max(0, x(warmup) - x(0))} height={y(0) - M.top} />
    {#if x(warmup) - x(0) > 64}<text class="note" x={(x(0) + x(warmup)) / 2} y={M.top + 14}>warm-up</text>{/if}
    {#each ticks as t (t)}
      <line class={t === 0 ? "axis" : "grid"} x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} />
      {#if !empty || t === 0}<text class="ytick" x={M.left - 8} y={y(t)} dy="4">{t >= 10000 ? `${t / 1000}K` : t.toLocaleString("en-US")}</text>{/if}
    {/each}
    {#each seconds.filter((s) => s % (end <= 6 ? 1 : end <= 20 ? 2 : 10) === 0) as s (s)}
      <text class="xtick" x={x(s)} y={HEIGHT - 6}>{s}{s === 0 ? " s" : ""}</text>
    {/each}
    {#each series as s (s.key)}
      {#if s.points.length > 1}
        <path class="area {s.key}" d={area(s.points)} />
        <path class="line {s.key}" d={line(s.points)} />
      {/if}
    {/each}
    {#if at !== null}
      <line class="cross" x1={x(at)} x2={x(at)} y1={M.top} y2={y(0)} />
      {#each readout as r (r.key)}
        {#if r.point}<circle class={r.key} cx={x(r.point.s)} cy={y(r.point.mbps)} r="4.5" />{/if}
      {/each}
    {/if}
  </svg>
  <!-- Always here, so that screen readers hear what appears in it. -->
  <div class={{ tip: readable }} role="status" bind:offsetWidth={tip} style:left="{Math.max(tip / 2 + 1, Math.min(width - tip / 2 - 1, x(at ?? 0)))}px">
    {#if at !== null && readable}
      <span translate="no">{at.toFixed(1)} s</span>
      {#each readout as r (r.key)}
        {#if r.point}<span><i class={r.key}></i><b translate="no">{speed(r.point.mbps)}</b> {r.name}</span>{/if}
      {/each}
    {/if}
  </div>
</div>

  <details>
    <summary>Show as a table</summary>
    <div class="scroll"><table>
      <thead><tr><th scope="col">Second</th>{#each series as s (s.key)}<th scope="col">{s.name} (Mbps)</th>{/each}</tr></thead>
      <tbody>
        {#each seconds.slice(1) as s (s)}
          <tr>
            <th scope="row">{s}</th>
            {#each series as r (r.key)}
              <td translate="no">{cell(r.points, s)}</td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table></div>
  </details>

<style>
  .legend { display: flex; flex-wrap: wrap; gap: 1.25rem; font-size: 0.875rem; color: var(--ink-2); }
  .legend span, .tip span { display: flex; align-items: center; gap: 0.4rem; }
  i { width: 24px; height: 3px; border-radius: 2px; }
  i.download { background: var(--download); }
  /* Dashed, so that color is never the only difference. */
  i.upload { background: repeating-linear-gradient(90deg, var(--upload) 0 6px, transparent 6px 9px); }
  .plot { position: relative; margin-top: 0.5rem; min-width: 0; }
  svg { display: block; max-width: 100%; touch-action: pan-y pinch-zoom; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ytick { text-anchor: end; }
  .xtick, .note { text-anchor: middle; }
  .warmup { fill: var(--grid); opacity: 0.45; }
  .grid { stroke: var(--grid); }
  .axis, .cross { stroke: var(--axis); }
  .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .line.download { stroke: var(--download); }
  .line.upload { stroke: var(--upload); stroke-dasharray: 6 5; }
  .area { opacity: 0.1; }
  .area.download, circle.download { fill: var(--download); }
  .area.upload, circle.upload { fill: var(--upload); }
  circle { stroke: var(--surface); stroke-width: 2; }
  .tip {
    position: absolute; top: 0; transform: translateX(-50%); pointer-events: none;
    padding: 0.4rem 0.6rem; border-radius: 6px; font-size: 0.8125rem; line-height: 1.4; white-space: nowrap;
    background: var(--surface); color: var(--ink-2); box-shadow: 0 0 0 1px var(--axis), 0 4px 12px #0002;
  }
  .tip b { color: var(--ink); }
  details { margin-top: 0.75rem; font-size: 0.875rem; }
  summary { cursor: pointer; color: var(--ink-2); padding-block: 0.6rem; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.3rem 0.5rem; text-align: right; border-bottom: 1px solid var(--grid); font-weight: 400; }
  thead th { color: var(--ink-2); }
  th:first-child { text-align: left; }
</style>
