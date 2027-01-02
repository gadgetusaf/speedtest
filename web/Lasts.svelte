<script lang="ts">
  import { FailedError, type Result } from "../engine/index.ts";
  import { speed } from "./format.ts";
  import { type Borrow, costText, longNeed, longVerdict, runLong, SECONDS, WARMUP, type Way } from "./lasts.ts";
  import SpeedChart, { type Point } from "./SpeedChart.svelte";
  import type { State } from "./tools.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";

  interface Props {
    /** The latest result, to estimate the data. */
    last: Result | undefined;
    /** Another test is running or being repeated. */
    busy: boolean;
    borrow: Borrow;
    stop: () => void;
    report: (s: State) => void;
  }
  let { last, busy, borrow, stop, report }: Props = $props();

  const WAYS: [Way, string][] = [["download", "Download"], ["upload", "Upload"]];
  /** From then on, the server ends a test once its data for the day is used up. */
  const CUT_AFTER = 33;
  let way = $state<Way>("download");
  let running = $state(false);
  let hidden = false;
  /** The run on show, which may be another way than the one picked now. */
  let tested = $state<Way>("download");
  let points = $state.raw<Point[]>([]);
  let verdict = $state.raw<ReturnType<typeof longVerdict> | null>(null);
  let problem = $state("");
  const now = $derived(points.at(-1));

  async function run() {
    const mine = way;
    let cut = false;
    const said = await borrow(longNeed(last?.[mine]), async (signal, moved) => {
      running = true;
      tested = mine;
      points = [];
      verdict = null;
      problem = "";
      hidden = document.hidden;
      try {
        const found = await runLong(mine, {
          signal,
          onValue: (p) => {
            moved.push(p);
            // Drawing all of them would be work for nothing.
            if (p.s - (points.at(-1)?.s ?? 0) >= 0.25) points = [...points, p];
          },
        });
        verdict = longVerdict(mine, moved, { ...found, hidden });
      } catch (e) {
        cut = e instanceof FailedError && e.failure === "site" && (moved.at(-1)?.s ?? 0) >= CUT_AFTER;
        throw e;
      }
    });
    running = false; // only now, as the button would be off for a moment and lose the focus
    if (said) problem = cut ? "This site ended the test early. Its data for today may be used up." : said;
  }
  $effect(() => {
    report({
      on: running ? "Testing" : "",
      news: running ? "One way for a minute" : verdict?.headline ?? "Tests one way for a minute, as some lines start fast and then slow down",
      say: running ? "" : verdict?.headline ?? problem,
    });
  });
</script>

<svelte:document onvisibilitychange={() => { if (document.hidden) hidden = true; }} />

<p class="note">A usual test takes a few seconds each way. This one goes on for {SECONDS} seconds, to see if your speed holds up. It isn't added to your tests.</p>
<fieldset disabled={running}>
  <legend class="sr">What to test</legend>
  {#each WAYS as [id, name] (id)}<label><input type="radio" name="lasts" value={id} bind:group={way} /> {name}</label>{/each}
</fieldset>
<p class="note cost"><Words text={costText(way, last?.[way])} /></p>
<div class="row">
  <!-- One button for both, so that it keeps the focus. -->
  <button class={["quiet", { go: !running && !verdict }]} disabled={!running && busy} onclick={once(() => (running ? stop() : void run()))} onkeydown={held}><Words text={running ? "Stop" : verdict || problem ? "Test again" : `Test for ${SECONDS} seconds`} /></button>
  {#if running && now}<span class="now"><Words text={`${Math.min(SECONDS, Math.floor(now.s))} of ${SECONDS} s, ${speed(now.mbps)} Mbps`} /></span>{/if}
</div>
<!-- Always here, so that screen readers hear what appears in it. -->
<div role="status">
  {#if running}<p>Testing your {tested}. Keep this page in view.</p>
  {:else if problem}<p>{problem}</p>
  {:else if verdict}
    <div class="verdict">
      <h3>{verdict.headline}</h3>
      {#each verdict.notes as n (n)}<p>{n}</p>{/each}
    </div>
  {/if}
</div>
{#if points.length > 1 && (running || verdict)}
  <div class="chart"><SpeedChart download={tested === "download" ? points : []} upload={tested === "upload" ? points : []} only={tested} warmup={WARMUP} length={SECONDS} /></div>
{/if}

<style>
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note { font-size: 0.875rem; color: var(--ink-2); }
  fieldset { display: flex; flex-wrap: wrap; gap: 0 1.25rem; min-width: 0; margin: 0.5rem 0 0; padding: 0; border: 0; }
  fieldset:disabled label { color: var(--ink-2); }
  label { display: inline-flex; align-items: center; gap: 0.5rem; min-height: 2.5rem; }
  input { width: 1.1rem; height: 1.1rem; margin: 0; flex: none; accent-color: var(--accent); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-block: 0.75rem; }
  .now { font-weight: 600; font-variant-numeric: tabular-nums; }
  .chart { margin-top: 1rem; }
</style>
