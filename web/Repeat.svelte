<script lang="ts">
  import type { Result } from "../engine/index.ts";
  import { CHOICES, dataText, HOURS } from "./repeat.ts";

  interface Props {
    /** The newest result, to estimate data use. */
    last: Result | null;
    running: boolean;
    /** Something else is using the connection. */
    blocked: boolean;
    /** Runs a test and says whether it finished. */
    run: () => Promise<boolean>;
    active: boolean;
  }
  let { last, running, blocked, run, active = $bindable() }: Props = $props();

  let minutes = $state(30);
  let next = $state(0);
  let ends = 0;
  let done = $state(0);
  let failed = $state(0);
  let finished = $state(false);
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" });

  function toggle() {
    active = !active;
    if (!active) return;
    ends = Date.now() + HOURS * 3_600_000;
    next = Date.now();
    done = failed = 0;
    finished = false;
  }

  // Checks the clock rather than counting, since computers sleep and browsers
  // slow down timers in background tabs.
  $effect(() => {
    if (!active) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  });
  async function tick() {
    const now = Date.now();
    if (now < next || running) return;
    if (now >= ends) {
      active = false;
      finished = true;
      return;
    }
    next = now + minutes * 60_000;
    if (await run()) done++;
    else if (active) failed++;
  }
  const count = $derived(`${done} ${done === 1 ? "test" : "tests"} done${failed ? `, ${failed} couldn't run` : ""}.`);
</script>

<p class="note">See when your connection slows down. Keep this page open and your device awake. It stops after {HOURS} hours.</p>
<div class="row">
  <label>Every <select bind:value={minutes} disabled={active}>{#each CHOICES as c (c)}<option value={c}>{c} minutes</option>{/each}</select></label>
  <button class="quiet" disabled={blocked && !active} onclick={toggle}>{active ? "Stop repeating" : "Start repeating"}</button>
</div>
{#if !active && last}<p class="note">{dataText(last, minutes)}</p>{/if}
<p class="note" role="status">
  {#if active}{running ? "Testing now." : `Next test at ${time(Math.max(next, Date.now()))}.`} {count}
  {:else if finished}Finished after {HOURS} hours. {count}{/if}
</p>

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  select { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
