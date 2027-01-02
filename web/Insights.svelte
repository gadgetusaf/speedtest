<script lang="ts">
  import { tick } from "svelte";
  import { dateTime, ms, speed } from "./format.ts";
  import { anyAtLimit } from "./limit.ts";
  import { dropouts, lasted, type Watch, watchText } from "./drops.ts";
  import { fairTests, faultText, type Found, lowTests, plannedTests, providerOutages, providerTests, providerTroubles, providerUse, since, testNote } from "./finder.ts";
  import { alone, atHome, type Crowded, isUnsure, SURE, surest, type Unsure } from "./crowded.ts";
  import HoursChart from "./HoursChart.svelte";
  import { slowTimes, soFar, timedTests } from "./hours.ts";
  import { LOW_SHARE, type Plan } from "./plan.ts";
  import type { Entry } from "./record.ts";
  import { type Line, PERIODS, planSummary, slowest, summarize, summarizeFinder, telling, watchedWithin, within, withoutOwn } from "./report.ts";
  import { site } from "./site.ts";
  import MonthsChart from "./MonthsChart.svelte";
  import { trend } from "./trends.ts";
  import { median } from "../engine/stats.ts";
  import Words from "./Words.svelte";

  let { entries: every, crowded, unsure = SURE, mobile, plan, watches, found }: { entries: Entry[]; crowded: Crowded; unsure?: Unsure; mobile?: Crowded; plan: Plan; watches: Watch[]; found: Found | null } = $props();

  /** Mobile data says nothing about the line at home, and nothing against its provider. */
  const entries = $derived(atHome(every, mobile));

  let chosen = $state("");
  let days = $state(30);
  /** When the report was opened; 0 while it's closed. */
  let made = $state(0);
  let heading = $state<HTMLElement>();
  let opener = $state<HTMLElement>();

  const names = $derived([...new Set(entries.flatMap((e) => e.name ?? []))].sort());
  const name = $derived(names.includes(chosen) ? chosen : ""); // it may have been renamed
  const picked = $derived(name ? entries.filter((e) => e.name === name) : entries);
  const times = $derived(slowTimes(picked, crowded, unsure));
  const progress = $derived(times.enough ? "" : soFar(picked, crowded, unsure));
  const kept = $derived(alone(picked, crowded));
  const left = $derived(picked.length - kept.length);
  const months = $derived(trend(picked, crowded, unsure));
  /** If no other name has as many tests. */
  const mostly = $derived.by(() => {
    const n = (x: string) => kept.filter((e) => (e.name ?? "") === x).length;
    return ["", ...names].every((x) => x === months.name || n(x) < n(months.name));
  });
  /** What comes in while the report is open joins it, unless its date is in the future. */
  const upto = () => Math.max(made, Date.now());
  const inReport = $derived(made ? within(picked, days, made, upto()) : []);
  /** Left out as they ran on mobile data: of all tests, and of those the report would have. */
  const away = $derived((name ? every.filter((e) => e.name === name) : every).filter((e) => mobile?.has(e.at)));
  const awayInReport = $derived(made ? within(away, days, made, upto()).length : 0);
  const awayText = (n: number) => `${n} ${n === 1 ? "test" : "tests"} on mobile data ${n === 1 ? "is" : "are"} left out here.`;
  /** The names, if there is more than one kind of test. */
  function mixedNames(es: Entry[]): string[] {
    const kinds = new Set(es.map((e) => e.name));
    return kinds.size > 1 ? [...kinds].filter((n) => n !== undefined) : [];
  }
  const held = $derived(anyAtLimit(inReport.map((e) => e.result)));
  const slowed = $derived(inReport.filter((e) => crowded.has(e.at)).length);
  const hidden = $derived(inReport.filter((e) => unsure.hidden.has(e.at)).length);
  const shared = $derived(inReport.filter((e) => unsure.shared.has(e.at)).length);
  const mixed = $derived(mixedNames(inReport));
  const all = $derived(withoutOwn(made ? watchedWithin(watches, days, made, upto()).filter((w) => w.pings > 0) : []));
  const watched = $derived(all.watches);
  const own = $derived(all.left);
  const longest = $derived(dropouts(watched).sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 5));
  const tested = $derived(made && found ? since(found, days, made, upto()) : null);
  const outages = $derived(tested && providerOutages(tested));
  const afterRouter = $derived(tested && found ? providerTroubles(tested, found) : "");
  const homeUse = $derived(tested && found ? providerUse(tested, found) : "");
  const fair = $derived(tested ? fairTests(tested) : null);
  const finderTests = $derived(fair ? plannedTests(fair.found) : []);
  /** Over Wi-Fi or through a VPN, a low result is no sign that the line is slow. */
  const lowOnes = $derived(fair && !fair.unfair ? lowTests(fair.found) : []);
  const judged = $derived(telling(inReport, crowded, unsure));
  const lines = $derived(judged.length ? summarize(judged, plan) : []);
  const claim = $derived(planSummary(lines, judged.length));
  const reportTimes = $derived(slowTimes(inReport, crowded, unsure));
  const timed = $derived(reportTimes.enough ? timedTests(inReport, crowded, unsure) : surest(alone(inReport, crowded), unsure));
  /** The times compare the tests that the figures leave out. */
  const fromUnsure = $derived(timed.some((e) => isUnsure(e.at, unsure)) && !judged.some((e) => isUnsure(e.at, unsure)));
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const zone = $derived(made && Intl.DateTimeFormat().resolvedOptions().timeZone); // it changes when a laptop travels

  async function open() {
    made = Date.now();
    await tick();
    heading?.focus();
  }
  async function close() {
    made = 0;
    await tick();
    opener?.focus();
  }
