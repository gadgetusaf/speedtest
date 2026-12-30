<script lang="ts">
  import { type Choice, CHOICES, type Go, guide, type Known } from "./guide.ts";

  let { known, ongo, busy }: { known: Omit<Known, "now">; ongo: (go: Go) => void; /** A test is running. */ busy: boolean } = $props();

  let choice = $state<Choice | null>(null);
  const answer = $derived(choice && guide(choice, { ...known, now: Date.now() }));
</script>

<fieldset>
  <legend class="note">What bothers you? The answer comes from what is saved in this browser.</legend>
  {#each Object.entries(CHOICES) as [id, text] (id)}
    <label><input type="radio" name="wrong" value={id} bind:group={choice} /> {text}</label>
  {/each}
</fieldset>
<div role="status">
  {#if answer}
    <div class="answer">
      <h3>{answer.says}</h3>
      {#if answer.evidence.length}<ul>{#each answer.evidence as e (e)}<li>{e}</li>{/each}</ul>{/if}
      <p>{answer.next.text}</p>
    </div>
  {/if}
</div>
{#if answer}<button class="quiet" disabled={busy && answer.next.go === "run"} onclick={() => ongo(answer.next.go)}>{answer.next.button}</button>{/if}

<style>
  fieldset { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: 0 1rem; max-width: 46rem; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; margin-bottom: 0.25rem; }
  label { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
  input { width: 1.1rem; height: 1.1rem; flex: none; }
  .note, ul { font-size: 0.875rem; color: var(--ink-2); }
  .answer { max-width: 46rem; margin-block: 0.75rem; padding: 1rem; overflow-wrap: anywhere; background: var(--surface); border-radius: 0.75rem; }
  h3 { margin: 0; font-size: 1rem; font-weight: 600; }
  ul { margin: 0.5rem 0; padding-left: 1.1rem; }
  p { margin: 0.5rem 0 0; }
</style>
