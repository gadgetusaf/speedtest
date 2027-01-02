<script lang="ts">
  import { PINGS, type Phase } from "../engine/index.ts";
  import { ms, speed } from "./format.ts";
  import { atLimit } from "./limit.ts";
  import type { Point } from "./SpeedChart.svelte";
  import Words from "./Words.svelte";

  interface Props {
    /** What is being measured now; null once there is a result. */
    phase: Phase | null;
    values: Record<Phase, number>;
    /** The readings so far, which a result from a link or the list doesn't have. */
    download: Point[];
    upload: Point[];
    pings: number[];
    /** What ping usually lies between, if known. */
    range?: string;
    /** The longest a direction can take, in seconds. */
    length: number;
  }
  let { phase, values, download, upload, pings, range = "", length }: Props = $props();

  const ORDER: Phase[] = ["ping", "download", "upload"];
  const [W, H] = [100, 32];
  /** The curve as wide as the time it took, or as the time it may take while it is drawn. */
  function curve(points: Point[], long: number): { line: string; area: string } | null {
    if (points.length < 2) return null;
    const top = Math.max(...points.map((p) => p.mbps)) || 1;
    const from = points[0]!.s;
    const x = (p: Point) => ((Math.min(Math.max(p.s - from, 0) / (long - from || 1), 1)) * W).toFixed(2);
    const line = `M${points.map((p) => `${x(p)} ${(H - 1 - (p.mbps / top) * (H - 3)).toFixed(2)}`).join("L")}`;
    return { line, area: `${line}L${x(points.at(-1)!)} ${H}L0 ${H}Z` };
  }
  const done = (key: Phase) => phase === null || ORDER.indexOf(phase) > ORDER.indexOf(key);
  const shape = (key: Phase, points: Point[]) => curve(points, done(key) ? points.at(-1)?.s || length : length);
  /** Where this site's server was the limit, the line may be faster. */
  const mbps = (key: "download" | "upload") => (phase === null && atLimit(values[key], key) ? "Mbps or more" : "Mbps");
  const tiles = $derived([
    { key: "download" as const, name: "Download", unit: mbps("download"), value: speed(values.download), curve: shape("download", download) },
    { key: "upload" as const, name: "Upload", unit: mbps("upload"), value: speed(values.upload), curve: shape("upload", upload) },
    { key: "ping" as const, name: "Ping", unit: "ms", value: ms(values.ping), curve: shape("ping", pings.map((mbps, i) => ({ s: ((i + 1) / PINGS) * length, mbps }))) },
  ]);
  const drawn = $derived(tiles.some((t) => t.curve) || phase !== null);
</script>

<ul aria-label="Speeds">
  {#each tiles as t (t.key)}
    <li class={[t.key, { now: phase === t.key }]} aria-current={phase === t.key ? "step" : undefined}>
      <span class="name"><i></i>{t.name}</span>
      <span class="value"><b translate="no">{phase === null || done(t.key) || (phase === t.key && values[t.key] > 0) ? t.value : "–"}</b> <Words text={t.unit} /></span>
      {#if t.key === "ping" && range}<span class="range">usually <span translate="no">{range}</span></span>{/if}
      {#if drawn}
        <svg viewBox="0 0 {W} {H}" preserveAspectRatio="none" aria-hidden="true">
          <path class="base" d="M0 {H - 0.5}H{W}" />
          {#if t.curve}<path class="area" d={t.curve.area} /><path class="line" d={t.curve.line} />{/if}
        </svg>
      {/if}
    </li>
  {/each}
</ul>

<style>
  ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.625rem; margin: 0; padding: 0; list-style: none; text-align: left; }
  li { --c: var(--ink-2); display: flex; flex-direction: column; padding: 0.75rem 0.875rem 0; background: var(--surface); border: 1px solid var(--grid); border-radius: 0.875rem; overflow: hidden; transition: border-color 200ms; }
  li:not(:has(svg)) { padding-bottom: 0.75rem; }
  .download { --c: var(--download); }
  .upload { --c: var(--upload); }
  .now { border-color: var(--c); box-shadow: inset 0 0 0 1px var(--c); }
  .name { display: flex; align-items: center; gap: 0.4rem; font-size: 0.875rem; color: var(--ink-2); }
  i { flex: none; width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--c); }
  .value { font-size: 0.875rem; line-height: 1.35; color: var(--ink-2); }
  b { font-size: 1.75rem; line-height: 1.3; font-weight: 650; letter-spacing: -0.02em; color: var(--ink); font-variant-numeric: tabular-nums; }
  .value:not(:has(+ .range)) { margin-bottom: 0.375rem; }
  .range span { white-space: nowrap; }
  .range { font-size: 0.8125rem; line-height: 1.35; margin-bottom: 0.375rem; color: var(--ink-2); }
  svg { display: block; width: calc(100% + 1.75rem); flex: none; height: 2.5rem; margin: auto -0.875rem 0; }
  path { fill: none; vector-effect: non-scaling-stroke; }
  .base { stroke: var(--grid); }
  .line { stroke: var(--c); stroke-width: 2; stroke-linejoin: round; }
  .area { fill: var(--c); opacity: 0.14; }
  @media (max-width: 30rem) {
    ul { gap: 0.5rem; }
    li { padding-inline: 0.625rem; }
    svg { width: calc(100% + 1.25rem); margin-inline: -0.625rem; }
    b { display: block; font-size: 1.375rem; }
  }
  @media (max-width: 16rem) { ul { grid-template-columns: minmax(0, 1fr); } } /* very large text */
</style>
