<script lang="ts">
  import { cleanPlan, DIRECTIONS, type Plan } from "./plan.ts";
  import { speed } from "./format.ts";

  let { plan, onchange }: { plan: Plan; onchange: (p: Plan) => void } = $props();

  const NAMES = { download: "Download", upload: "Upload" };
  const set = $derived(DIRECTIONS.filter((key) => plan[key]).map((key) => `${speed(plan[key])} Mbps ${key === "download" ? "down" : "up"}`));
</script>

<details>
  <summary>{set.length ? `Your plan: ${set.join(", ")}` : "Compare with the plan you pay for"}</summary>
  <div class="row">
    {#each DIRECTIONS as key (key)}
      <label>{NAMES[key]}, Mbps
        <input type="number" inputmode="decimal" min="0" max="1000000" step="any" value={plan[key] || null}
          onchange={(e) => onchange(cleanPlan({ ...plan, [key]: e.currentTarget.valueAsNumber }))} />
      </label>
    {/each}
  </div>
  <p>Your bill or provider's site has these. They're saved only in this browser. On plans above about 500 Mbps, your Wi-Fi or this site's server may be the limit instead.</p>
</details>

<style>
  details { margin-top: 0.75rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.4rem; }
  .row { display: flex; flex-wrap: wrap; gap: 1rem; margin-block: 0.5rem; }
  label { display: grid; gap: 0.25rem; }
  input { width: 9rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  p { max-width: 40rem; }
</style>
