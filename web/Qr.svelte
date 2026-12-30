<script lang="ts">
  let { dots, label }: { dots: boolean[][]; label: string } = $props();
</script>

<svg viewBox="0 0 {dots.length + 8} {dots.length + 8}" role="img" aria-label={label} shape-rendering="crispEdges">
  <rect width="100%" height="100%" fill="#fff" />
  <path d={dots.flatMap((row, y) => row.flatMap((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : []))).join("")} fill="#000" />
</svg>

<style>
  svg { display: block; width: 14rem; max-width: 100%; margin-block: 0.75rem; border-radius: 0.5rem; }
</style>
