<script lang="ts">
  import { tick } from "svelte";
  import { type Choice, CHOICES, type Go, guide, type Known } from "./guide.ts";
  import Words from "./Words.svelte";

  let { known, ongo, busy }: { known: Omit<Known, "now">; ongo: (go: Go) => void; /** A test is running. */ busy: boolean } = $props();

  let choice = $state<Choice | null>(null);
  let box = $state<HTMLElement>();
  const answer = $derived(choice && guide(choice, { ...known, now: Date.now() }));
  /** The answer appears below the choices, which on a phone is out of sight. */
  async function showAnswer() {
    await tick();
    box?.scrollIntoView({ block: "nearest" });
  }
</script>

<fieldset>
  <legend><b>What bothers you?</b> <span class="note">The answer comes from what is saved in this browser.</span></legend>
  {#each Object.entries(CHOICES) as [id, text] (id)}
    <label><input type="radio" name="wrong" value={id} bind:group={choice} onchange={showAnswer} /> {text}</label>
  {/each}
</fieldset>
<div bind:this={box} class={{ verdict: answer !== null }}>
  <div role="status">
    {#if answer}
      <h3><Words text={answer.says} /></h3>
      {#if answer.evidence.length}<ul>{#each answer.evidence as e (e)}<li>{e}</li>{/each}</ul>{/if}
      <p><Words text={answer.next.text} /></p>
    {/if}
  </div>
  {#if answer}<button class="quiet go" disabled={busy && answer.next.go === "run"} onclick={() => ongo(answer.next.go)}><Words text={answer.next.button} /></button>{/if}
</div>

<style>
  fieldset { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: 0.5rem; max-width: 46rem; min-width: 0; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; margin-bottom: 0.625rem; }
  b { font-weight: 600; }
  label { display: flex; align-items: center; gap: 0.625rem; min-height: 3rem; padding: 0.5rem 0.875rem; border: 1px solid var(--axis); border-radius: 0.625rem; cursor: pointer; }
  label:hover { background: color-mix(in srgb, var(--accent) 5%, transparent); }
  label:has(:checked) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); box-shadow: inset 0 0 0 1px var(--accent); }
  input { width: 1.1rem; height: 1.1rem; margin: 0; flex: none; accent-color: var(--accent); }
  .note, ul { font-size: 0.875rem; color: var(--ink-2); }
  ul { display: grid; gap: 0.25rem; margin: 0.5rem 0 0; padding-left: 1.1rem; }
  p { margin: 0.75rem 0; }
</style>
