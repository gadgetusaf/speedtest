<script lang="ts">
  import { once } from "./twice.ts";
  import { tick } from "svelte";
  import { download } from "./card.ts";
  import { alone, atHome, type Crowded, SURE, surest, type Unsure } from "./crowded.ts";
  import Compare from "./Compare.svelte";
  import { diagnose } from "./diagnose.ts";
  import { MAX_FILE } from "./backup.ts";
  import { dateTime, fileStamp, ms, speed } from "./format.ts";
  import { least } from "./limit.ts";
  import { byName, type Entry, toCsv, toHash } from "./record.ts";
  import { site } from "./site.ts";
  import TrendChart from "./TrendChart.svelte";
  import { groupBy } from "../engine/compat.ts";
  import { median } from "../engine/stats.ts";
  import Words from "./Words.svelte";

  interface Props {
    entries: Entry[];
    /** `at` of the entry on screen, if it is in the list. */
    current: number | null;
    crowded: Crowded;
    /** Tests that may read low for other reasons. */
    unsure?: Unsure;
    /** Tests on mobile data. */
    mobile?: Crowded;
    onchange: (entries: Entry[]) => void;
    backup: () => string;
    /** Adds a backup and says what happened. `undo` takes back what was added, and returns a
     * warning if that couldn't be saved. */
    onrestore: (text: string) => { text: string; news: boolean; undo?: () => string };
    /** Someone picked this test from the list. */
    onpick: (hash: string) => void;
  }
  let { entries, current, crowded, unsure = SURE, mobile = new Set<number>(), onchange, backup, onrestore, onpick }: Props = $props();

  const FIRST = 10;
  const MORE = 100;
  let shown = $state(FIRST);
  let removed = $state.raw<Entry[]>([]);
  const rows = $derived(entries.slice(0, shown).map((e) => ({ ...e, busy: diagnose(e.result).busy })));

  const named = $derived(entries.filter((e) => e.name));
  // A place tested while the server was busy isn't a slow place, and neither is one on mobile data.
  // Nor is one that was in a background tab now and then.
  const counted = $derived([...groupBy(atHome(alone(named, crowded), mobile), (e) => e.name!).values()].flatMap((es) => surest(es, unsure)));
  const groups = $derived(byName(counted));
  const left = $derived.by(() => {
    const here = new Set(counted);
    return groups.length ? named.filter((e) => !here.has(e)) : [];
  });
  /** Why, as far as it is so. */
  const why = $derived.by(() => {
    const plain = left.filter((e) => !crowded.has(e.at) && !mobile.has(e.at));
    return [
      left.some((e) => crowded.has(e.at)) && "while others were testing", left.some((e) => mobile.has(e.at)) && "on mobile data",
      plain.some((e) => unsure.hidden.has(e.at)) && "with the page in the background", plain.some((e) => unsure.shared.has(e.at)) && "over a single connection",
    ].filter(Boolean).join(" or ");
  });
  /** What is usual here, without tests slowed by others on the server, and without those on
   * mobile data or that may read low unless there are no others. */
  const usual = $derived.by(() => {
    const all = alone(entries, crowded);
    const home = atHome(all, mobile);
    const es = surest(home.length ? home : all, unsure);
    if (es.length < 2) return [];
    const line = (name: string, unit: string, v: number[], show: (n: number) => string, plain = show) =>
      ({ name, unit, value: show(median(v)), range: `${plain(Math.min(...v))} to ${plain(Math.max(...v))}` });
    return [
      line("Usual download", "Mbps", es.map((e) => e.result.download), (n) => least(n, "download"), speed),
      line("Usual upload", "Mbps", es.map((e) => e.result.upload), (n) => least(n, "upload"), speed),
      line("Usual ping", "ms", es.map((e) => e.result.ping.median), ms),
    ];
  });

  let restored = $state("");
  /** The last backup that added something. Only the latest step can be undone: once this one
   * is taken back, tests deleted before it can be too. */
  let added = $state.raw<{ text: string; undo: () => string } | null>(null);
  let file = $state<HTMLInputElement>();
  let restoreButton = $state<HTMLButtonElement>();
  let undoButton = $state<HTMLButtonElement>();
  let moreButton = $state<HTMLButtonElement>();
  let table = $state<HTMLTableElement>();

  // The button just pressed disappears, so move focus rather than lose it.
  async function remove(gone: Entry[]) {
    removed = gone;
    restored = "";
    added = null;
    onchange(entries.filter((e) => !gone.includes(e)));
    await tick();
    undoButton?.focus({ preventScroll: true });
    undoButton?.scrollIntoView({ block: "nearest" }); // a shorter list pulls it up, in Safari out of view
  }
  async function show(n: number) {
    const old = shown;
    shown = n;
    await tick();
    (moreButton ?? table?.querySelectorAll("a")[old])?.focus({ preventScroll: true });
    if (n < old) moreButton?.scrollIntoView({ block: "nearest" }); // a much shorter list leaves it far above
  }
  async function undo() {
    const back = removed[0]!.at;
    // Some may have come back from another device meanwhile.
    const here = new Set(entries.map((e) => e.at));
    onchange([...entries, ...removed.filter((e) => !here.has(e.at))].sort((a, b) => b.at - a.at));
    removed = [];
    await tick();
    (table?.querySelector<HTMLElement>(`[data-at="${back}"]`) ?? table?.querySelector("a"))?.focus({ preventScroll: true });
  }
  async function pick(input: HTMLInputElement) {
    const f = input.files?.[0];
    if (!f) return;
    try {
      const text = f.size > MAX_FILE ? "" : await f.text(); // nothing of ours is that big
      const done = onrestore(text);
      if (done.news && done.undo) {
        added = { text: done.text, undo: done.undo };
        restored = "";
      } else restored = done.text;
    } catch {
      restored = "That file couldn't be opened. Nothing was changed.";
    }
    input.value = ""; // so the same file can be picked again
  }
  async function takeBack() {
    restored = `Taken back.${added!.undo()}`;
    added = null;
    await tick();
    restoreButton?.focus({ preventScroll: true });
    restoreButton?.scrollIntoView({ block: "nearest" }); // a shorter list pulls it up
  }
  const saveBackup = () => download(new Blob([backup()], { type: "application/json" }), `speed-tests-backup-${fileStamp(Date.now())}.json`);
  // It starts with a mark that tells Excel the names are in UTF-8.
  const exportCsv = () => download(new Blob(["\uFEFF", toCsv(entries, crowded, mobile)], { type: "text/csv" }), `speed-tests-${fileStamp(Date.now())}.csv`);