</script>

{#snippet dropped()}
  {#if watched.length}
    <h4>Dropouts</h4>
    <p>{watchText(watched)}{#if own.dropouts}{" "}{own.dropouts} more {own.dropouts === 1 ? "is" : "are"} left out ({lasted(own.time)} in total), as this device itself had no network then.{/if}{#if longest.length && watched.some((w) => w.cut)}{" "}There were too many to keep the times of all, so the list has the longest of the later ones.{/if}</p>
    {#if longest.length}
      <div class="scroll"><table>
        <thead><tr><th scope="col">Longest dropouts</th><th scope="col">Lasted</th></tr></thead>
        <tbody>{#each longest as d}<tr><th scope="row">{dateTime(d.start)}</th><td>{lasted(d.end - d.start)}</td></tr>{/each}</tbody>
      </table></div>
    {/if}
  {/if}
{/snippet}

{#snippet finderOutages()}
  {#if outages}
    <h4>Outages by location</h4>
    <p>{outages.text}</p>
    {#if afterRouter}<p>{afterRouter}</p>{/if}
    {#if homeUse}<p>{homeUse}</p>{/if}
    {#if outages.longest.length}
      <div class="scroll"><table>
        <thead><tr><th scope="col">Longest outages</th><th scope="col">Where</th><th scope="col">Lasted</th></tr></thead>
        <tbody>{#each outages.longest as o (o.start)}<tr><th scope="row">{dateTime(o.start)}</th><td>{faultText(o)}</td><td>{lasted(o.end - o.start)}</td></tr>{/each}</tbody>
      </table></div>
    {/if}
  {/if}
  {#if tested && finderTests.length}
    <h4>Automatic speed tests</h4>
    <p>{providerTests(tested)}</p>
    {@render speeds(summarizeFinder(finderTests, fair?.unfair ? { download: 0, upload: 0 } : plan), finderTests.length)}
    {#if lowOnes.length}
      <div class="scroll"><table>
        <thead><tr><th scope="col">Low twice in 10 minutes</th><th scope="col">Down Mbps</th><th scope="col">Up Mbps</th><th scope="col">Notes</th></tr></thead>
        <tbody>{#each lowOnes.slice(-5).toReversed() as t (t.at)}<tr><th scope="row">{dateTime(t.at)}</th><td>{speed(t.down)}</td><td>{speed(t.up)}</td><td>{testNote({ ...t, low: false, again: false })}</td></tr>{/each}</tbody>
      </table></div>
    {/if}
    <p class="note">Measured by a program on a computer at home, with the same steps as the tests in the browser.</p>
  {/if}
{/snippet}

{#snippet speeds(lines: Line[], n: number)}
  <div class="scroll"><table>
    <thead><tr><th scope="col">Mbps</th><th scope="col">Plan</th><th scope="col">Typical</th><th scope="col">Slowest</th><th scope="col">Under {pct(LOW_SHARE)} of plan</th></tr></thead>
    <tbody>
      {#each lines as l (l.name)}
        <tr>
          <th scope="row">{l.name}</th><td>{l.plan ? speed(l.plan) : "–"}</td>
          <td>{speed(l.usual)}{l.plan ? ` (${pct(l.usual / l.plan)})` : ""}</td><td>{speed(l.slowest)}</td>
          <td>{l.low === null ? "–" : `${l.low} of ${n}`}</td>
        </tr>
      {/each}
    </tbody>
  </table></div>
{/snippet}

<div class="screen">
  {#if names.length}
    <label>Tests to use
      <select bind:value={() => name, (v) => (chosen = v)}><option value="">All</option>{#each names as n (n)}<option>{n}</option>{/each}</select>
    </label>
  {/if}
  {#if entries.length}
  <h3 class="part">Time of day</h3>
  <p><Words text={times.text} /></p>
  {#if progress}<p class="note"><Words text={progress} /></p>{/if}
  {#if kept.length}<HoursChart entries={kept} />{/if}
  <p class="note"><Words text={`This site's server can have slow times too.${left ? ` ${left} ${left === 1 ? "test" : "tests"} made while others were testing ${left === 1 ? "is" : "are"} left out here.` : ""}${away.length ? ` ${awayText(away.length)}` : ""}${mixedNames(picked).length ? " Tests with different names are mixed here; pick one name for a fairer comparison." : ""}`} /></p>
  <h3 class="part">Month by month</h3>
  <p><Words text={`${months.text}${months.name && !name && names.length ? ` For tests named “${months.name}”, as ${mostly ? "you have most of those" : "names aren't mixed here"}.` : ""}`} /></p>
  {#if months.months.length > 1}<MonthsChart months={months.months} />{/if}
  {:else}
  <p class="note">Run some tests to see when your connection is slow. <Words text={away.length ? awayText(away.length) : ""} /></p>
  {/if}
  {#if !made}<button bind:this={opener} class="quiet" onclick={open}>Make a report for your provider</button>{/if}
</div>

{#if made}
  <div class="screen row">
    <label>Period <select bind:value={days}>{#each PERIODS as p (p.days)}<option value={p.days}>{p.name}</option>{/each}</select></label>
    <button class="quiet" disabled={!inReport.length && !watched.length && !outages && !finderTests.length} onclick={() => print()}>Print or save as PDF</button>
    <button class="quiet" onclick={close}>Close the report</button>
  </div>
  <article class="report" aria-labelledby="report">
    <h3 id="report" bind:this={heading} tabindex="-1">Internet speed report</h3>
    <!-- All of it anew for another period or name, so that a translated one keeps no old numbers.
      Not for each ping of the drop monitor, or nobody could select the text. -->
    {#key [inReport, plan, outages]}
    {#if inReport.length}
      <p>
        {inReport.length} {inReport.length === 1 ? "test" : "tests"}{name ? ` named “${name}”` : ""}, {dateTime(inReport.at(-1)!.at)} to {dateTime(inReport[0]!.at)} ({zone}).
        {#if mixed.length}Includes tests named {mixed.map((n) => `“${n}”`).join(", ")}, so differences may come from the place, not the time.{/if}
        {#if slowed}{slowed} of {inReport.length} ran while others were testing on the same server, which can lower results.{/if}
        {#if hidden}{hidden} of {inReport.length} ran with the page in the background, which can lower results too.{/if}
        {#if shared}{shared} of {inReport.length} ran over a single connection, which can hold back a fast line.{/if}
        {#if awayInReport}{awayText(awayInReport)}{/if}
        {#if held.length}The server can't deliver more than about {held.map((key) => `${speed(site.limits[key])} Mbps ${key}`).join(" and ")}, so results close to that don't count as under the plan.{/if}
        {#if inReport.length < 5}More tests would make this report stronger.{/if}
      </p>
      {#if claim}<p class="claim">{claim}</p>{/if}
      {@render speeds(lines, judged.length)}
      <p>Typical ping: {ms(median(judged.map((e) => e.result.ping.median)))} ms.{#if judged.length < inReport.length}{" "}These figures leave out {inReport.length - judged.length} {inReport.length - judged.length === 1 ? "test" : "tests"} that may read low for one of the reasons above.{/if}</p>
      {#if !plan.download && !plan.upload}<p class="screen note">Enter your plan's speeds under “All the numbers” to include them.</p>{/if}
      <h4>Time of day</h4>
      <!-- How many tests it takes is for the visitor, not for the provider. -->
      <p class={{ screen: !reportTimes.enough }}>{reportTimes.text}{#if fromUnsure}{" "}This compares the tests that may read low, as only those cover enough of the day.{/if}</p>
      <HoursChart entries={timed} table={false} />
      {@render dropped()}
      {@render finderOutages()}
      <h4>Slowest downloads</h4>
      <div class="scroll"><table>
        <thead><tr><th scope="col">Time</th><th scope="col">Down Mbps</th><th scope="col">Up Mbps</th><th scope="col">Ping ms</th></tr></thead>
        <tbody>
          {#each slowest(inReport, longest.length ? 5 : 10) as e (e.at)}
            <tr><th scope="row">{dateTime(e.at)}{#if crowded.has(e.at)}{" "}<span class="beside">Others were testing</span>{:else if isUnsure(e.at, unsure)}{" "}<span class="beside">May read low</span>{/if}</th><td>{speed(e.result.download)}</td><td>{speed(e.result.upload)}</td><td>{ms(e.result.ping.median)}</td></tr>
          {/each}
        </tbody>
      </table></div>
      <p class="note">Measured in a web browser at {site.name === "Speed test" ? "" : `${site.name}, `}{location.host}, 3 to 8 seconds each way over {shared ? (shared === inReport.length ? "one connection" : "5 connections, or one where noted") : "5 connections"}. Typical means the median. Wi-Fi, other devices and the test server can lower results; tests on a cable are the strongest evidence.</p>
    {:else if watched.length || outages || finderTests.length}
      <p>No speed tests in this period.{#if awayInReport}{" "}{awayText(awayInReport)}{/if} Times are in {zone}.</p>
      {@render dropped()}
      {@render finderOutages()}
    {:else}
      <p>No tests in this period.{#if awayInReport}{" "}{awayText(awayInReport)}{/if}</p>
    {/if}
    {/key}
  </article>
{/if}

<style>
  p { overflow-wrap: anywhere; }
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; margin-block: 0.75rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 1rem; }
  label { max-width: 100%; display: inline-flex; align-items: center; gap: 0.6rem; margin-bottom: 0.5rem; font-size: 0.875rem; color: var(--ink-2); }
  .row label { margin: 0; }
  select { min-width: 0; max-width: 14rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .report { max-width: 46rem; padding: 1.25rem; background: var(--surface); border: 1px solid var(--grid); border-radius: 0.875rem; }
  .part { margin: 1.25rem 0 0.25rem; font-size: 0.9375rem; }
  .part:first-child { margin-top: 0; }
  .claim { margin-top: 0.75rem; font-weight: 600; }
  .report h3 { margin: 0 0 0.25rem; font-size: 1.25rem; font-weight: 600; }
  h3:focus { outline: none; }
  h4 { margin: 1.25rem 0 0.25rem; font-size: 0.9375rem; font-weight: 600; }
  table { width: 100%; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
  thead th { font-size: 0.875rem; color: var(--ink-2); vertical-align: bottom; }
  .beside { display: block; font-size: 0.875rem; color: var(--ink-2); }
  @media (max-width: 40rem) { .report { padding: 1rem; } table { font-size: 0.875rem; } }
  /* Five columns side by side would push the smallest phones' page sideways. */
  @media (max-width: 22.5rem) { .report { padding: 0.75rem; } table, thead th { font-size: 0.8125rem; } th, td { padding-inline: 0.15rem; } }
  /* With a report open, only the report prints, in light colors. */
  @media print {
    :global(:root:has(.layer[open] .tool > [open] .report)) { color-scheme: light; background: none; font-size: 10pt; }
    :global(:root:has(.layer[open] .tool > [open] .report) main), :global(:root:has(.layer[open] .tool > [open] .report) .layer .inside), :global(:root:has(.layer[open] .tool > [open] .report) .tools), :global(:root:has(.layer[open] .tool > [open] .report) .cards) { display: block; padding: 0; }
    :global(:root:has(.layer[open] .tool > [open] .report) main > :not(:has(.report))), :global(:root:has(.layer[open] .tool > [open] .report) .inside > :not(:has(.report))), :global(:root:has(.layer[open] .tool > [open] .report) .tool:not(:has(.report))), :global(:root:has(.layer[open] .tool > [open] .report) .group:not(:has(.report))), :global(:root:has(.layer[open] .tool > [open] .report) .group > p), :global(:root:has(.layer[open] .tool > [open] .report) .layer > summary), :global(:root:has(.layer[open] .tool > [open] .report) .tool summary), :global(#app:has(.layer[open] .tool > [open] .report) > :not(main)) { display: none; }
    :global(:root:has(.layer[open] .tool > [open] .report) .layer), :global(:root:has(.layer[open] .tool > [open] .report) .tools), :global(:root:has(.layer[open] .tool > [open] .report) .tool), :global(:root:has(.layer[open] .tool > [open] .report) .tool .body) { padding: 0; border: 0; background: none; }
    :global(:root:has(.layer[open] .tool > [open] .report)) .screen { display: none; }
    .report { max-width: none; padding: 0; border: 0; }
    th, td { padding-block: 0.1rem; }
    table { margin-block: 0.4rem; }
    h4 { margin-top: 0.8rem; }
    tr { break-inside: avoid; }
  }
</style>
