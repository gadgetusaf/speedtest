<script lang="ts">
  import type { OneAnswer } from "./answer.ts";
  import type { Go } from "./guide.ts";

  let { says, reasons, next, busy, ongo }: OneAnswer & { /** A test is running or being repeated. */ busy: boolean; ongo: (go: Go) => void } = $props();
</script>

<section class="answer" aria-labelledby="answer">
  <h2 id="answer" role="status">{says}</h2>
  {#each reasons as r (r)}<p>{r}</p>{/each}
  {#if next}
    <div class="next">
      <p>{next.text}</p>
      <button class="quiet" disabled={busy && next.go === "run"} onclick={() => ongo(next.go)}>{next.button}</button>
    </div>
  {/if}
</section>

<style>
  .answer { padding: 1.25rem; background: var(--surface); border-radius: 0.75rem; overflow-wrap: anywhere; }
  h2 { font-size: 1.25rem; line-height: 1.35; font-weight: 600; text-wrap: balance; }
  p { margin-top: 0.5rem; color: var(--ink-2); }
  .next { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--grid); }
  .next p { margin: 0 0 0.75rem; color: var(--ink); }
</style>
