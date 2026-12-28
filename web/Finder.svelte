<script lang="ts">
  import { tick } from "svelte";
  import { lasted } from "./drops.ts";
  import { detailText, faultText, type Found, foundText, MAX_FINDER_FILE, merge, readFinderFile, SIDES, sideOf, since } from "./finder.ts";
  import { dateTime } from "./format.ts";

  interface Props {
    found: Found | null;
    /** False if it couldn't be saved. */
    onchange: (f: Found | null) => boolean;
  }
  let { found, onchange }: Props = $props();

  const GUIDE = "https://github.com/gadgetusaf/speedtest#problem-finder";
  const FIRST = 8;
  const LANE = 26;
  const LEFT = 112;
  const PERIODS = [{ days: 1, name: "Last day" }, { days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "Everything" }];
  let days = $state(30);
  let width = $state(600);
  let all = $state(false);
  let message = $state("");
  /** What was here before the last change, to undo it. */
  let before = $state.raw<{ found: Found | null } | null>(null);
  let input = $state<HTMLInputElement>();
  let undoButton = $state<HTMLButtonElement>();
  let opener = $state<HTMLButtonElement>();

  // Counted back from when the file was written: nothing is known after that.
  const shown = $derived(found && since(found, days, found.made));
  const events = $derived(shown?.outages.toReversed() ?? []);
  const from = $derived(shown?.hours.length ? Math.max(shown.hours[0]!.at, days ? found!.made - days * 86_400_000 : 0) : 0);
  const to = $derived(Math.max(found?.made ?? 0, from + 1));
  const x = $derived((at: number) => LEFT + ((Math.min(to, Math.max(from, at)) - from) / (to - from)) * (width - LEFT));
  /** Stretches of hours in a row that were watched, at least in part. */
  const stretches = $derived.by(() => {
    const out: { from: number; to: number }[] = [];
    for (const h of shown?.hours ?? []) {
      const last = out.at(-1);
      if (last && h.at - last.to <= 0) last.to = h.at + 3_600_000;
      else out.push({ from: h.at, to: h.at + 3_600_000 });
    }
    return out;
  });
  const wide = (a: number, b: number) => Math.max(3, x(b) - x(a));

  async function pick(el: HTMLInputElement) {
    const file = el.files?.[0];
    if (!file) return;
    let read: Found | null = null;
    try {
      if (file.size <= MAX_FINDER_FILE) read = readFinderFile(await file.text());
    } catch {
      // Handled like any other file that isn't ours.
    }
    el.value = ""; // so the same file can be picked again
    if (!read) {
      message = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";
      return;
    }
    const other = found && found.id !== read.id;
    before = other ? { found } : null;
    all = false;
    const kept = onchange(merge(found, read));
    message = [
      other ? "These results are from another finder, so they replaced the ones here." : found ? "Results updated." : "Results added.",
      !kept && "This browser couldn't save them, so they'll be gone when you close the page.",
    ].filter(Boolean).join(" ");
  }
  async function remove() {
    before = { found };
    onchange(null);
    message = "Finder results removed.";
    await tick();
    undoButton?.focus({ preventScroll: true });
  }
  async function undo() {
    onchange(before!.found);
    before = null;
    message = "";
    await tick();
    opener?.focus({ preventScroll: true });
  }
</script>

<p class="note">
  The problem finder is a small free program for a computer at home that is always on. It checks your router, your provider and the internet every 2 seconds, day and night, and tells which one failed. <a href={GUIDE}>How to get it</a>
</p>
<div class="row">
  <button bind:this={opener} class="quiet" onclick={() => input?.click()}>{found ? "Open newer results" : "Open its results"}</button>
  <input bind:this={input} type="file" accept=".json,application/json" hidden onchange={(e) => pick(e.currentTarget)} />
  {#if found}
    <label>Period <select bind:value={days}>{#each PERIODS as p (p.days)}<option value={p.days}>{p.name}</option>{/each}</select></label>
    <button class="quiet" onclick={remove}>Remove results</button>
  {/if}
  <span class="note" role="status">{message}{#if before}{" "}<button bind:this={undoButton} class="undo" onclick={undo}>Undo</button>{/if}</span>
</div>

{#if found && shown}
  <p>{foundText(shown)}</p>
  {#if shown.hours.length}
    <div class="plot" bind:clientWidth={width}>
      <svg {width} height={LANE * SIDES.length + 20} role="img" aria-label="Timeline of outages by where the problem was. The list below has each one.">
        {#each SIDES as s, i (s.side)}
          <text class="lane" y={LANE * i + 17}>{s.name}</text>
          {#each stretches as w (w.from)}<rect class="watched" x={x(w.from)} y={LANE * i + 11} width={wide(w.from, w.to)} height="4" />{/each}
        {/each}
        {#each shown.outages as o (o.start + o.fault)}
          <rect class={sideOf(o)} x={Math.min(width - wide(o.start, o.end), x(o.start))} y={LANE * SIDES.findIndex((s) => s.side === sideOf(o)) + 2} width={wide(o.start, o.end)} height="22" rx="1.5">
            <title>{dateTime(o.start)}, {lasted(o.end - o.start)}. {faultText(o)}</title>
          </rect>
        {/each}
        <text x={LEFT} y={LANE * SIDES.length + 15}>{width < 480 ? new Date(from).toLocaleDateString() : dateTime(from)}</text>
        <text class="end" x={width} y={LANE * SIDES.length + 15}>{width < 480 ? new Date(to).toLocaleDateString() : dateTime(to)}</text>
      </svg>
    </div>
    <p class="note">Gray lines show when it was watching.</p>
  {/if}
  {#if events.length}
    <table>
      <thead><tr><th scope="col">Started</th><th scope="col">Where the problem was</th><th scope="col">Lasted</th></tr></thead>
      <tbody>
        {#each all ? events : events.slice(0, FIRST) as o (o.start + o.fault)}
          <tr><th scope="row">{dateTime(o.start)}</th><td><i class={sideOf(o)}></i>{faultText(o)}</td><td>{lasted(o.end - o.start)}</td></tr>
        {/each}
      </tbody>
    </table>
    {#if events.length > FIRST}<button class="quiet" onclick={() => (all = !all)}>{all ? `Show latest ${FIRST}` : `Show all ${events.length}`}</button>{/if}
  {/if}
  <p class="note">{detailText(shown)} Results up to {dateTime(found.made)}, saved only in this browser.</p>
{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  label { display: inline-flex; align-items: center; gap: 0.6rem; font-size: 0.875rem; color: var(--ink-2); }
  select { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  table + button, .plot + .note { margin-bottom: 0.75rem; }
  .undo { padding: 0.2rem; border: 0; background: none; font: inherit; color: var(--ink); text-decoration: underline; cursor: pointer; }
  .plot { margin-top: 0.75rem; min-width: 0; }
  svg { display: block; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .end { text-anchor: end; }
  .watched { fill: var(--axis); }
  rect.home { fill: var(--at-home); }
  rect.provider { fill: var(--at-provider); }
  rect.other { fill: var(--ink-2); }
  i { display: inline-block; width: 10px; height: 10px; margin-right: 0.5rem; border-radius: 2px; }
  i.home { background: var(--at-home); }
  i.provider { background: var(--at-provider); }
  i.other { background: var(--ink-2); }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
</style>
