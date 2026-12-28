<script lang="ts">
  import { GAUGE_TICKS, gaugePosition } from "./format.ts";

  interface Props {
    download: number;
    upload: number;
    /** What the big number is, e.g. "Download". */
    label: string;
    value: string;
    unit: string;
  }
  let { download, upload, label, value, unit }: Props = $props();

  const SWEEP = 240;
  const point = (r: number, at: number) => {
    const a = ((at * SWEEP - SWEEP / 2 - 90) * Math.PI) / 180;
    return [160 + r * Math.cos(a), 152 + r * Math.sin(a)] as const;
  };
  const arc = (r: number) => {
    const [x1, y1] = point(r, 0);
    const [x2, y2] = point(r, 1);
    return `M${x1} ${y1}A${r} ${r} 0 1 1 ${x2} ${y2}`;
  };
  const ticks = GAUGE_TICKS.map((t) => ({
    text: t >= 1000 ? `${t / 1000}G` : `${t}`,
    at: point(146, gaugePosition(t)),
  }));
</script>

<!-- The status line and results list say all of this in words. -->
<svg viewBox="0 0 320 240" aria-hidden="true">
  {#each [{ r: 122, v: download, c: "download" }, { r: 106, v: upload, c: "upload" }] as ring (ring.c)}
    <path class="track" d={arc(ring.r)} />
    <path
      class="fill {ring.c}"
      d={arc(ring.r)}
      pathLength="100"
      stroke-dasharray="100 200"
      stroke-dashoffset={100 - gaugePosition(ring.v) * 100}
      opacity={ring.v > 0 ? 1 : 0}
    />
  {/each}
  {#each ticks as t (t.text)}
    <text class="tick" x={t.at[0]} y={t.at[1]} dy="4">{t.text}</text>
  {/each}
  <text class="label" x="160" y="112">{label}</text>
  <text class="value" x="160" y="165">{value}</text>
  <text class="label" x="160" y="190">{unit}</text>
</svg>

<style>
  svg { display: block; width: 100%; max-width: 26rem; margin-inline: auto; }
  path { fill: none; stroke-width: 11; stroke-linecap: round; }
  .track { stroke: var(--grid); }
  .fill { transition: stroke-dashoffset 150ms linear; }
  .download { stroke: var(--download); }
  .upload { stroke: var(--upload); }
  text { fill: var(--ink-2); text-anchor: middle; }
  .tick { font-size: 11px; }
  .label { font-size: 14px; }
  .value { fill: var(--ink); font-size: 52px; font-weight: 600; letter-spacing: -0.02em; }
  @media (prefers-reduced-motion: reduce) { .fill { transition: none; } }
</style>
