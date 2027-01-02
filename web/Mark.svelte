<script lang="ts">
  import type { Level } from "./diagnose.ts";

  let { level }: { level: Level } = $props();
  const MARKS: Record<Level, string> = { Good: "M4 8.5l2.7 2.7L12 5.5", Fair: "M4.5 8h7", Poor: "M5 5l6 6M11 5l-6 6" };
</script>

<svg class={level} viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="8" /><path d={MARKS[level]} /></svg>

<style>
  svg { width: 1.1rem; height: 1.1rem; flex: none; }
  path { fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .Good circle { fill: var(--good); }
  .Fair circle { fill: var(--fair); }
  .Fair path { stroke: #0b0b0b; }
  .Poor circle { fill: var(--poor); }
  /* In the dark this red is then a light one, where white wouldn't show. */
  @media (prefers-contrast: more) { .Poor path { stroke: light-dark(#ffffff, #0b0b0b); } }
</style>
