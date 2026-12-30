<script lang="ts">
  import { tick } from "svelte";
  import { lasted } from "./drops.ts";
  import { detailText, faultText, type Found, foundText, MAX_FINDER_FILE, merge, namesText, readFinderFile, placeText, type Side, SIDES, sideOf, since, troubles, troubleText } from "./finder.ts";
  import { dateTime } from "./format.ts";

  interface Props {
    found: Found | null;
    /** False if it couldn't be saved. */
    onchange: (f: Found | null) => boolean;
  }
  let { found, onchange }: Props = $props();

  const UNSAVED = "This browser couldn't save them, so they'll be gone when you close the page.";
  const GUIDE = "https://github.com/gadgetusaf/speedtest#problem-finder";
  const FIRST = 8;
  const LISTED = 100;
  const LANE = 26;
  const LEFT = 112;
  /** Where a mark sits in its lane, so that it isn't told by color alone. */
  const SPOT: Record<Side, { y: number; height: number }> = { home: { y: 2, height: 10 }, provider: { y: 14, height: 10 }, other: { y: 10, height: 6 } };
  const PERIODS = [{ days: 1, name: "Last day" }, { days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "Everything" }];
  let days = $state(30);
  let width = $state(600);
  let all = $state(false);
  let message = $state("");
  /** The results that `message` is about. It goes when others come, such as from a backup. */
  let about = $state.raw<Found | null>(null);
  /** What was here before the last change, to undo it. */
  let before = $state.raw<{ found: Found | null } | null>(null);
  let input = $state<HTMLInputElement>();
  let undoButton = $state<HTMLButtonElement>();
  let opener = $state<HTMLButtonElement>();
  /** Files are counted, as a slow one may be read after one that was chosen later. */
  let chosen = 0;
  let latest = 0;

  // Counted back from when the file was written: nothing is known after that.
  const shown = $derived(found && since(found, days, found.made));
  const events = $derived(shown?.outages.toReversed() ?? []);
  const from = $derived(shown?.hours.length ? Math.max(shown.hours[0]!.at, days ? found!.made - days * 86_400_000 : 0) : 0);
  const to = $derived(Math.max(found?.made ?? 0, from + 1));
  const x = $derived((at: number) => LEFT + ((Math.min(to, Math.max(from, at)) - from) / (to - from)) * (width - LEFT));
  const slow = $derived(shown && found ? troubleText(shown, found) : []);
  const names = $derived(shown ? namesText(shown) : []);
  const lanes = $derived(shown && found && slow.length ? [
    { name: "Lost pings", what: "of pings lost", hours: troubles(shown, "loss", found) },
    { name: "Slow pings", what: "of pings slow", hours: troubles(shown, "lag", found) },
  ] : []);
  const bad = $derived(lanes.flatMap((l) => l.hours.map((h) => ({ ...h, what: l.what }))).sort((a, b) => b.at - a.at || a.what.localeCompare(b.what)));
  const rows = $derived(SIDES.length + lanes.length);
  const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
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
    const nth = ++chosen;
    let read: Found | null = null;
    try {
      if (file.size <= MAX_FINDER_FILE) read = readFinderFile(await file.text());
    } catch {
      // Handled like any other file that isn't ours.
    }
    el.value = ""; // so the same file can be picked again
    if (!read) {
      about = found;
      message = "That file isn't from the problem finder, or it's damaged. Nothing was changed.";
      return;
    }
    const had = found;
    const other = had && had.id !== read.id;
    if (other && nth < latest) return;
    latest = Math.max(latest, nth);
    before = other ? { found: had } : null;
    all = false;
    about = merge(had, read);
    const kept = onchange(about);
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
    message = onchange(about) ? "" : UNSAVED;
    before = null;
    await tick();
    opener?.focus({ preventScroll: true });
  }
</script>

