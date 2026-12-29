<script lang="ts">
  import type { Snippet } from "svelte";
  import { type State, TOOLS, type Tool } from "./tools.ts";

  interface Props {
    id: Tool;
    state?: Partial<State>;
    open: boolean;
    /** The person opened or closed it, and not the page. */
    onchoose: (open: boolean) => void;
    children: Snippet;
  }
  let { id, state = {}, open = $bindable(), onchoose, children }: Props = $props();
</script>

<!-- What is inside stays loaded while closed, so running tools carry on. -->
<section aria-labelledby={id} class="tool">
  <details bind:open>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events (keys click a summary too) -->
    <summary onclick={() => onchoose(!open)}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
      <h2 {id}>{TOOLS[id]}</h2>
      {#if state.on}<span class="on"><i></i>{state.on}</span>{/if}
      <span class="news">{state.news ?? ""}</span>
    </summary>
    <div class="body">{@render children()}</div>
  </details>
</section>

<style>
  section { border-top: 1px solid var(--grid); }
  summary {
    display: grid; grid-template-columns: 1rem auto 1fr; align-items: center; gap: 0 0.6rem;
    padding: 0.8rem 0.25rem; list-style: none; cursor: pointer; border-radius: 0.375rem;
  }
  summary::-webkit-details-marker { display: none; }
  summary:hover h2 { text-decoration: underline; text-underline-offset: 0.2em; }
  svg { width: 1rem; fill: none; stroke: var(--ink-2); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  [open] > summary .news { display: none; } /* the open row says it itself */
  [open] > summary svg { transform: rotate(90deg); }
  h2 { margin: 0; font-size: 1rem; font-weight: 600; }
  .news { grid-column: 2 / -1; font-size: 0.875rem; color: var(--ink-2); overflow-wrap: anywhere; }
  .on { display: inline-flex; align-items: center; gap: 0.35rem; justify-self: start; padding: 0 0.5rem; border: 1px solid var(--axis); border-radius: 1rem; font-size: 0.8125rem; }
  .on i { width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--good); }
  .body { padding: 0.25rem 0.25rem 1.5rem; }
  @media (min-width: 56rem) {
    summary { grid-template-columns: 1rem 15rem auto 1fr; }
    .news { grid-column: 3 / -1; }
    .on + .news { grid-column: 4; }
    .body { padding-left: 1.85rem; }
  }
</style>
