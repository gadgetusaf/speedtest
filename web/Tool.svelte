<script lang="ts">
  import type { Snippet } from "svelte";
  import { ICONS } from "./icons.ts";
  import { type State, TOOLS, type Tool } from "./tools.ts";
  import Words from "./Words.svelte";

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
<section aria-labelledby={id} class={{ tool: true, open }}>
  <details bind:open>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events (keys click a summary too) -->
    <summary onclick={() => onchoose(!open)}>
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[id]} /></svg>
      <h2 {id}>{TOOLS[id]}</h2>
      {#if state.on}<span class="on"><i></i><Words text={state.on} /></span>{/if}
      <svg class="arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" /></svg>
      <span class="news"><Words text={state.news ?? ""} /></span>
    </summary>
    <div class="body">{@render children()}</div>
  </details>
</section>

<style>
  section { min-width: 0; background: var(--surface); border: 1px solid var(--grid); border-radius: 0.875rem; }
  section:not(.open):hover { border-color: var(--axis); }
  .open { grid-column: 1 / -1; }
  details { height: 100%; border-radius: inherit; }
  summary {
    display: grid; grid-template-columns: 2.25rem auto 1fr auto; align-items: center; align-content: start; gap: 0.125rem 0.75rem;
    height: 100%; padding: 0.875rem; list-style: none; cursor: pointer; border-radius: inherit;
  }
  [open] > summary { height: auto; }
  summary::-webkit-details-marker { display: none; }
  svg { fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .icon { grid-row: 1 / span 2; align-self: start; width: 2.25rem; padding: 0.45rem; border-radius: 0.625rem; color: var(--download); background: color-mix(in srgb, var(--download) 12%, transparent); }
  .arrow { grid-column: 4; grid-row: 1; width: 1rem; color: var(--ink-2); }
  [open] > summary .news { display: none; } /* the open card says it itself */
  [open] > summary .arrow { transform: rotate(90deg); }
  [open] > summary .icon { grid-row: 1; }
  h2 { margin: 0; font-size: 1rem; font-weight: 600; overflow-wrap: anywhere; }
  .news { grid-column: 2 / 4; font-size: 0.875rem; line-height: 1.4; color: var(--ink-2); overflow-wrap: anywhere; }
  .on { min-width: 0; overflow-wrap: anywhere; display: inline-flex; align-items: center; gap: 0.35rem; justify-self: start; padding: 0 0.5rem; border: 1px solid var(--axis); border-radius: 1rem; font-size: 0.8125rem; }
  .on i { flex: none; width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--good); }
  .body { padding: 0.25rem 0.875rem 1.25rem; }
  @media (max-width: 30rem) { summary { padding: 0.75rem; } .body { padding-inline: 0.75rem; } }
  @media (min-width: 56rem) { .body { padding-left: 3.875rem; } }
</style>
