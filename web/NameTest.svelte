<script lang="ts">
  import { MAX_NAME, tidyName } from "./record.ts";

  let { name, known, onchange }: { name: string; known: string[]; onchange: (name: string) => void } = $props();

  function save(field: HTMLInputElement) {
    // Here too, as a name that tidies to the one it had changes nothing that would update the field.
    field.value = tidyName(field.value);
    onchange(field.value);
  }
</script>

<label>Name this test
  <input value={name} maxlength={MAX_NAME} list="names" placeholder="Kitchen Wi-Fi" autocomplete="off" enterkeyhint="done" onchange={(e) => save(e.currentTarget)} />
</label>
<datalist id="names">{#each known as k (k)}<option value={k}></option>{/each}</datalist>

<style>
  label { display: inline-flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 0.25rem 0.6rem; max-width: 100%; margin-top: 0.25rem; font-size: 0.875rem; color: var(--ink-2); }
  input { width: 13rem; max-width: 100%; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
