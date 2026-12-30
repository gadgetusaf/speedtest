<script lang="ts">
  import { type Single, type SingleStep } from "../engine/index.ts";
  import { speed } from "./format.ts";
  import { about } from "./repeat.ts";
  import { singleGB, singleVerdict, STEPS } from "./single.ts";

  interface Props {
    /** Mbps in the test just done, to estimate the data. */
    download: number;
    /** What was found since that test: undefined if nothing yet, null if it can't be compared here. */
    found: Single | null | undefined;
    /** What it is doing now; null if it isn't running. */
    step: SingleStep["step"] | 0 | null;
    /** Mbps now. */
    value: number;
    /** Why it ended without an answer. */
    problem: string;
    /** Another test is running or being repeated. */
    busy: boolean;
    run: () => void;
    stop: () => void;
  }
  let { download, found, step, value, problem, busy, run, stop }: Props = $props();

  const verdict = $derived(found === undefined ? null : singleVerdict(found));
</script>

<div class="single">
  <p class="note">A test uses several downloads at once. Games and some downloads use only one, which can be slower. This takes about 20 seconds and {about(singleGB(download)).replace("about ", "up to about ")}.</p>
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class="quiet" disabled={step === null && busy} onclick={() => (step === null ? run() : stop())}>{step !== null ? "Stop comparing" : verdict ? "Compare again" : "Compare with a single download"}</button>
    {#if step}<span class="now">{speed(value)} Mbps</span>{/if}
  </div>
  <div role="status">
    {#if step !== null}<p>{step ? `${STEPS[step - 1]}, ${step} of ${STEPS.length}.` : "Starting…"}</p>
    {:else if problem}<p>{problem}</p>
    {:else if verdict}
      <div class="verdict">
        <h3>{verdict.headline}</h3>
        {#each verdict.notes as n (n)}<p>{n}</p>{/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .single { margin-top: 1.25rem; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note { font-size: 0.875rem; color: var(--ink-2); }
  h3 { margin: 0 0 0.25rem; font-size: 1rem; font-weight: 600; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-block: 0.75rem; }
  .now { font-weight: 600; font-variant-numeric: tabular-nums; }
  .verdict { max-width: 46rem; padding: 1rem; background: var(--surface); border-radius: 0.75rem; }
  .verdict p + p { margin-top: 0.5rem; }
</style>
