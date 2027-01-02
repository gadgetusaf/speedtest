<script lang="ts">
  import Words from "./Words.svelte";

  let { number }: { number: string } = $props();

  let message = $state("");
  let shown = $state<HTMLElement>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(number);
      message = "Number copied.";
    } catch {
      // Browsers only allow copying on secure (https) pages.
      getSelection()?.selectAllChildren(shown!);
      message = "The number is selected, so you can copy it.";
    }
  }
</script>

<div class="record">
  <p>Record number: <code translate="no" bind:this={shown}>{number}</code></p>
  <button class="quiet" onclick={copy}>Copy number</button>
  <p class="note">If you ask this site's owner about this test, or want its record deleted, this tells them which one you mean.</p>
  <p class="note" role="status">{#if message}<Words text={message} />{/if}</p>
</div>

<style>
  .record { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.75rem; margin-top: 1.25rem; }
  code { font-size: 0.9375rem; overflow-wrap: anywhere; }
  .note { flex-basis: 100%; font-size: 0.875rem; color: var(--ink-2); }
  .note:empty { display: none; }
</style>
