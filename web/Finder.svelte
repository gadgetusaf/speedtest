<script lang="ts">
  import { tick } from "svelte";
  import { type Found, merge, openFinderFile } from "./finder.ts";
  import FinderView from "./FinderView.svelte";
  import Words from "./Words.svelte";

  interface Props {
    found: Found | null;
    /** False if it couldn't be saved. */
    onchange: (f: Found | null) => boolean;
  }
  let { found, onchange }: Props = $props();

  const UNSAVED = "This browser couldn't save them, so they'll be gone when you close the page.";
  const GUIDE = "https://github.com/gadgetusaf/speedtest#problem-finder";
  const PERIODS = [{ days: 1, name: "Last day" }, { days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "Everything" }];
  let days = $state(30);
  let message = $state("");
  /** The results that `message` is about. It goes when others come, such as from a backup. */
  let about = $state.raw<Found | null>(null);
  /** What was here before the last change, to undo it. */
  let before = $state.raw<{ found: Found | null } | null>(null);
  /** What couldn't be saved. */
  let unsaved = $state.raw<Found | null>(null);
  /** Days since the results end. Old ones look like a quiet line. */
  const old = $derived(found ? Math.floor((Date.now() - found.made) / 86_400_000) : 0);
  let input = $state<HTMLInputElement>();
  let undoButton = $state<HTMLButtonElement>();
  let opener = $state<HTMLButtonElement>();
  /** Files are counted, as a slow one may be read after one that was chosen later. */
  let chosen = 0;
  let latest = 0;

  async function pick(el: HTMLInputElement) {
    const file = el.files?.[0];
    if (!file) return;
    const nth = ++chosen;
    let read: Found | null = null;
    try {
      read = await openFinderFile(file);
    } catch {
      // Handled like any other file that isn't ours.
    }
    el.value = ""; // so the same file can be picked again
    if (!read) {
      if (about !== found) before = null; // others came since, which Undo would throw away
      about = found;
      message = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";
      return;
    }
    const had = found;
    const other = had && had.id !== read.id;
    if (other && nth < latest) return;
    latest = Math.max(latest, nth);
    before = other ? { found: had } : null;
    about = merge(had, read);
    const kept = onchange(about);
    unsaved = kept ? null : about;
    message = [
      other ? "These results are from another finder, so they replaced the ones here." : had ? "Results updated." : "Results added.",
      !kept && UNSAVED,
    ].filter(Boolean).join(" ");
  }
  async function remove() {
    before = { found };
    about = null;
    onchange(null);
    message = "Finder results removed.";
    await tick();
    undoButton?.focus({ preventScroll: true });
  }
  async function undo() {
    about = before!.found;
    const kept = onchange(about);
    unsaved = kept ? null : about;
    message = kept ? "" : UNSAVED;
    before = null;
    await tick();
    opener?.focus({ preventScroll: true });
  }
</script>

<p class="note">
  A small free program for a computer at home that is always on. It checks your router, your provider and the internet every 2 seconds and tells which one failed. <a href={GUIDE}>How to get it</a>
</p>
<div class="row">
  <button bind:this={opener} class="quiet" onclick={() => input?.click()}><Words text={found ? "Open newer results" : "Open its results"} /></button>
  <input bind:this={input} type="file" accept=".json,application/json" hidden onchange={(e) => pick(e.currentTarget)} />
  {#if found}
    <label>Period <select bind:value={days}>{#each PERIODS as p (p.days)}<option value={p.days}>{p.name}</option>{/each}</select></label>
    <button class="quiet" onclick={remove}>Remove results</button>
  {/if}
  <span class="note" role="status">{#if about === found}<Words text={message} />{#if before}{" "}<button bind:this={undoButton} class="undo" onclick={undo}>Undo</button>{/if}{/if}</span>
</div>

{#if old > 1}<p class="note">These results are {old} days old. If the finder is still running, open a newer file to see what happened since.</p>{/if}
{#if found}<FinderView {found} {days} kept={found === unsaved ? "" : ", saved only in this browser"} />{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  label { display: inline-flex; flex-wrap: wrap; max-width: 100%; align-items: center; gap: 0.6rem; font-size: 0.875rem; color: var(--ink-2); }
  select { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .undo { min-height: 2.5rem; padding: 0.2rem 0.4rem; border: 0; background: none; font: inherit; color: var(--ink); text-decoration: underline; cursor: pointer; }
</style>