</script>

{#if usual.length > 0}
  <dl>
    {#each usual as u (u.name)}<div><dt>{u.name}</dt><dd class="value"><Words text={u.value} /> <span>{u.unit}</span></dd><dd><Words text={u.range} /></dd></div>{/each}
  </dl>
{/if}
{#if entries.length > 1}<TrendChart {entries} />{/if}

{#if groups.length > 0}
  <h3>By name</h3>
  <div class="scroll"><table>
    <thead>
      <tr>
        <th scope="col">Typical result</th><th scope="col">Down<span class="unit">&nbsp;Mbps</span></th><th scope="col">Up<span class="unit">&nbsp;Mbps</span></th>
        {#if site.busyPing}<th scope="col">Busy ping<span class="unit">&nbsp;ms</span></th>{/if}<th scope="col">Tests</th>
      </tr>
    </thead>
    <tbody>
      {#each groups as g (g.name)}
        <tr translate="no"><th scope="row">{g.name}</th><td>{speed(g.download)}</td><td>{speed(g.upload)}</td>{#if site.busyPing}<td>{g.busy === null ? "–" : ms(g.busy)}</td>{/if}<td>{g.count}</td></tr>
      {/each}
    </tbody>
  </table></div>
  {#if left.length}<p class="note"><Words text={`${left.length} ${left.length === 1 ? "test" : "tests"} made ${why} ${left.length === 1 ? "is" : "are"} left out here.`} /></p>{/if}
  <h3>All tests</h3>
{/if}

{#if entries.length > 0}
  <div class="scroll"><table bind:this={table}>
    <thead>
      <tr>
        <th scope="col">Test</th><th scope="col">Down<span class="unit">&nbsp;Mbps</span></th><th scope="col">Up<span class="unit">&nbsp;Mbps</span></th>
        <th scope="col" class="wide">Ping<span class="unit">&nbsp;ms</span></th>{#if site.busyPing}<th scope="col" class="wide">Busy ping<span class="unit">&nbsp;ms</span></th>
        <th scope="col">Grade</th>{/if}<th scope="col"><span class="sr">Delete</span></th>
      </tr>
    </thead>
    <tbody>
      {#each rows as e (e.at)}
        <tr class={{ current: e.at === current }}>
          <th scope="row"><a data-at={e.at} href={toHash(e)} onclick={(c) => { if (!c.metaKey && !c.ctrlKey && !c.shiftKey && !c.altKey) onpick(toHash(e)); }} aria-current={e.at === current ? "true" : undefined}>{dateTime(e.at)}</a>{#if e.name}<span class="name" translate="no">{e.name}</span>{/if}{#if crowded.has(e.at)}<span class="name">Other tests were running</span>{/if}{#if mobile.has(e.at)}<span class="name">On mobile data</span>{/if}</th>
          <td>{speed(e.result.download)}</td>
          <td>{speed(e.result.upload)}</td>
          <td class="wide">{ms(e.result.ping.median)}</td>
          {#if site.busyPing}<td class="wide">{e.busy ? ms(e.busy.ping) : "–"}</td>
          <td>{e.busy?.grade ?? "–"}</td>{/if}
          <td>
            <button class="delete" aria-label="Delete test from {dateTime(e.at)}" onclick={once(() => remove(entries.filter((x) => x.at === e.at)))}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </td>
        </tr>
      {/each}
    </tbody>
  </table></div>
{/if}
{#if entries.length > FIRST}
  <div class="actions">
    {#if shown < entries.length}<button bind:this={moreButton} class="quiet" onclick={() => show(shown + MORE)}><Words text={entries.length - shown > MORE ? `Show ${MORE} more of ${entries.length.toLocaleString("en-US")}` : `Show all ${entries.length.toLocaleString("en-US")}`} /></button>{/if}
    {#if shown > FIRST}<button class="quiet" onclick={() => show(FIRST)}>Show latest {FIRST}</button>{/if}
  </div>
{/if}
<!-- Beside the buttons that act on it. -->
<p class="note keep">
  <Words text={entries.length > 0 ? "Saved only in this browser. Clearing your browsing data removes them, and Safari may after a week without a visit, so back up any you want to keep." : "Tests you run will be listed here, saved only in this browser."} />
</p>
<div class="actions">
  {#if entries.length > 0}
    <button class="quiet" onclick={exportCsv}>Export CSV</button>
    <button class="quiet" onclick={saveBackup}>Back up</button>
  {/if}
  <button bind:this={restoreButton} class="quiet" onclick={() => file?.click()}>Restore a backup</button>
  <input bind:this={file} type="file" accept=".json,application/json" hidden onchange={(e) => pick(e.currentTarget)} />
  {#if entries.length > 0}<button class="quiet all" onclick={once(() => remove(entries))}>Delete all</button>{/if}
</div>
{#if entries.length > 1}<Compare {entries} />{/if}
<p class={{ note: true, undoable: added !== null || removed.length > 0 }} role="status">
  <Words text={restored} />
  {#if added}
    <Words text={added.text} /> <button class="undo" onclick={takeBack}>Undo</button>
  {:else if removed.length > 0}
    <Words text={`Deleted ${removed.length === 1 ? "1 test" : `${removed.length} tests`}.`} /> <button bind:this={undoButton} class="undo" onclick={undo}>Undo</button>
  {/if}
</p>

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); margin-block: 0.75rem; min-height: 1.5em; }
  .keep { max-width: 46rem; margin-top: 1.25rem; }
  .keep:first-child { margin-top: 0; }
  /* The deleted test may be far up a long list. While Undo has the focus, it stays in view there. */
  .undoable:focus-within { position: sticky; bottom: 0.5rem; z-index: 1; padding: 0.375rem 0.75rem; background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; max-width: 34rem; font-size: 0.8125rem; color: var(--ink-2); font-variant-numeric: tabular-nums; }
  dl div { display: flex; flex-direction: column; overflow-wrap: anywhere; }
  .value { margin-top: auto; font-size: 1.375rem; font-weight: 600; line-height: 1.3; color: var(--ink); }
  .value span { font-size: 0.8125rem; font-weight: 400; color: var(--ink-2); }
  table { width: 100%; margin-top: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.25rem 0.4rem; text-align: right; font-weight: 400; border-bottom: 1px solid var(--grid); }
  th:first-child { text-align: left; padding-left: 0; }
  td:last-child, th:last-child { width: 2.5rem; padding-right: 0; }
  thead th { font-size: 0.875rem; color: var(--ink-2); vertical-align: bottom; }
  tbody a { display: inline-block; padding-block: 0.35rem; }
  a { color: inherit; text-underline-offset: 0.2em; text-decoration-color: var(--axis); }
  a:hover { text-decoration-color: currentColor; }
  .current th, .current td { font-weight: 600; }
  .delete { display: inline-grid; place-items: center; width: 2.5rem; height: 2.5rem; padding: 0; border: 0; border-radius: 0.375rem; background: none; color: var(--ink-2); cursor: pointer; }
  .delete:hover { background: var(--grid); color: var(--ink); }
  .delete svg { width: 1rem; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; }
  h3 { margin: 1.5rem 0 0; font-size: 0.875rem; font-weight: 600; }
  h3 + .scroll table { margin-top: 0.25rem; }
  .name { display: block; font-size: 0.875rem; color: var(--ink-2); }
  tbody th { overflow-wrap: anywhere; }
  th, td { min-width: 0; }
  .undo { min-height: 2.5rem; padding: 0.2rem 0.5rem; border: 0; background: none; font: inherit; color: var(--ink); text-decoration: underline; cursor: pointer; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.75rem; }
  .all { margin-left: auto; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @media (max-width: 40rem) { .wide, .unit { display: none; } table { font-size: 0.9375rem; } th, td { padding-inline: 0.25rem; } .all { margin-left: 0; } }
</style>
