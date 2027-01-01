<script lang="ts">
  import { lasted } from "./drops.ts";
  import { covered, detailText, faultText, type Found, foundText, keptText, namesText, placeText, realOutages, type Side, SIDES, sideOf, since, testNote, testsText, troubles, troubleText, useText } from "./finder.ts";
  import { dateTime, ms, speed } from "./format.ts";
  import Words from "./Words.svelte";

  // What the problem finder found: here for its own file, and for each of "My homes".
  interface Props {
    found: Found;
    /** The period, counted back from when the results were made; 0 for everything. */
    days: number;
    /** Where the results are, for the last sentence. */
    kept?: string;
  }
  let { found, days, kept = "" }: Props = $props();

  const FIRST = 8;
  const LISTED = 100;
  const LANE = 26;
  const LEFT = 112;
  /** Where a mark sits in its lane, so that it isn't told by color alone. */
  const SPOT: Record<Side, { y: number; height: number }> = { home: { y: 2, height: 10 }, provider: { y: 14, height: 10 }, other: { y: 10, height: 6 } };
  let width = $state(600);
  let all = $state(false);
  $effect(() => { void found; all = false; }); // new results start short again

  // Counted back from when the file was written: nothing is known after that.
  const shown = $derived(since(found, days, found.made));
  const events = $derived(shown.outages.toReversed());
  const from = $derived(shown.hours.length ? Math.max(shown.hours[0]!.at, days ? found.made - days * 86_400_000 : 0) : 0);
  const to = $derived(Math.max(found.made, from + 1));
  const x = $derived((at: number) => LEFT + ((Math.min(to, Math.max(from, at)) - from) / (to - from)) * (width - LEFT));
  /** The time lost on each side. With only one, the sentence above has it all. */
  const sides = $derived(SIDES.flatMap((s) => {
    const own = realOutages(shown.outages).filter((o) => sideOf(o) === s.side);
    return own.length ? [{ ...s, n: own.length, ms: own.reduce((t, o) => t + o.end - o.start, 0) }] : [];
  }));
  const missing = $derived(keptText(shown));
  const slow = $derived(troubleText(shown, found));
  const names = $derived(namesText(shown));
  const used = $derived(useText(shown, found));
  const tests = $derived(shown.tests?.toReversed() ?? []);
  const lanes = $derived(slow.length ? [
    { name: "Lost pings", what: "of pings lost", hours: troubles(shown, "loss", found) },
    { name: "Slow pings", what: "of pings slow", hours: troubles(shown, "lag", found) },
  ] : []);
  const bad = $derived(lanes.flatMap((l) => l.hours.map((h) => ({ ...h, what: l.what }))).sort((a, b) => b.at - a.at || a.what.localeCompare(b.what)));
  const rows = $derived(SIDES.length + lanes.length);
  const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;
  /** Stretches of hours in a row that were watched, at least in part. */
  const stretches = $derived.by(() => {
    const out: { from: number; to: number }[] = [];
    for (const h of shown.hours) {
      const last = out.at(-1);
      if (last && h.at - last.to <= 0) last.to = h.at + 3_600_000;
      else out.push({ from: h.at, to: h.at + 3_600_000 });
    }
    return out;
  });
  const wide = (a: number, b: number) => Math.max(3, x(b) - x(a));
</script>

