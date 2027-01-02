<script lang="ts">
  import type { Result } from "../engine/index.ts";
  import { everyday } from "./everyday.ts";
  import { bytesNote } from "./limit.ts";
  import Words from "./Words.svelte";

  let { result, mine }: { result: Result; mine: boolean } = $props();
  const bytes = $derived(bytesNote("this download speed", result.download));
</script>

<section aria-labelledby="everyday">
  <h2 id="everyday"><Words text={`What ${mine ? "your" : "this"} speed gets done`} /></h2>
  <ul>
    {#each everyday(result) as e (e.what)}
      <li><span>{e.what}</span><b><Words text={e.takes} /></b><small>{e.size}</small></li>
    {/each}
  </ul>
  {#if bytes}<p><Words text={bytes} /></p>{/if}
</section>

<style>
  section { margin-top: 1.5rem; text-align: left; }
  h2 { margin: 0 0 0.625rem; font-size: 1rem; font-weight: 600; }
  ul { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.625rem; margin: 0; padding: 0; list-style: none; }
  li { display: grid; align-content: start; gap: 0.125rem; padding: 0.75rem 0.875rem; border: 1px solid var(--grid); border-radius: 0.875rem; }
  span, small { font-size: 0.875rem; line-height: 1.35; color: var(--ink-2); }
  b { font-size: 1.125rem; font-weight: 600; line-height: 1.35; }
  p { margin-top: 0.625rem; font-size: 0.875rem; line-height: 1.35; color: var(--ink-2); }
  @media (max-width: 40rem) { ul { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem; } }
  @media (max-width: 16rem) { ul { grid-template-columns: minmax(0, 1fr); } } /* very large text */
</style>
