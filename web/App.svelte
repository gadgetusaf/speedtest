<script lang="ts">
  import { type Snippet, untrack } from "svelte";
  import { RefusedError, runSpeedTest, type Latency, type Phase } from "../engine/index.ts";
  import { combine, restore, restoredText, type Saved, takeBack, toBackup } from "./backup.ts";
  import Finder from "./Finder.svelte";
  import { type Found, loadFound, saveFound } from "./finder.ts";
  import { type Crowded, loadCrowded, saveCrowded } from "./crowded.ts";
  import Gauge from "./Gauge.svelte";
  import SpeedChart, { type Point } from "./SpeedChart.svelte";
  import Diagnosis from "./Diagnosis.svelte";
  import { diagnose, fair } from "./diagnose.ts";
  import { dateTime, ms, refusalText, speed } from "./format.ts";
  import History from "./History.svelte";
  import Insights from "./Insights.svelte";
  import { loadWatches, saveWatches, type Watch } from "./drops.ts";
  import Monitor from "./Monitor.svelte";
  import { fromLink } from "./move.ts";
  import Move from "./Move.svelte";
  import NameTest from "./NameTest.svelte";
  import { loadPlan, NO_PLAN, type Plan, planText, savePlan } from "./plan.ts";
  import PlanForm from "./PlanForm.svelte";
  import { compare, type Entry, fromHash, load, save, settle, tidyName } from "./record.ts";
  import Repeat from "./Repeat.svelte";
  import { site } from "./site.ts";
  import Share from "./Share.svelte";
  import ToolRow from "./Tool.svelte";
  import { finderNews, historyNews, loadOpen, saveOpen, type State, timesNews, type Tool, TOOLS } from "./tools.ts";
  import WifiCheck from "./WifiCheck.svelte";

  const WARMUP = 2;
  const DURATION = 8;
  const CROWDED = "Other tests were running on this server, so this may read low.";

  let phase = $state<Phase | null>(null);
  /** The last test run on this page. */
  let latest = $state.raw<Entry | null>(null);
  /** The result in the address: undefined if there is none, null if broken. */
  let linked = $state.raw(fromHash(location.hash));
  /** A code in the address, to get another device's tests: undefined if there is none, null if broken. */
  let incoming = $state(takeCode());
  let history = $state.raw(loadHistory());
  let crowded = $state.raw(readCrowded());
  let saveFailed = $state(false);
  let message = $state("");
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let download = $state.raw<Point[]>([]);
  let upload = $state.raw<Point[]>([]);
  let wasHidden = $state(false);
  let shared = $state(false);
  let plan = $state.raw(readPlan());
  let repeating = $state(false);
  let watches = $state.raw(readWatches());
  let found = $state.raw(readFound());
  let open = $state(readOpen());
  /** What the tools that keep their own state say about it. */
  let states = $state<Partial<Record<Tool, State>>>({});
  /** News of closed rows, for screen readers. */
  let said = $state("");
  let online = $state(true);
  let abort: AbortController | null = null;
  let main = $state<HTMLButtonElement>();

  const running = $derived(phase !== null);
  const shown = $derived(running ? null : (linked ?? latest));
  const result = $derived(shown?.result ?? null);
  /** Opened from a link or the history, not just measured. */
  const opened = $derived(shown !== null && shown === linked && shown.at !== latest?.at);
  /** The one on screen as saved, with its name; undefined if it isn't ours. */
  const saved = $derived(shown ? history.find((e) => e.at === shown.at) : undefined);
  const mine = $derived(saved !== undefined);
  const comparison = $derived(saved ? compare(saved, history) : null);
  // Someone else's result says nothing about this person's plan.
  const planFor = $derived(opened && !mine ? NO_PLAN : plan);
  const diagnosis = $derived(result && diagnose(result, planFor));
  const reached = $derived(result && planText(result, planFor));
  const names = $derived([...new Set(history.flatMap((e) => e.name ?? []))]);
  const speeds = $derived(result ?? live);
  const status = $derived(
    phase === "ping" ? "Measuring ping…"
    : phase === "download" ? "Testing download…"
    : phase === "upload" ? "Testing upload…"
    : diagnosis ? diagnosis.headline
    : linked === null ? "That link doesn't contain a readable result. It may have been cut off."
    : message || (online ? "Takes about 25 seconds." : "You're offline, so tests can't run. Your saved tests are below."),
  );
  const gauge = $derived(
    phase === "ping" ? { label: "Ping", value: live.ping ? ms(live.ping) : "–", unit: "ms" }
    : phase === "upload" ? { label: "Upload", value: speed(live.upload), unit: "Mbps" }
    : phase === "download" || result ? { label: "Download", value: speed(speeds.download), unit: "Mbps" }
    : { label: "Ready", value: "0", unit: "Mbps" },
  );

  /** The code works once, so it shouldn't stay in the address. */
  function takeCode() {
    const code = fromLink(location.hash);
    if (code !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return code;
  }
  function onhashchange() {
    const code = takeCode();
    if (code === undefined) linked = fromHash(location.hash);
    else incoming = code;
  }

  function hear(tool: Tool, s: State) {
    // Called from the tools' effects, which shouldn't run again because of this.
    untrack(() => {
      if (!open[tool] && s.say && s.say !== states[tool]?.say) said = `${TOOLS[tool]}: ${s.say}`;
      states[tool] = s;
    });
  }
  const reports = {
    wifi: (s: State) => hear("wifi", s),
    monitor: (s: State) => hear("monitor", s),
    repeat: (s: State) => hear("repeat", s),
    move: (s: State) => hear("move", s),
  };
  function choose(tool: Tool, now: boolean) {
    said = "";
    try {
      saveOpen(localStorage, tool, now);
    } catch {
      // It still opens.
    }
  }

  // Some browsers block storage altogether, and even looking at it throws.
  function loadHistory(): Entry[] {
    try {
      return load(localStorage);
    } catch {
      return [];
    }
  }
  function readCrowded(): Crowded {
    try {
      return loadCrowded(localStorage, history);
    } catch {
      return new Set();
    }
  }
  function markCrowded(at: number[]) {
    if (!at.length) return;
    crowded = new Set([...crowded, ...readCrowded(), ...at]); // another tab may have added some
    keepCrowded();
  }
  function keepCrowded() {
    try {
      saveCrowded(localStorage, crowded);
    } catch {
      // Shown until the page is closed.
    }
  }
  function readOpen() {
    try {
      return loadOpen(localStorage);
    } catch {
      return loadOpen(null);
    }
  }
  function readPlan(): Plan {
    try {
      return loadPlan(localStorage);
    } catch {
      return NO_PLAN;
    }
  }
  function readWatches(): Watch[] {
    try {
      return loadWatches(localStorage);
    } catch {
      return [];
    }
  }
  function setWatches(w: Watch[]) {
    watches = w;
    try {
      saveWatches(localStorage, w);
    } catch {
      // Shown until the page is closed.
    }
  }
  function readFound(): Found | null {
    try {
      return loadFound(localStorage);
    } catch {
      return null;
    }
  }
  function setFound(f: Found | null): boolean {
    found = f;
    try {
      saveFound(localStorage, f);
      return true;
    } catch {
      return false;
    }
  }
  function setPlan(p: Plan) {
    plan = p;
    try {
      savePlan(localStorage, p);
    } catch {
      // It still works until the page is closed.
    }
  }
  function rename(at: number, text: string) {
    const name = tidyName(text);
    setHistory(loadOr(history).map((e) => (e.at === at ? { at, result: e.result, ...(name && { name }) } : e)));
  }
  /** What is saved now, as another tab may have changed it. */
  const loadOr = (fallback: Entry[]) => (saveFailed ? fallback : loadHistory());
  function setHistory(entries: Entry[]) {
    const gone = (e: Entry) => history.some((h) => h.at === e.at) && !entries.some((h) => h.at === e.at);
    if (linked && gone(linked)) clearLink(); // it was deleted while open
    history = entries;
    try {
      saveFailed = !save(localStorage, entries);
    } catch {
      saveFailed = true;
    }
  }
  /** Everything saved here, as another tab may have changed it. */
  const everything = (): Saved => ({ entries: loadOr(history), plan, crowded, watches, found });
  function keep(s: Saved) {
    setHistory(s.entries);
    setPlan(s.plan);
    if (s.watches !== watches) setWatches(s.watches);
    if (s.found !== found) setFound(s.found);
    crowded = s.crowded;
    keepCrowded();
  }
  /** Says what a backup would add, without adding it. */
  function lookAt(text: string): { text: string; news: boolean } | null {
    const have = everything();
    const r = restore(text, have.entries);
    if (!r) return null;
    const { news } = combine(have, r);
    return { text: restoredText(r, news, false), news: news.length > 0 };
  }
  /** Adds a backup; `undo` takes it back. */
  function addBackup(text: string): { text: string; undo: () => void } | null {
    const before = everything();
    const r = restore(text, before.entries);
    if (!r) return null;
    const { next, news } = combine(before, r);
    keep(next);
    return { text: restoredText(r, news), undo: () => keep(takeBack(everything(), before, next)) };
  }
  function clearLink() {
    if (linked === undefined) return;
    window.history.replaceState(null, "", location.pathname + location.search);
    linked = undefined;
  }

  function toggle() {
    if (!abort) return void run();
    repeating = false;
    abort.abort();
  }
  const runCheck = async (name: string) => ((await run(name)) ? latest : null);
  /** Repeated tests carry on the name given to the one before. */
  async function repeat(): Promise<Entry | null> {
    if (!(await run(repeats > 0 ? history[0]?.name : undefined))) return null;
    repeats++;
    return latest;
  }
  let repeats = 0;
  $effect(() => { if (!repeating) repeats = 0; });

  /** Runs a test and says whether it finished. */
  async function run(name?: string): Promise<boolean> {
    const controller = (abort = new AbortController());
    clearLink();
    phase = "ping";
    latest = null;
    message = "";
    live = { ping: 0, download: 0, upload: 0 };
    download = [];
    upload = [];
    wasHidden = document.hidden;
    shared = false;
    try {
      const r = await runSpeedTest({
        warmup: WARMUP,
        duration: DURATION,
        signal: controller.signal,
        onProgress: (p) => {
          phase = p.phase;
          live[p.phase] = p.value;
          const point = { s: p.t / 1000, mbps: p.value };
          if (p.phase === "download" && p.t > 0) download = [...download, point];
          if (p.phase === "upload" && p.t > 0) upload = [...upload, point];
        },
      });
      clearLink(); // a history link may have been clicked meanwhile
      shared = r.shared ?? false;
      latest = settle({ at: Date.now(), result: fair(r), ...(name && { name }) });
      // Read again first: another tab may have added a test.
      setHistory([latest, ...loadOr(history)]);
      if (r.crowded) markCrowded([latest.at]);
      return true;
    } catch (e) {
      live = { ping: 0, download: 0, upload: 0 };
      message = controller.signal.aborted
        ? "Test stopped."
        : e instanceof RefusedError ? refusalText(e.refusal)
        : `The test couldn't finish (${(e as Error).message}). Check your connection and try again.`;
      return false;
    } finally {
      phase = null;
      abort = null;
    }
  }

  const pingText = (p: Latency | null | undefined) => (p ? `${ms(p.median)} ms` : "–");
  const rows = $derived([
    { name: "Download", key: "download", value: result ? `${speed(result.download)} Mbps` : "–", note: "Loading pages, streaming, getting files" },
    { name: "Upload", key: "upload", value: result ? `${speed(result.upload)} Mbps` : "–", note: "Sending files, backups, your side of video calls" },
    { name: "Ping", key: "", value: pingText(result?.ping), note: "Delay before anything responds, when idle" },
    ...(site.busyPing ? [
    { name: "Ping while downloading", key: "", value: pingText(result?.downloadPing), note: "The same delay with the connection busy" },
    { name: "Ping while uploading", key: "", value: pingText(result?.uploadPing), note: "High here means calls break up during uploads" },
    ] : []),
    {
      name: "Jitter", key: "", value: result ? `${ms(result.ping.jitter)} ms` : "–",
      note: result?.ping.spikes
        ? `Typical wobble in ping. ${result.ping.spikes} of ${result.ping.count} pings spiked, up to ${ms(result.ping.max)} ms`
        : "Typical wobble in ping; lower is steadier",
    },
  ]);
</script>

<svelte:window
  bind:online
  {onhashchange}
  onstorage={() => { history = loadHistory(); crowded = readCrowded(); }}
/>
<svelte:document onvisibilitychange={() => { if (running && document.hidden) wasHidden = true; }} />

<main>
  <h1>{site.name}</h1>
  <section class="meter" aria-label="Test">
    <Gauge download={speeds.download} upload={speeds.upload} {...gauge} />
    <button bind:this={main} class={{ running }} onclick={toggle}>{running ? "Stop" : opened ? "Test my connection" : result || message ? "Run again" : "Start test"}</button>
    <p class="status" role="status">{status}</p>
    <p class="fine">
      {#if result && !opened}
        {#if shown && crowded.has(shown.at)}{CROWDED}{/if}
        {#if shared}This site's setup put the whole test on one connection, so fast speeds may read low{site.busyPing ? " and busy ping high" : ""}.{/if}
        {#if wasHidden}This page was in the background for part of the test, so the result may be low.{/if}
      {:else if !running && !result}
        Fast connections can use several GB of data per test.
      {/if}
    </p>
    {#if shown}{#key shown}<Share entry={shown} />{#if saved}<NameTest name={saved.name ?? ""} known={names} onchange={(name) => rename(saved.at, name)} />{/if}{/key}{/if}
  </section>
  {#if diagnosis}
    <section class="diagnosis" aria-labelledby="diagnosis">
      <h2 id="diagnosis">What this means</h2>
      <Diagnosis {...diagnosis} />
    </section>
  {/if}
  {#if opened && shown}
    <section class="chart" aria-labelledby="opened">
      <h2 id="opened">{mine ? "Saved result" : "Shared result"}</h2>
      <p>{dateTime(shown.at)}</p>
      <p class="fine">
        {mine
          ? [comparison ?? "This is one of your earlier tests.", crowded.has(shown.at) && CROWDED].filter(Boolean).join(" ")
          : "Someone sent you this result. It describes their connection, not yours, and links can be edited, so it isn't proof."}
      </p>
      <button class="quiet" onclick={() => { clearLink(); main?.focus(); }}>Close this result</button>
    </section>
  {:else}
    <section class="chart" aria-labelledby="over-time">
      <h2 id="over-time">Speed over time (Mbps)</h2>
      <SpeedChart {download} {upload} warmup={WARMUP} length={WARMUP + DURATION} />
    </section>
  {/if}
  <section class="results" aria-labelledby="results">
    <h2 id="results">Results</h2>
    {#if comparison && !opened}<p class="compare">{comparison}</p>{/if}
    {#if reached}<p class="compare">{reached}</p>{/if}
    <dl>
      {#each rows as r (r.name)}
        <div>
          <dt>{#if r.key}<i class={r.key}></i>{/if}{r.name}</dt>
          <dd class="value">{r.value}</dd>
          <dd class="note">{r.note}</dd>
        </div>
      {/each}
    </dl>
    {#if !opened || mine}<PlanForm {plan} onchange={setPlan} />{/if}
  </section>
  <div class="tools">
    {#snippet tool(id: Tool, state: Partial<State> | undefined, children: Snippet)}
      <ToolRow {id} {state} bind:open={open[id]} onchoose={(now) => choose(id, now)} {children} />
    {/snippet}
    {#snippet tests()}
      {#if saveFailed}<p class="fine">This browser won't let the page save anything, so these will be gone when you close it.</p>{/if}
      <History entries={history} {crowded} current={shown?.at ?? null} onchange={setHistory} backup={() => toBackup(everything())} onrestore={(text) => addBackup(text)?.text ?? restoredText(null, [])} />
    {/snippet}
    {#snippet times()}<Insights entries={history} {crowded} {plan} {watches} {found} />{/snippet}
    {#snippet wifi()}<WifiCheck entries={history} {plan} busy={running || repeating} {message} run={runCheck} stop={() => abort?.abort()} report={reports.wifi} />{/snippet}
    {#snippet monitor()}<Monitor {watches} onchange={setWatches} testing={running} report={reports.monitor} />{/snippet}
    {#snippet finder()}<Finder {found} onchange={setFound} />{/snippet}
    {#snippet repeated()}<Repeat recent={history.slice(0, 10).map((e) => e.result)} {plan} {running} blocked={running} run={repeat} bind:active={repeating} report={reports.repeat} />{/snippet}
    {#snippet move()}<Move bind:incoming any={history.length > 0 || watches.length > 0 || found !== null} backup={() => toBackup(everything())} look={lookAt} add={addBackup} report={reports.move} show={() => (open.move = true)} />{/snippet}
    {@render tool("history", { news: historyNews(history) }, tests)}
    {#if history.length > 0 || found}{@render tool("times", { news: timesNews(history, crowded) }, times)}{/if}
    {@render tool("wifi", states.wifi, wifi)}
    {@render tool("monitor", states.monitor, monitor)}
    {@render tool("finder", { news: finderNews(found) }, finder)}
    {@render tool("repeat", states.repeat, repeated)}
    {@render tool("move", states.move, move)}
    <p class="sr" role="status">{said}</p>
  </div>
  <footer><a href="/privacy">Privacy policy</a></footer>
</main>

<style>
  /* What the page scrolls to stays clear of the bars that float over it in Safari on an iPhone. */
  :global(html) { scroll-padding-block: 4rem 6rem; }
  main {
    display: grid; gap: 1.5rem 3rem; max-width: 66rem; margin: 0 auto; padding: 1.25rem 1.25rem 3rem;
    grid-template-columns: minmax(0, 1fr);
  }
  h1 { font-size: 1.125rem; font-weight: 600; overflow-wrap: anywhere; }
  h2 { font-size: 0.9375rem; font-weight: 600; margin-bottom: 0.5rem; }
  .tools { border-bottom: 1px solid var(--grid); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  footer { font-size: 0.875rem; color: var(--ink-2); }
  .meter { text-align: center; }
  button:not(.quiet) {
    min-width: 11rem; min-height: 3rem; padding: 0.6rem 1.5rem; border: 0; border-radius: 0.5rem;
    font: inherit; font-weight: 600; cursor: pointer; color: var(--accent-ink); background: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-edge);
  }
  button:not(.quiet):hover { opacity: 0.88; }
  button.running:not(.quiet) { color: var(--ink); background: transparent; box-shadow: inset 0 0 0 2px var(--axis); }
  .status { margin: 1rem auto 0; max-width: 30rem; min-height: 3em; text-wrap: balance; }
  .fine { min-height: 1.5em; font-size: 0.875rem; color: var(--ink-2); }
  .chart .quiet { margin-top: 1rem; }
  .compare { margin-bottom: 0.75rem; }
  .chart { background: var(--surface); padding: 1rem; border-radius: 0.75rem; align-self: start; }
  dl > div { display: grid; grid-template-columns: 1fr auto; column-gap: 1rem; padding-block: 0.7rem; border-top: 1px solid var(--grid); }
  dt { display: flex; align-items: center; gap: 0.5rem; }
  dt i { width: 10px; height: 10px; border-radius: 50%; }
  i.download { background: var(--download); }
  i.upload { background: var(--upload); }
  .value { font-weight: 600; font-variant-numeric: tabular-nums; }
  .note { grid-column: 1 / -1; font-size: 0.875rem; color: var(--ink-2); }
  @media (min-width: 56rem) {
    main { grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); padding-block: 2rem 4rem; }
    h1, .diagnosis, .results, .tools, footer { grid-column: 1 / -1; }
    .chart { grid-area: 2 / 2; }
    dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 3rem; }
  }
</style>
