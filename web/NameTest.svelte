<script lang="ts">
  import { MAX_NAME } from "./record.ts";

  let { name, known, onchange }: { name: string; known: string[]; onchange: (name: string) => void } = $props();
</script>

<label>Name this test
  <input value={name} maxlength={MAX_NAME} list="names" placeholder="Kitchen Wi-Fi" autocomplete="off" onchange={(e) => onchange(e.currentTarget.value)} />
</label>
<datalist id="names">{#each known as k (k)}<option value={k}></option>{/each}</datalist>

<style>
  label { display: inline-flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 0.25rem 0.6rem; margin-top: 0.25rem; font-size: 0.875rem; color: var(--ink-2); }
  input { width: 13rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