{#snippet mark(side: Side)}
  <svg class="mark" width="10" height="26" viewBox="0 0 10 26" aria-hidden="true"><rect class={side} width="10" y={SPOT[side].y} height={SPOT[side].height} rx="1.5" /></svg>
{/snippet}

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
  <span class="note" role="status">{#if about === found}{message}{#if before}{" "}<button bind:this={undoButton} class="undo" onclick={undo}>Undo</button>{/if}{/if}</span>
</div>

{#if found && shown}
  <p>{foundText(shown)}</p>
  {#if shown.hours.length}
    <div class="plot" bind:clientWidth={width}>
      <svg {width} height={LANE * rows + 20} role="img" aria-label="Timeline of outages{lanes.length ? ", lost pings and slow pings" : ""} by where the problem was. The lists below have each one.">
        {#each SIDES as s, i (s.side)}
          <text class="lane" y={LANE * i + 17}>{s.name}</text>
          {#each stretches as w (w.from)}<rect class="watched" x={x(w.from)} y={LANE * i + 11} width={wide(w.from, w.to)} height="4" />{/each}
        {/each}
        {#each shown.outages as o (o.start + o.fault)}
          <rect class={sideOf(o)} x={Math.min(width - wide(o.start, o.end), x(o.start))} y={LANE * SIDES.findIndex((s) => s.side === sideOf(o)) + SPOT[sideOf(o)].y} width={wide(o.start, o.end)} height={SPOT[sideOf(o)].height} rx="1.5">
            <title>{dateTime(o.start)}, {lasted(o.end - o.start)}. {faultText(o)}</title>
          </rect>
        {/each}
        {#each lanes as l, i (l.name)}
          <text class="lane" y={LANE * (SIDES.length + i) + 17}>{l.name}</text>
          {#each stretches as w (w.from)}<rect class="watched" x={x(w.from)} y={LANE * (SIDES.length + i) + 11} width={wide(w.from, w.to)} height="4" />{/each}
          {#each l.hours as h (h.at)}
            <rect class={h.side} x={Math.min(width - wide(h.at, h.at + 3_600_000), x(h.at))} y={LANE * (SIDES.length + i) + SPOT[h.side].y} width={wide(h.at, h.at + 3_600_000)} height={SPOT[h.side].height} rx="1.5">
              <title>{dateTime(h.at)}, for an hour. {pct(h.share)}{" "}{l.what}, {placeText(h.place)}</title>
            </rect>
          {/each}
        {/each}
        <text x={LEFT} y={LANE * rows + 15}>{width < 480 ? new Date(from).toLocaleDateString() : dateTime(from)}</text>
        <text class="end" x={width} y={LANE * rows + 15}>{width < 480 ? new Date(to).toLocaleDateString() : dateTime(to)}</text>
      </svg>
    </div>
    <p class="note">Gray lines show when it was watching.{#if bad.length}{" "}Position and color show where: {#each SIDES as s (s.side)}<span class="key">{@render mark(s.side)}{s.name}{s.side === "home" ? " (upper half)" : s.side === "provider" ? " (lower half)" : " (thin, in the middle)"}</span>{" "}{/each}{/if}</p>
  {/if}
  {#if events.length}
    <table>
      <thead><tr><th scope="col">Started</th><th scope="col">Where the problem was</th><th scope="col">Lasted</th></tr></thead>
      <tbody>
        {#each all ? events : events.slice(0, FIRST) as o (o.start + o.fault)}
          <tr><th scope="row">{dateTime(o.start)}</th><td>{@render mark(sideOf(o))}{faultText(o)}</td><td>{lasted(o.end - o.start)}</td></tr>
        {/each}
      </tbody>
    </table>
    {#if events.length > FIRST}<button class="quiet" onclick={() => (all = !all)}>{all ? `Show latest ${FIRST}` : `Show all ${events.length}`}</button>{/if}
  {/if}
  {#each slow as line (line)}<p class="line">{line}</p>{/each}
  {#if bad.length}
    <details>
      <summary>Hours with lost or slow pings</summary>
      <table>
        <thead><tr><th scope="col">Hour from</th><th scope="col">Where the problem was</th><th scope="col">Pings</th></tr></thead>
        <tbody>
          {#each bad.slice(0, LISTED) as h (h.at + h.what)}
            <tr><th scope="row">{dateTime(h.at)}</th><td>{@render mark(h.side)}{placeText(h.place).replace(/^./, (c) => c.toUpperCase())}</td><td>{pct(h.share)} {h.what.split(" ").at(-1)}</td></tr>
          {/each}
        </tbody>
      </table>
      {#if bad.length > LISTED}<p class="note">These are the latest {LISTED} of {bad.length}.</p>{/if}
    </details>
  {/if}
  {#each names as line (line)}<p class="line">{line}</p>{/each}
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
  svg { display: block; max-width: 100%; }
  text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
  .end { text-anchor: end; }
  .watched { fill: var(--axis); }
  rect.home { fill: var(--at-home); }
  rect.provider { fill: var(--at-provider); }
  rect.other { fill: var(--ink-2); }
  .mark { display: inline-block; height: 1.25em; margin-right: 0.5rem; vertical-align: -0.3em; }
  .line { margin-block: 0.4rem; max-width: 46rem; }
  .key { white-space: nowrap; margin-right: 0.5rem; }
  .key .mark { margin-right: 0.3rem; }
  summary { cursor: pointer; padding-block: 0.4rem; font-size: 0.875rem; }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
  @media (forced-colors: active) {
    rect.home, rect.provider, rect.other { fill: CanvasText; }
    .watched { fill: GrayText; }
    text { fill: CanvasText; }
  }
  @media print {
    rect.home, rect.provider, rect.other { fill: var(--ink); }
  }
</style>
