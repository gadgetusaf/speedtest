<script lang="ts">
  import { type DataUse, LIMITS, startOn, useText } from "./data.ts";
  import { gb } from "./repeat.ts";
  import Words from "./Words.svelte";

  let { data, each, onchange }: { data: DataUse; /** GB of the next test, if known. */ each: number | null; onchange: (d: DataUse) => void } = $props();

  const MOST = 100_000;
  let own = $state(false);
  let wrong = $state(false);
  let wrongDay = $state(false);
  const other = $derived(own || (data.limit > 0 && !LIMITS.includes(data.limit)));
  const summary = $derived(useText(data, each) || "Data used by tests");
  function pick(v: string) {
    own = v === "other";
    wrong = false;
    if (!own) onchange({ ...data, limit: +v });
  }
  /** A slip of the finger must not take the limit off without a word. */
  function amount(field: HTMLInputElement) {
    const v = field.valueAsNumber;
    const empty = Number.isNaN(v) && !field.validity.badInput;
    wrong = !empty && !(v > 0 && v <= MOST);
    if (wrong) return;
    own = true;
    onchange({ ...data, limit: empty ? 0 : v });
  }
  function begin(field: HTMLInputElement) {
    const v = field.valueAsNumber;
    wrongDay = !(Number.isInteger(v) && v >= 1 && v <= 28);
    if (wrongDay) field.value = `${data.day}`;
    else onchange(startOn(data, v));
  }
  const share = $derived(data.limit > 0 ? Math.min(1, data.used / data.limit) : 0);
</script>

<details>
  <summary><Words text={summary} /></summary>
  {#if data.limit > 0}
    <!-- The line above says it in words. -->
    <div class={["bar", { full: share === 1 }]} aria-hidden="true"><i style:width={`${share * 100}%`}></i></div>
  {/if}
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
        <input type="number" inputmode="decimal" min="0" max={MOST} step="any" enterkeyhint="done" value={data.limit || null}
          aria-invalid={wrong} aria-describedby="data-says" onchange={(e) => amount(e.currentTarget)} />
      </label>
    {/if}
    <label>Month starts on day
      <input class="day" type="number" inputmode="numeric" min="1" max="28" step="1" value={data.day}
        aria-describedby={wrongDay ? "data-day" : undefined} onchange={(e) => begin(e.currentTarget)} />
    </label>
  </div>
  {#if other}
    <p id="data-says" class="says" role="alert">
      <Words text={wrong ? `Enter an amount up to ${MOST.toLocaleString("en-US")} GB. ${data.limit ? `Your limit is still ${gb(data.limit)}.` : "There's no limit yet."}` : data.limit ? "" : "There's no limit until you enter an amount."} />
    </p>
  {/if}
  {#if wrongDay}
    <p id="data-day" class="says" role="alert"><Words text={`The day can be from 1 to 28, as every month has those. It's still ${data.day}.`} /></p>
  {/if}
  <p>An estimate, for tests in this browser only. It can't tell mobile data from Wi-Fi, so it counts both. <Words text={data.before ? `The month before: ${gb(data.before)}.` : ""} /></p>
</details>

<style>
  details { margin-top: 0.25rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.6rem; }
  .bar { max-width: 23rem; height: 0.5rem; margin: 0.25rem auto 0.75rem; border-radius: 0.25rem; background: var(--grid); overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: inherit; background: var(--accent); }
  .bar.full i { background: var(--poor); }
  .row { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.75rem 1rem; margin-block: 0.5rem; }
  label { display: grid; gap: 0.25rem; text-align: left; }
  input, select { width: 11rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  input[aria-invalid="true"] { border-color: var(--poor); }
  .says { margin-bottom: 0.5rem; color: var(--ink); }
  p { max-width: 30rem; margin-inline: auto; }
</style>
