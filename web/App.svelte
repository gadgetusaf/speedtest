<script lang="ts">
  import { type Snippet, tick, untrack } from "svelte";
  import { LoadError, RefusedError, runSpeedTest, type Latency, type Phase } from "../engine/index.ts";
  import { combine, restore, restoredText, type Saved, takeBack, toBackup } from "./backup.ts";
  import { askText, type DataUse, loadData, movedGB, saveData, tooMuch } from "./data.ts";
  import { type Device, fromHash as deviceFrom } from "./device.ts";
  import DeviceCheck from "./DeviceCheck.svelte";
  import DataForm from "./DataForm.svelte";
  import Finder from "./Finder.svelte";
  import { type Found, loadFound, merge, packFound, saveFound } from "./finder.ts";
  import { type Crowded, loadCrowded, saveCrowded } from "./crowded.ts";
  import Guide from "./Guide.svelte";
  import type { Go } from "./guide.ts";
  import Gauge from "./Gauge.svelte";
  import SpeedChart, { type Point } from "./SpeedChart.svelte";
  import Diagnosis from "./Diagnosis.svelte";
  import { diagnose, fair } from "./diagnose.ts";
  import { atLimit, LIMITED } from "./limit.ts";
  import { dateTime, ms, refusalText, speed } from "./format.ts";
  import History from "./History.svelte";
  import Insights from "./Insights.svelte";
  import { loadWatches, saveWatches, type Watch } from "./drops.ts";
  import Monitor from "./Monitor.svelte";
  import { fromLink } from "./move.ts";
  import Move from "./Move.svelte";
  import NameTest from "./NameTest.svelte";
  import { cleanPlan, loadPlan, NO_PLAN, type Plan, planText, savePlan } from "./plan.ts";
  import PlanForm from "./PlanForm.svelte";
  import { compare, encode, type Entry, fromHash, load, rebase, save, settle, tidyName } from "./record.ts";
  import { testGB } from "./repeat.ts";
  import Repeat from "./Repeat.svelte";
  import { logNotice, site } from "./site.ts";
  import Share from "./Share.svelte";
  import ToolRow from "./Tool.svelte";
  import { finderNews, historyNews, loadOpen, saveOpen, type State, timesNews, type Tool, TOOLS } from "./tools.ts";
  import { type KeptCheck, loadKept, saveKept } from "./wifi.ts";
  import WifiCheck from "./WifiCheck.svelte";
  import WifiWalk from "./WifiWalk.svelte";

  const WARMUP = 2;
  const DURATION = 8;
  const CROWDED = "Other tests were running on this server, so this may read low.";

  /** Some browsers block storage altogether, and even looking at it throws. */
  function stored<T>(use: () => T, or: T): T {
    try {
      return use();
    } catch {
      return or;
    }
  }
  const readHistory = () => stored(() => load(localStorage), []);
  const readCrowded = (es: Entry[]): Crowded => stored(() => loadCrowded(localStorage, es), new Set<number>());
  const readPlan = () => stored(() => loadPlan(localStorage), NO_PLAN);
  const readWatches = () => stored(() => loadWatches(localStorage), []);
  const readFound = () => stored(() => loadFound(localStorage), null);
  const readData = (or: DataUse) => stored(() => loadData(localStorage), or);
  /** What was last read or saved, to tell what changed here from what another tab changed. */
  const disk = { history: readHistory(), crowded: [] as number[], plan: readPlan(), watches: readWatches(), found: readFound() };
  disk.crowded = [...readCrowded(disk.history)];

  let phase = $state<Phase | null>(null);
  /** The last test run on this page. */
  let latest = $state.raw<Entry | null>(null);
  /** The result in the address: undefined if there is none, null if broken. */
  let linked = $state.raw(fromHash(location.hash));
  /** A code in the address, to get another device's tests: undefined if there is none, null if broken. */
  let incoming = $state(takeCode());
  /** Another device's speeds in the address, likewise. */
  let other = $state.raw<Device | null | undefined>(takeDevice());
  let history = $state.raw(disk.history);
  let crowded = $state.raw<Crowded>(new Set(disk.crowded));
  let saveFailed = $state(false);
  let message = $state("");
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let download = $state.raw<Point[]>([]);
  let upload = $state.raw<Point[]>([]);
  let wasHidden = $state(false);
  let shared = $state(false);
  let plan = $state.raw(disk.plan);
  let repeating = $state(false);
  let data = $state.raw(readData(loadData({ getItem: () => null })));
  /** A question about the data limit, while it is on screen. */
  let asking = $state.raw<{ text: string; answer: (yes: boolean) => void } | null>(null);
  let dialog = $state<HTMLDialogElement>();
  /** Why repeated tests stopped by themselves. */
  let heldBack = $state("");
  let kept = $state.raw(stored(() => loadKept(localStorage), null));
  let watches = $state.raw(disk.watches);
  let found = $state.raw(disk.found);
  let open = $state(stored(() => loadOpen(localStorage), loadOpen(null)));
  /** What the tools that keep their own state say about it. */
  let states = $state<Partial<Record<Tool, State>>>({});
  /** News of closed rows, for screen readers. */
  let said = $state("");
  let online = $state(true);
  let abort: AbortController | null = null;
  let main = $state<HTMLButtonElement>();
  let meter = $state<HTMLElement>();
  let heading = $state<HTMLElement>();

  const running = $derived(phase !== null);
  const shown = $derived(running ? null : (linked ?? latest));
  const result = $derived(shown?.result ?? null);
  /** Opened from a link or the history, not just measured. */
  const opened = $derived(shown !== null && shown === linked && !same(shown, latest));
  /** The one on screen as saved, with its name; undefined if it isn't ours. */
  const saved = $derived(shown ? history.find((e) => same(e, shown)) : undefined);
  const mine = $derived(saved !== undefined);
  const comparison = $derived(saved ? compare(saved, history, crowded) : null);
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
    : linked === null && location.hash === "#r=gone" ? "That short link has expired or was deleted."
    : linked === null ? "That link doesn't contain a readable result. It may have been cut off."
    : message || (online ? "Takes about 25 seconds." : "You're offline, so tests can't run. Your saved tests are below."),
  );
  const gauge = $derived(
    phase === "ping" ? { label: "Ping", value: live.ping ? ms(live.ping) : "–", unit: "ms" }
    : phase === "upload" ? { label: "Upload", value: speed(live.upload), unit: "Mbps" }
    : phase === "download" || result ? { label: result && atLimit(result.download, "download") ? "Download, at least" : "Download", value: speed(speeds.download), unit: "Mbps" }
    : { label: "Ready", value: "0", unit: "Mbps" },
  );

  /** Links can be edited, so the time alone doesn't tell. Names aren't in them. */
  function same(a: Entry, b: Entry | null): boolean {
    return a.at === b?.at && encode(a) === encode(b);
  }
  /** The code works once, so it shouldn't stay in the address. */
  function takeCode() {
    const code = fromLink(location.hash);
    if (code !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return code;
  }
  function takeDevice() {
    const d = deviceFrom(location.hash);
    if (d !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return d;
  }
  function onhashchange() {
    const device = takeDevice();
    if (device !== undefined) return void (other = device);
    const code = takeCode();
    if (code === undefined) linked = fromHash(location.hash);
    else incoming = code;
  }

  /** A picked test opens at the top, which may be far away from the list. */
  async function showPicked(hash: string) {
    if (running) return;
    linked = fromHash(hash); // the address follows only after the click
    await tick();
    heading?.focus({ preventScroll: true }); // not there if this is the test just done
    meter?.scrollIntoView();
  }

  async function openTool(tool: Tool) {
    open[tool] = true;
    await tick();
    const row = document.getElementById(tool)?.closest("summary");
    row?.focus({ preventScroll: true });
    row?.scrollIntoView();
  }
  /** Where the guide's one button leads. */
  async function follow(go: Go) {
    if (go === "run") {
      meter?.scrollIntoView();
      if (!abort) toggle();
    } else if (go === "plan") {
      if (opened && !mine) clearLink(); // someone else's result has no plan
      await tick();
      const form = document.querySelector<HTMLDetailsElement>(".results details");
      if (!form) return;
      form.open = true;
      form.querySelector("summary")?.focus({ preventScroll: true });
      form.scrollIntoView({ block: "center" });
    } else void openTool(go);
  }
  function keepCheck(k: KeptCheck) {
    kept = k;
    stored(() => saveKept(localStorage, k), undefined);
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
    walk: (s: State) => hear("walk", s),
    device: (s: State) => hear("device", s),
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

  // Another tab may have saved something since, so these four read again first,
  // and only bring in what changed here. Without `write` they just catch up.
  // What can't be saved stays until the page is closed.
  function setHistory(entries: Entry[], write = true) {
    const mineOpen = linked && saved;
    const now = readHistory();
    const next = rebase(now, disk.history, entries, (e) => e.at).sort((a, b) => b.at - a.at);
    history = next;
    disk.history = now;
    const marks = [...readCrowded(next)];
    const here = new Set(next.map((e) => e.at));
    if (mineOpen && !here.has(linked!.at)) clearLink(); // it was deleted
    const gone = [...crowded].filter((t) => !here.has(t)); // these stay, for Undo
    crowded = new Set([...rebase(marks, disk.crowded, [...crowded], (t) => t), ...gone]);
    disk.crowded = marks;
    if (!write) return;
    saveFailed = !stored(() => save(localStorage, next), false);
    if (!saveFailed) disk.history = next;
    if (stored(() => (saveCrowded(localStorage, crowded), true), false)) disk.crowded = [...crowded];
  }
  function setPlan(p: Plan, write = true) {
    const [now, want] = [readPlan(), cleanPlan(p)];
    const pick = (key: keyof Plan) => (want[key] === disk.plan[key] ? now : want)[key];
    plan = { download: pick("download"), upload: pick("upload") };
    disk.plan = now;
    if (write && stored(() => (savePlan(localStorage, plan), true), false)) disk.plan = plan;
  }
  function setWatches(w: Watch[], write = true) {
    const now = readWatches();
    watches = rebase(now, disk.watches, w, (x) => x.start);
    disk.watches = now;
    if (!write) return;
    // The one being watched is on show, even if the clock was set back since the others.
    watches.sort((a, b) => +(b === w[0]) - +(a === w[0]) || b.start - a.start);
    if (stored(() => (saveWatches(localStorage, watches), true), false)) disk.watches = watches;
  }
  /** False if it couldn't be saved. */
  function setFound(f: Found | null, write = true): boolean {
    const text = (x: Found | null) => JSON.stringify(x && packFound(x));
    let now = readFound();
    if (text(now) === text(disk.found)) now = disk.found;
    found = f === disk.found ? now : f && now !== disk.found ? merge(now, f) : f;
    disk.found = now;
    if (!write) return true;
    const kept = stored(() => (saveFound(localStorage, found), true), false);
    if (kept) disk.found = found;
    return kept;
  }
  function catchUp() {
    setHistory(history, false);
    setPlan(plan, false);
    // While watching here, this happens at each ping, and the session on show stays.
    if (!states.monitor?.on) setWatches(watches, false);
    setFound(found, false);
    data = readData(data);
    kept = stored(() => loadKept(localStorage), kept);
  }
  function setData(d: DataUse) {
    data = d;
    stored(() => saveData(localStorage, d), undefined);
  }
  /** What the next test will use, in GB, if it goes like the last one. */
  const each = $derived(history[0] ? testGB(history[0].result) : null);
  /** Asks first if this many tests would pass the limit. */
  async function allowed(tests: number): Promise<boolean> {
    data = readData(data);
    const need = (each ?? 0) * tests;
    if (!tooMuch(data, need)) return true;
    asking?.answer(false);
    let mine: typeof asking = null;
    const yes = await new Promise<boolean>((answer) => {
      asking = mine = { text: askText(data, need, tests), answer };
      void tick().then(() => dialog?.showModal());
    });
    if (asking === mine) asking = null;
    return yes;
  }

  function rename(at: number, text: string) {
    const name = tidyName(text);
    setHistory(history.map((e) => (e.at === at ? { at, result: e.result, ...(name && { name }) } : e)));
  }
  /** Everything saved here, as another tab may have changed it. */
  function everything(): Saved {
    catchUp();
    return { entries: history, plan, crowded, watches, found };
  }
  /** Says so if the problem finder's results couldn't be saved; the list of tests does so itself. */
  function keep(s: Saved): string {
    crowded = s.crowded;
    setHistory(s.entries);
    setPlan(s.plan);
    if (s.watches !== watches) setWatches(s.watches);
    return s.found === found || setFound(s.found) ? "" : " This browser couldn't save the problem finder results, so they'll be gone when you close the page.";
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
    const warning = keep(next);
    return { text: restoredText(r, news) + warning, undo: () => void keep(takeBack(everything(), before, next)) };
  }
  function clearLink() {
    if (linked === undefined) return;
    window.history.replaceState(null, "", location.pathname + location.search);
    linked = undefined;
  }

  function toggle() {
    if (!abort) return void allowed(1).then((yes) => yes && !abort && run());
    repeating = false;
    abort.abort();
  }
  const runCheck = async (name: string) => ((await run(name)) ? latest : null);
  /** Repeated tests carry on the name given to the one before. */
  async function repeat(): Promise<Entry | null> {
    data = readData(data);
    if (tooMuch(data, each ?? 0)) { // nobody may be there to ask
      repeating = false;
      heldBack = `Stopped. ${askText(data, each ?? 0, 1)}`;
      return null;
    }
    const mine = round; // it may be stopped, and another begun, before this test ends
    if (!(await run(history.find((e) => e.at === mine.last)?.name))) return null;
    mine.last = latest?.at;
    return latest;
  }
  let round: { last?: number } = {};
  $effect(() => { if (!repeating) round = {}; });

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
        log: site.log !== "",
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
      if (r.crowded) crowded = new Set([...crowded, latest.at]);
      setHistory([latest, ...history]);
      return true;
    } catch (e) {
      live = { ping: 0, download: 0, upload: 0 };
      message = controller.signal.aborted
        ? "Test stopped."
        : e instanceof RefusedError ? refusalText(e.refusal)
        : e instanceof LoadError ? "The test couldn't start. The site may have been updated since you opened it, so reload the page and try again."
        : `The test couldn't finish (${(e as Error).message}). Check your connection and try again.`;
      return false;
    } finally {
      // One that was stopped moved data too.
      const used = latest ? testGB((latest as Entry).result) : movedGB(download) + movedGB(upload);
      data = readData(data);
      if (used > 0) setData({ ...data, used: data.used + used });
      phase = null;
      abort = null;
    }
  }

  const pingText = (p: Latency | null | undefined) => (p ? `${ms(p.median)} ms` : "–");
  const speedRow = (name: string, key: "download" | "upload", note: string) => {
    const held = result !== null && atLimit(result[key], key);
    return { name, key, value: result ? `${held ? "At least " : ""}${speed(result[key])} Mbps` : "–", note: held ? LIMITED : note };
  };
  const rows = $derived([
    speedRow("Download", "download", "Loading pages, streaming, getting files"),
    speedRow("Upload", "upload", "Sending files, backups, your side of video calls"),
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
  onstorage={catchUp}
/>
<svelte:document onvisibilitychange={() => { if (running && document.hidden) wasHidden = true; }} />

<main>
  <h1>{site.name}</h1>
  <section bind:this={meter} class="meter" aria-label="Test">
    <Gauge download={speeds.download} upload={speeds.upload} {...gauge} />
    <button bind:this={main} class={{ running }} onclick={toggle}>{running ? "Stop" : opened ? "Test my connection" : result || message ? "Run again" : "Start test"}</button>
    <p class="status" role="status">{status}</p>
    <p class="fine">
      {#if result && !opened}
        {#if shown && crowded.has(shown.at)}{CROWDED}{/if}
        {#if shared}This site's setup put the whole test on one connection, so fast speeds may read low{site.busyPing ? " and busy ping high" : ""}.{/if}
        {#if wasHidden}This page was in the background for part of the test, so the result may be low.{/if}
      {:else if !running && !result && each === null}
        Fast connections can use several GB of data per test.
      {/if}
    </p>
    {#if site.log}<p class="fine">{logNotice(site.log)} <a href="/privacy">Privacy policy</a></p>{/if}
    {#if !running && (each !== null || data.used || data.limit)}<DataForm {data} {each} onchange={setData} />{/if}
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
      <h2 id="opened" tabindex="-1" bind:this={heading}>{mine ? "Saved result" : "Shared result"}</h2>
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
    {#snippet guided()}<Guide known={{ entries: history, crowded, plan, watches, found, wifi: kept }} busy={running || repeating} ongo={follow} />{/snippet}
    {#snippet tests()}
      {#if saveFailed}<p class="fine">This browser won't let the page save anything, so these will be gone when you close it.</p>{/if}
      <History entries={history} {crowded} current={saved?.at ?? null} onchange={setHistory} backup={() => toBackup(everything())} onrestore={(text) => addBackup(text)?.text ?? restoredText(null, [])} onpick={showPicked} />
    {/snippet}
    {#snippet times()}<Insights entries={history} {crowded} {plan} {watches} {found} />{/snippet}
    {#snippet wifi()}<WifiCheck entries={history} {crowded} {plan} busy={running || repeating} {message} run={runCheck} {allowed} stop={() => abort?.abort()} keep={keepCheck} report={reports.wifi} />{/snippet}
    {#snippet walk()}<WifiWalk {names} testing={running} oncheck={() => openTool("wifi")} report={reports.walk} />{/snippet}
    {#snippet device()}<DeviceCheck bind:incoming={other} entries={history} {crowded} busy={running || repeating} {message} run={runCheck} {allowed} stop={() => abort?.abort()} report={reports.device} show={() => (open.device = true)} />{/snippet}
    {#snippet monitor()}<Monitor {watches} {found} onchange={setWatches} testing={running} report={reports.monitor} />{/snippet}
    {#snippet finder()}<Finder {found} onchange={setFound} />{/snippet}
    {#snippet repeated()}<Repeat recent={history} {crowded} {plan} {running} blocked={running} run={repeat} bind:stopped={heldBack} bind:active={repeating} report={reports.repeat} />{/snippet}
    {#snippet move()}<Move bind:incoming any={history.length > 0 || watches.length > 0 || found !== null} testing={running} backup={() => toBackup(everything())} look={lookAt} add={addBackup} report={reports.move} show={() => (open.move = true)} />{/snippet}
    {@render tool("guide", { news: "Not sure where to start? Pick what bothers you" }, guided)}
    {@render tool("history", { news: historyNews(history) }, tests)}
    {#if history.length > 0 || found}{@render tool("times", { news: timesNews(history, crowded) }, times)}{/if}
    {@render tool("wifi", states.wifi, wifi)}
    {@render tool("walk", states.walk, walk)}
    {@render tool("device", states.device, device)}
    {@render tool("monitor", states.monitor, monitor)}
    {@render tool("finder", { news: finderNews(found) }, finder)}
    {@render tool("repeat", states.repeat, repeated)}
    {@render tool("move", states.move, move)}
    <p class="sr" role="status">{said}</p>
  </div>
  {#if asking}
    <dialog bind:this={dialog} aria-labelledby="ask" onclose={() => asking?.answer(dialog?.returnValue === "yes")}>
      <p id="ask">{asking.text}</p>
      <div>
        <button class="quiet" onclick={() => dialog?.close("yes")}>Test anyway</button>
        <button class="quiet" onclick={() => dialog?.close("no")}>Don't test</button>
      </div>
    </dialog>
  {/if}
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
  h2:focus { outline: none; }
  .tools { border-bottom: 1px solid var(--grid); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  dialog { max-width: 26rem; padding: 1.25rem; border: 1px solid var(--axis); border-radius: 0.75rem; color: var(--ink); background: var(--surface); }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  dialog div { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1rem; }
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
  dl > div { display: grid; align-content: start; grid-template-columns: 1fr auto; column-gap: 1rem; padding-block: 0.7rem; border-top: 1px solid var(--grid); }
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
