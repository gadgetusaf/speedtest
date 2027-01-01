<script lang="ts">
  import { changes, optionText } from "./compare.ts";
  import { fair } from "./diagnose.ts";
  import type { Entry } from "./record.ts";

  /** Newest first; at least two. */
  let { entries }: { entries: Entry[] } = $props();

  let open = $state(false);
  let first = $state<number | null>(null);
  let second = $state<number | null>(null);
  // A picked test may have been deleted, so fall back to the two newest.
  const after = $derived(entries.find((e) => e.at === second) ?? entries.find((e) => e.at !== first)!);
  // Unless picked, it is the one just before, so that the table never runs backwards by itself.
  const before = $derived(entries.find((e) => e.at === first) ?? entries.find((e) => e.at < after.at) ?? entries.find((e) => e !== after)!);
  /** Both lists show the same, and writing thousands of dates takes a while. */
  const options = $derived(entries.map((e) => ({ at: e.at, text: optionText(e) })));
  const rows = $derived(changes(fair(before.result), fair(after.result)));
</script>

<details bind:open>
  <summary>Compare two tests</summary>
  {#if open}
  <div class="pick">
    <label>Before <select bind:value={() => before.at, (v) => (first = v)}>{#each options as o (o.at)}<option value={o.at}>{o.text}</option>{/each}</select></label>
    <label>After <select bind:value={() => after.at, (v) => (second = v)}>{#each options as o (o.at)}<option value={o.at}>{o.text}</option>{/each}</select></label>
  </div>
  <div role="status">
    {#if before === after}
      <p>Pick two different tests.</p>
    {:else}
      <div class="scroll"><table>
        <thead><tr><th scope="col"><span class="sr">Measure</span></th><th scope="col">Before</th><th scope="col">After</th><th scope="col">Change</th></tr></thead>
        <tbody>{#key rows}
          {#each rows as r (r.name)}
            <tr><th scope="row">{r.name}</th><td>{r.before}</td><td>{r.after}</td>
              <td class={{ plain: r.better === null }}>{#if r.better !== null}<i class={r.better ? "good" : "poor"} aria-hidden="true">{r.better ? "▲" : "▼"}</i> <span class="sr">{r.better ? "Better:" : "Worse:"}</span>{/if}{r.change}</td></tr>
          {/each}
        {/key}</tbody>
      </table></div>
      <p>Two single tests can differ by luck. To be sure, run a few before and after, give them names, and compare the names.</p>
    {/if}
  </div>
  {/if}
</details>

<style>
  details { margin-top: 1rem; }
  summary { cursor: pointer; padding-block: 0.6rem; font-size: 0.9375rem; }
  .pick { display: grid; gap: 0.75rem; margin-block: 0.5rem; max-width: 46rem; }
  label { display: grid; gap: 0.25rem; font-size: 0.875rem; color: var(--ink-2); }
  select { width: 100%; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.45rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
  td:last-child { font-weight: 600; }
  td.plain { font-weight: 400; color: var(--ink-2); }
  i { font-style: normal; font-size: 0.75em; }
  .good { color: var(--good); }
  .poor { color: var(--poor); }
  p { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @media (min-width: 40rem) { .pick { grid-template-columns: 1fr 1fr; } }
  @media (max-width: 40rem) { table { font-size: 0.875rem; } }
</style>
