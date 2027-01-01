<script lang="ts">
  import { cleanPlan, DIRECTIONS, type Plan } from "./plan.ts";
  import { speed } from "./format.ts";
  import Words from "./Words.svelte";

  let { plan, onchange }: { plan: Plan; onchange: (p: Plan) => void } = $props();

  const NAMES = { download: "Download", upload: "Upload" };
  const MOST = 1_000_000;
  /** What was typed and can't be a speed, so that it isn't dropped without a word. */
  let wrong = $state({ download: false, upload: false });
  function change(key: keyof Plan, field: HTMLInputElement) {
    const v = field.valueAsNumber;
    onchange(cleanPlan({ ...plan, [key]: v }));
    // 0 or nothing takes the speed away.
    wrong[key] = field.validity.badInput || (v !== 0 && !Number.isNaN(v) && !(v >= 0.01 && v <= MOST));
  }
  // A speed that came since, as from another tab, settles it.
  const bad = $derived({ download: wrong.download && !plan.download, upload: wrong.upload && !plan.upload });
  const set = $derived(DIRECTIONS.filter((key) => plan[key]).map((key) => `${speed(plan[key])} Mbps ${key === "download" ? "down" : "up"}`));
</script>

<details>
  <summary><Words text={set.length ? `Your plan: ${set.join(", ")}` : "Compare with the plan you pay for"} /></summary>
  <div class="row">
    {#each DIRECTIONS as key (key)}
      <label>{NAMES[key]}, Mbps
        <input type="number" inputmode="decimal" min="0" max={MOST} step="any" enterkeyhint="done" value={plan[key] || null}
          aria-invalid={bad[key]} aria-describedby={bad[key] ? "plan-wrong" : undefined} onchange={(e) => change(key, e.currentTarget)} />
      </label>
    {/each}
  </div>
  <p id="plan-wrong" class="wrong" role="alert"><Words text={bad.download || bad.upload ? "Enter a speed from 0.01 to 1,000,000 Mbps, or leave it empty." : ""} /></p>
  <p>Your bill or your provider's site has these. A plan of 1 Gbps is 1,000 Mbps. They're saved only in this browser.</p>
  <p>Above about 500 Mbps, your Wi-Fi or this site's server may be the limit, not your plan.</p>
</details>

<style>
  details { margin-top: 0.75rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.6rem; }
  .row { display: grid; grid-template-columns: repeat(2, minmax(0, 11rem)); gap: 0.75rem; margin-block: 0.25rem 0.5rem; }
  label { display: grid; gap: 0.25rem; }
  input { width: 100%; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  input[aria-invalid="true"] { border-color: var(--poor); }
  p { max-width: 40rem; }
  p + p { margin-top: 0.25rem; }
  .wrong { color: var(--ink); }
</style>
