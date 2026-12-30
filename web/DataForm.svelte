<script lang="ts">
  import { type DataUse, LIMITS, startOn, useText } from "./data.ts";
  import { gb } from "./repeat.ts";

  let { data, each, onchange }: { data: DataUse; /** GB of the next test, if known. */ each: number | null; onchange: (d: DataUse) => void } = $props();

  let own = $state(false);
  const other = $derived(own || (data.limit > 0 && !LIMITS.includes(data.limit)));
  const summary = $derived(useText(data, each) || "Data used by tests");
  function pick(v: string) {
    own = v === "other";
    if (!own) onchange({ ...data, limit: +v });
  }
</script>

<details>
  <summary>{summary}</summary>
  <div class="row">
    <label>Ask me before passing
      <select value={other ? "other" : `${data.limit}`} onchange={(e) => pick(e.currentTarget.value)}>
        <option value="0">No limit</option>
        {#each LIMITS as l (l)}<option value={`${l}`}>{l} GB a month</option>{/each}
        <option value="other">Another amount</option>
      </select>
    </label>
    {#if other}
      <label>GB a month
        <input type="number" inputmode="decimal" min="0.1" max="100000" step="any" value={data.limit || null}
          onchange={(e) => { const v = e.currentTarget.valueAsNumber; onchange({ ...data, limit: v > 0 && v <= 100_000 ? v : 0 }); }} />
      </label>
    {/if}
    <label>Month starts on day
      <input class="day" type="number" inputmode="numeric" min="1" max="28" step="1" value={data.day}
        onchange={(e) => { const v = e.currentTarget.valueAsNumber; if (Number.isInteger(v) && v >= 1 && v <= 28) onchange(startOn(data, v)); else e.currentTarget.value = `${data.day}`; }} />
    </label>
  </div>
  <p>An estimate, for tests in this browser only. It can't tell mobile data from Wi-Fi, so it counts both.{data.before ? ` The month before: ${gb(data.before)}.` : ""}</p>
</details>

<style>
  details { margin-top: 0.25rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.4rem; }
  .row { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.75rem 1rem; margin-block: 0.5rem; }
  label { display: grid; gap: 0.25rem; text-align: left; }
  input, select { width: 11rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .day { width: 9rem; }
  p { max-width: 30rem; margin-inline: auto; }
</style>