{#snippet mark(side: Side)}
  <svg class="mark" width="10" height="26" viewBox="0 0 10 26" aria-hidden="true"><rect class={side} width="10" y={SPOT[side].y} height={SPOT[side].height} rx="1.5" /></svg>
{/snippet}

<p class="found"><Words text={foundText(shown)} /></p>
{#if shown.hours.length && sides.length > 1}
  <ul class="sides" aria-label="Time lost, by where the problem was">
    {#each sides as s (s.side)}<li><span>{@render mark(s.side)}{s.name}</span><b><Words text={lasted(s.ms)} /></b><span><Words text={`${s.n} ${s.n === 1 ? "outage" : "outages"}`} /></span></li>{/each}
  </ul>
{/if}
{#if missing}<p class="note"><Words text={missing} /></p>{/if}
{#if shown.hours.length}
  <div class="plot" bind:clientWidth={width}>
    <svg {width} height={LANE * rows + 20} role="img" aria-label="Timeline of outages{lanes.length ? ", lost pings and slow pings" : ""} by where the problem was. The lists below have each one.">
      {#each SIDES as s, i (s.side)}
        <text class="lane" y={LANE * i + 17}>{s.name}</text>
        {#each stretches as w (w.from)}<rect class="watched" x={x(w.from)} y={LANE * i + 11} width={wide(w.from, w.to)} height="4" />{/each}
      {/each}
      {#each covered(shown) as o (o.start + o.fault)}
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
  <div class="scroll"><table>
    <thead><tr><th scope="col">Started</th><th scope="col">Where the problem was</th><th scope="col">Lasted</th></tr></thead>
    <tbody>
      {#each all ? events : events.slice(0, FIRST) as o (o.start + o.fault)}
        <tr><th scope="row">{dateTime(o.start)}</th><td>{@render mark(sideOf(o))}{faultText(o)}</td><td>{lasted(o.end - o.start)}</td></tr>
      {/each}
    </tbody>
  </table></div>
  {#if events.length > FIRST}<button class="quiet" onclick={() => (all = !all)}><Words text={all ? `Show latest ${FIRST}` : `Show all ${events.length}`} /></button>{/if}
{/if}
{#each slow as line (line)}<p class="line">{line}</p>{/each}
{#if bad.length}
  <details>
    <summary>Hours with lost or slow pings</summary>
    <div class="scroll"><table>
      <thead><tr><th scope="col">Hour from</th><th scope="col">Where the problem was</th><th scope="col">Pings</th></tr></thead>
      <tbody>
        {#each bad.slice(0, LISTED) as h (h.at + h.what)}
          <tr><th scope="row">{dateTime(h.at)}</th><td>{@render mark(h.side)}{placeText(h.place).replace(/^./, (c) => c.toUpperCase())}</td><td>{pct(h.share)} {h.what.split(" ").at(-1)}</td></tr>
        {/each}
      </tbody>
    </table></div>
    {#if bad.length > LISTED}<p class="note">These are the latest {LISTED} of {bad.length}.</p>{/if}
  </details>
{/if}
{#each used as line (line)}<p class="line">{line}</p>{/each}
{#if tests.length}
  <p class="line"><Words text={testsText(shown)} /></p>
  <details>
    <summary>Speed tests by the finder</summary>
    <div class="scroll"><table>
      <thead><tr><th scope="col">Started</th><th scope="col" class="num">Down Mbps</th><th scope="col" class="num">Up Mbps</th><th scope="col" class="num">Ping ms</th><th scope="col">Notes</th></tr></thead>
      <tbody>
        {#each tests.slice(0, LISTED) as t (t.at)}
          <tr><th scope="row">{dateTime(t.at)}</th><td class="num">{speed(t.down)}</td><td class="num">{speed(t.up)}</td><td class="num">{ms(t.ping)}</td><td class="why">{testNote(t)}</td></tr>
        {/each}
      </tbody>
    </table></div>
    {#if tests.length > LISTED}<p class="note">These are the latest {LISTED} of {tests.length}.</p>{/if}
  </details>
{/if}
{#each names as line (line)}<p class="line">{line}</p>{/each}
<p class="note"><Words text={`${detailText(shown)} Results up to ${dateTime(found.made)}${kept}.`} /></p>

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .found { max-width: 46rem; }
  .sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: 0.625rem; max-width: 46rem; margin: 0.75rem 0; padding: 0; list-style: none; }
  .sides li { display: flex; flex-direction: column; min-width: 0; padding: 0.625rem 0.75rem; border: 1px solid var(--grid); border-radius: 0.875rem; }
  .sides span { font-size: 0.8125rem; line-height: 1.4; color: var(--ink-2); }
  .sides b { font-size: 1.25rem; font-weight: 600; line-height: 1.4; font-variant-numeric: tabular-nums; }
  .scroll + button, .plot + .note { margin-bottom: 0.75rem; }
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
  .key { display: inline-block; margin-right: 0.5rem; }
  .key .mark { margin-right: 0.3rem; }
  summary { cursor: pointer; padding-block: 0.625rem; font-size: 0.875rem; }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  tbody th { overflow-wrap: anywhere; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { padding-left: 0; }
  th:last-child, td:last-child { text-align: right; white-space: nowrap; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
  th.num, td.num { text-align: right; }
  td.why:last-child { white-space: normal; }
  td.why { min-width: 8rem; font-size: 0.875rem; color: var(--ink-2); }
  @media (max-width: 30rem) { details table { font-size: 0.875rem; } td.why { min-width: 0; } }
  @media (forced-colors: active) {
    rect.home, rect.provider, rect.other { fill: CanvasText; }
    .watched { fill: GrayText; }
    text { fill: CanvasText; }
  }
  @media print {
    rect.home, rect.provider, rect.other { fill: var(--ink); }
  }
</style>
