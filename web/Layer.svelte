<script lang="ts">
  import type { Snippet } from "svelte";
  import Words from "./Words.svelte";

  interface Props {
    title: string;
    /** What is inside, while it is closed. */
    news: string;
    open: boolean;
    /** The person opened or closed it, and not the page. */
    onchoose: (open: boolean) => void;
    children: Snippet;
  }
  let { title, news, open = $bindable(), onchoose, children }: Props = $props();
</script>

<!-- What is inside stays loaded while closed, so running tools carry on. -->
<details class="layer" bind:open>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events (keys click a summary too) -->
  <summary onclick={() => onchoose(!open)}>
    <h2>{title}</h2>
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
    {#if !open}<span class="news"><Words text={news} /></span>{/if}
  </summary>
  <div class="inside">{@render children()}</div>
</details>

<style>
  .layer { min-width: 0; border-top: 1px solid var(--grid); }
  summary { display: grid; grid-template-columns: 1fr 1rem; align-items: center; gap: 0 0.75rem; padding: 1rem 0.25rem; list-style: none; cursor: pointer; border-radius: 0.375rem; }
  summary::-webkit-details-marker { display: none; }
  h2 { min-width: 0; font-size: 1.25rem; font-weight: 600; }
  summary:hover h2 { text-decoration: underline; text-underline-offset: 0.2em; }
  svg { width: 1rem; fill: none; stroke: var(--ink-2); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  [open] > summary svg { transform: rotate(180deg); }
  .news { grid-column: 1 / -1; font-size: 0.875rem; color: var(--ink-2); overflow-wrap: anywhere; }
  .inside { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem 3rem; padding: 0.5rem 0 1.5rem; }
</style>
