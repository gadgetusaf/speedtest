<script lang="ts">
  import { type Single, type SingleStep } from "../engine/index.ts";
  import { speed } from "./format.ts";
  import { least } from "./limit.ts";
  import { about } from "./repeat.ts";
  import { singleGB, singleVerdict, STEPS } from "./single.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";

  interface Props {
    /** Mbps in the test just done, to estimate the data. */
    download: number;
    /** What was found since that test: undefined if nothing yet, null if it can't be compared here. */
    found: Single | null | undefined;
    /** The page was in the background for a part of it. */
    hidden?: boolean;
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
  let { download, found, hidden = false, step, value, problem, busy, run, stop }: Props = $props();

  const verdict = $derived(found === undefined ? null : singleVerdict(found, hidden));
  /** The three downloads, side by side. The words below say the same. */
  const bars = $derived.by(() => {
    if (!found || found.crowded || hidden) return [];
    const all = [found.first, found.all, found.again];
    const best = Math.max(...all);
    return all.map((v, i) => ({ name: STEPS[i]!, text: `${least(v, "download")} Mbps`, share: best > 0 ? (v / best) * 100 : 0 }));
  });
</script>

<div class="single">
  <p class="note">A test uses several downloads at once. Games and some downloads use only one, which can be slower. This takes about 20 seconds and {about(singleGB(download)).replace("about ", "up to about ")}.</p>
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class="quiet" disabled={step === null && busy} onclick={once(() => (step === null ? run() : stop()))} onkeydown={held}><Words text={step !== null ? "Stop comparing" : verdict ? "Compare again" : "Compare with a single download"} /></button>
    {#if step !== null}<span class="parts" aria-hidden="true">{#each STEPS as s, i (s)}<i class={{ done: i + 1 < step, at: i + 1 === step }}></i>{/each}</span>{/if}
    {#if step}<span class="now" translate="no">{speed(value)} Mbps</span>{/if}
  </div>
  <div role="status">
    {#if step !== null}<p><Words text={step ? `${STEPS[step - 1]}, ${step} of ${STEPS.length}.` : "Starting…"} /></p>
    {:else if problem}<p><Words text={problem} /></p>
    {:else if verdict}
      <div class="verdict">
        <h3>{verdict.headline}</h3>
        {#if bars.length}
          <div class="bars" aria-hidden="true">
            {#each bars as b (b.name)}<span>{b.name}</span><svg viewBox="0 0 100 1" preserveAspectRatio="none"><path d="M0 0H{b.share.toFixed(1)}V1H0z" /></svg><b>{b.text}</b>{/each}
          </div>
        {/if}
        {#each verdict.notes as n (n)}<p>{n}</p>{/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .single { margin-top: 1.25rem; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note { font-size: 0.875rem; color: var(--ink-2); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-block: 0.75rem; }
  .now { font-weight: 600; font-variant-numeric: tabular-nums; }
  .parts { display: inline-flex; gap: 0.25rem; }
  .parts i { width: 1.75rem; height: 0.375rem; border-radius: 1rem; background: var(--axis); }
  .parts .done { background: var(--accent); }
  .parts .at { background: var(--accent); animation: pulse 1.4s ease-in-out infinite alternate; }
  @keyframes pulse { to { opacity: 0.25; } }
  @media (prefers-reduced-motion: reduce) { .parts .at { animation: none; opacity: 0.5; } }
  .bars { display: grid; grid-template-columns: auto minmax(2rem, 1fr) auto; align-items: center; gap: 0.375rem 0.75rem; max-width: 34rem; margin-block: 0.75rem; font-size: 0.875rem; }
  .bars span { color: var(--ink-2); }
  .bars b { font-weight: 600; font-variant-numeric: tabular-nums; }
  svg { display: block; width: 100%; height: 0.5rem; border-radius: 1rem; background: var(--grid); }
  path { fill: var(--download); }
</style>
