<script lang="ts">
  import type { OneAnswer } from "./answer.ts";
  import type { Go } from "./guide.ts";
  import Mark from "./Mark.svelte";
  import Words from "./Words.svelte";

  let { says, reasons, next, kind, busy, ongo }: OneAnswer & { /** A test is running or being repeated. */ busy: boolean; ongo: (go: Go) => void } = $props();
  const MARKS = { fine: "Good", unclear: "Fair", problem: "Poor" } as const;
</script>

<section class={["answer", kind]} aria-labelledby="answer">
  <h2 id="answer"><Mark level={MARKS[kind]} /><span role="status"><Words text={says} /></span></h2>
  {#each reasons as r (r)}<p>{r}</p>{/each}
  {#if next}
    <div class="next">
      <p><Words text={next.text} /></p>
      <button class="quiet" disabled={busy && next.go === "run"} onclick={() => ongo(next.go)}><Words text={next.button} /></button>
    </div>
  {/if}
</section>

<style>
  .answer { --c: var(--axis); padding: 1.25rem; background: color-mix(in srgb, var(--c) 9%, var(--surface)); border: 1px solid color-mix(in srgb, var(--c) 45%, var(--grid)); border-radius: 0.875rem; overflow-wrap: anywhere; }
  .fine { --c: var(--good); }
  .problem { --c: var(--poor); }
  .unclear { --c: var(--fair); }
  h2 { display: flex; gap: 0.625rem; font-size: 1.25rem; line-height: 1.35; font-weight: 600; text-wrap: balance; }
  h2 > :global(svg) { width: 1.5rem; height: 1.5rem; margin-top: 0.1rem; }
  p { margin-top: 0.5rem; color: var(--ink-2); }
  .next { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--grid); }
  .next p { margin: 0 0 0.75rem; color: var(--ink); }
</style>
