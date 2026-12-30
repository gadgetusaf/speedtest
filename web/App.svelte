<script lang="ts">
  import { type Snippet, tick, untrack } from "svelte";
  import { answer, loadHome, saveHome } from "./answer.ts";
  import Answer from "./Answer.svelte";
  import { fromHash as fromHomeTest, type FromHome, toHash as homeTestHash } from "./home/back.ts";
  import { numbers as homeNumbers, verdict as homeVerdict } from "./home/verdict.ts";
  import Layer from "./Layer.svelte";
  import Mark from "./Mark.svelte";
  import { type Latency, LoadError, type Phase, RefusedError, runSingle, runSpeedTest, type Single, type SingleStep } from "../engine/index.ts";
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
  import Help from "./Help.svelte";
  import { fromLink as helpFrom } from "./help.ts";
  import { fromLink as homeFrom, HOMES_KEY } from "./homes.ts";
  import Homes from "./Homes.svelte";
  import Helped from "./Helped.svelte";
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
  import { fromHash as signalFrom, type Signal } from "./signal.ts";
  import SingleCheck from "./Single.svelte";
  import { singleGB } from "./single.ts";
  import ToolRow from "./Tool.svelte";
  import { finderNews, historyNews, type Layer as LayerId, loadLayers, loadOpen, saveLayer, saveOpen, type State, timesNews, type Tool, TOOLS } from "./tools.ts";
  import { WALK_KEY } from "./walk.ts";
  import { type KeptCheck, loadKept, saveKept } from "./wifi.ts";
  import WifiCheck from "./WifiCheck.svelte";
  import WifiWalk from "./WifiWalk.svelte";

  const WARMUP = 2;
  const DURATION = 8;
  const UNSAVED = "This browser won't let the page save anything, so these will be gone when you close it.";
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
  /** A code to let someone else see the tests here, likewise. */
  let watcher = $state(takeWatcher());
  /** The key of a home to look after, likewise. */
  let home = $state(takeHome());
  /** Another device's speeds in the address, likewise. */
  let other = $state.raw<Device | null | undefined>(takeDevice());
  /** The Wi-Fi signal that an iPhone shortcut put in the address, likewise. */
  let signal = $state.raw<Signal | null | undefined>(takeSignal());
  /** A test inside the home, whose link the finder's page made, likewise. */
  let inside = $state.raw<FromHome | null | undefined>(takeInside());
  /** The last one of those, as evidence. */
  let homeTest = $state.raw<FromHome | null>(stored(() => loadHome(localStorage), null));
  let history = $state.raw(disk.history);
  let crowded = $state.raw<Crowded>(new Set(disk.crowded));
  let saveFailed = $state(false);
  let message = $state("");
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let download = $state.raw<Point[]>([]);
  let upload = $state.raw<Point[]>([]);
  let wasHidden = $state(false);
  let shared = $state(false);
  /** One download against several, after the last test here. It isn't kept. */
  let single = $state.raw<Single | null | undefined>(undefined);
  let singleStep = $state<SingleStep["step"] | 0 | null>(null);
  let singleNow = $state(0);
  let singleProblem = $state("");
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
  let layers = $state(stored(() => loadLayers(localStorage), loadLayers(null)));
  /** Set while the page itself opened the tools, so that a phone that drops the page finds them again. */
  const LED = "speedtest.led";
  if (stored(() => sessionStorage.getItem(LED), null)) layers.tools = true;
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
  /** Something fills the connection. */
  const filling = $derived(running || singleStep !== null);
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
  /** Only for one's own new result: others say nothing about this connection now. */
  const verdict = $derived(shown && !opened ? answer(shown, { entries: history, crowded, plan, watches, found, wifi: kept, home: inside ?? homeTest }, Date.now()) : null);
  const insideSays = $derived(inside ? homeVerdict(inside) : null);
  const active = $derived((Object.keys(TOOLS) as Tool[]).filter((t) => states[t]?.on));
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
  function takeWatcher() {
    const code = helpFrom(location.hash);
    if (code !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return code;
  }
  /** Whoever has it can see the home, so it leaves the address at once, even if this site has no homes. */
  function takeHome() {
    const key = homeFrom(location.hash);
    if (key !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return site.homes ? key : undefined;
  }
  function takeDevice() {
    const d = deviceFrom(location.hash);
    if (d !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return d;
  }
  function takeInside() {
    const h = fromHomeTest(location.hash);
    if (h !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    if (h) stored(() => saveHome(localStorage, homeTestHash(h)), undefined);
    return h;
  }
  function takeSignal() {
    const s = signalFrom(location.hash);
    if (s !== undefined) window.history.replaceState(null, "", location.pathname + location.search);
    return s;
  }
  function onhashchange() {
    const help = takeWatcher();
    if (help !== undefined) return void (watcher = help);
    if (homeFrom(location.hash) !== undefined) {
      home = takeHome();
      return;
    }
    const test = takeInside();
    if (test !== undefined) return void (inside = test);
    const wifi = takeSignal();
    if (wifi !== undefined) return void (signal = wifi);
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

  /** Opens a row, and what it is in. */
  function show(tool: Tool) {
    layers.tools = open[tool] = true;
    stored(() => sessionStorage.setItem(LED, "1"), undefined);
  }
  async function openTool(tool: Tool) {
    show(tool);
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
      layers.numbers = true;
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
      if (!(open[tool] && layers.tools) && s.say && s.say !== states[tool]?.say) said = `${TOOLS[tool]}: ${s.say}`;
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
    help: (s: State) => hear("help", s),
    homes: (s: State) => hear("homes", s),
  };
  function choose(tool: Tool, now: boolean) {
    said = "";
    try {
      saveOpen(localStorage, tool, now);
    } catch {
      // It still opens.
    }
  }

  function chooseLayer(layer: LayerId, now: boolean) {
    said = "";
    if (layer === "tools") stored(() => sessionStorage.removeItem(LED), undefined);
    stored(() => saveLayer(localStorage, layer, now), undefined);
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
  async function allowed(tests: number, need = (each ?? 0) * tests): Promise<boolean> {
    data = readData(data);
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
  /** A test that someone who helps asked for. It starts only with a tap here. */
  const runAsked = async (name?: string) => ((await allowed(1)) && !abort && !repeating && (await run(name)) ? latest : null);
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
    single = undefined;
    singleProblem = "";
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
      message = controller.signal.aborted ? "Test stopped." : failText(e);
      return false;
    } finally {
      // One that was stopped moved data too.
      count(latest ? testGB((latest as Entry).result) : movedGB(download) + movedGB(upload));
      phase = null;
      abort = null;
    }
  }

  function count(used: number) {
    data = readData(data);
    if (used > 0) setData({ ...data, used: data.used + used });
  }
  const failText = (e: unknown) =>
    e instanceof RefusedError ? refusalText(e.refusal)
    : e instanceof LoadError ? "The test couldn't start. The site may have been updated since you opened it, so reload the page and try again."
    : `The test couldn't finish (${(e as Error).message}). Check your connection and try again.`;

  /** Compares one download with several, and shows it below the results. */
  async function runCompare() {
    const mine = latest;
    if (!mine || !(await allowed(1, singleGB(mine.result.download))) || abort || latest !== mine) return;
    const controller = (abort = new AbortController());
    const moved: Point[][] = [[], [], []];
    single = undefined;
    singleProblem = "";
    singleStep = 0;
    singleNow = 0;
    try {
      single = await runSingle({
        signal: controller.signal,
        onStep: ({ step, value, t }) => {
          singleStep = step;
          singleNow = value;
          if (t > 0) moved[step - 1]!.push({ s: t / 1000, mbps: value });
        },
      });
    } catch (e) {
      singleProblem = controller.signal.aborted ? "Comparison stopped." : failText(e);
    } finally {
      count(moved.reduce((sum, points) => sum + movedGB(points), 0)); // also if it was stopped
      singleStep = null;
      abort = null;
    }
  }
  // Another result on screen would hide it while it uses data.
  $effect(() => { if (opened && untrack(() => singleStep) !== null) abort?.abort(); });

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
  onstorage={(e) => { if (e.key !== WALK_KEY && e.key !== HOMES_KEY) catchUp(); }}
/>
<svelte:document onvisibilitychange={() => { if (running && document.hidden) wasHidden = true; }} />

<Helped bind:incoming={watcher} {phase} {live} {latest} {message} entries={history} {crowded} busy={filling || repeating} test={runAsked} stop={() => abort?.abort()} />
<main>
  <h1>{site.name}</h1>
  <section bind:this={meter} class="meter" aria-label="Test">
    <Gauge download={speeds.download} upload={speeds.upload} {...gauge} />
    <button bind:this={main} class={{ running: filling }} onclick={toggle}>{filling ? "Stop" : opened ? "Test my connection" : result || message ? "Run again" : "Start test"}</button>
    <!-- The answer below says it in fewer words. Screen readers get both. -->
    <p class={{ status: true, sr: verdict !== null }} role="status">{status}</p>
    {#if result && diagnosis}
      <ul class="uses" aria-label="Speeds">
        <li><i class="download"></i><b>{speed(result.download)}</b> Mbps down</li>
        <li><i class="upload"></i><b>{speed(result.upload)}</b> Mbps up</li>
        <li><b>{ms(result.ping.median)}</b> ms ping</li>
      </ul>
      <ul class="uses" aria-label="Good enough for">
        {#each diagnosis.ratings as r (r.name)}<li><Mark level={r.level} />{r.name}: {r.level.toLowerCase()}</li>{/each}
      </ul>
    {/if}
    {#if verdict}<Answer {...verdict} busy={filling || repeating} ongo={follow} />{/if}
    <p class="fine">
      {#if result && !opened}
        {#if shown && crowded.has(shown.at)}{CROWDED}{/if}
        {#if shared}This site's setup put the whole test on one connection, so fast speeds may read low{site.busyPing ? " and busy ping high" : ""}.{/if}
        {#if wasHidden}This page was in the background for part of the test, so the result may be low.{/if}
      {:else if !running && !result && each === null}
        Fast connections can use several GB of data per test.
      {/if}
    </p>
    {#if saveFailed && !layers.tools}<p class="fine">{UNSAVED.replace("these", "your tests")}</p>{/if}
    {#if site.log}<p class="fine">{logNotice(site.log)} <a href="/privacy">Privacy policy</a></p>{/if}
    {#if !running && (each !== null || data.used || data.limit)}<DataForm {data} {each} onchange={setData} />{/if}
    {#if shown}{#key shown}<Share entry={shown} />{#if saved}<NameTest name={saved.name ?? ""} known={names} onchange={(name) => rename(saved.at, name)} />{/if}{/key}{/if}
  </section>
  <div class="first">
    {#if opened && shown}
      <section class="card" aria-labelledby="opened">
        <h2 id="opened" tabindex="-1" bind:this={heading}>{mine ? "Saved result" : "Shared result"}</h2>
        <p>{dateTime(shown.at)}</p>
        <p class="fine">
          {mine
            ? [comparison ?? "This is one of your earlier tests.", crowded.has(shown.at) && CROWDED].filter(Boolean).join(" ")
            : "Someone sent you this result. It describes their connection, not yours, and links can be edited, so it isn't proof."}
        </p>
        <button class="quiet" onclick={() => { clearLink(); main?.focus(); }}>Close this result</button>
      </section>
    {/if}
    {#if inside !== undefined}
      <section class="card" aria-labelledby="inside">
        <h2 id="inside">Test inside your home</h2>
        <div role="status">
          <p>{insideSays ? insideSays.headline : "That link from the problem finder can't be read. It may have been cut off."}</p>
          {#if inside && insideSays}{#each [...homeNumbers(inside), ...insideSays.notes] as n (n)}<p class="fine">{n}</p>{/each}{/if}
        </div>
        <button class="quiet" onclick={() => { homeTest = inside ?? homeTest; inside = undefined; main?.focus(); }}>Close</button>
      </section>
    {/if}
    {#if active.length && !layers.tools}
      <ul class="active" aria-label="Running">
        {#each active as t (t)}<li><button class="quiet" onclick={() => openTool(t)}><i></i>{TOOLS[t]}: {states[t]!.on}</button></li>{/each}
      </ul>
    {/if}
  </div>
  <Layer title="All the numbers" news={result ? "Every speed and delay, the grade, the chart and your plan" : "Speeds and delays in detail, and the plan you pay for"} bind:open={layers.numbers} onchoose={(now) => chooseLayer("numbers", now)}>
  {#if diagnosis}
    <section class="diagnosis" aria-labelledby="diagnosis">
      <h2 id="diagnosis">What this means</h2>
      <Diagnosis {...diagnosis} />
    </section>
  {/if}
    {#if !opened}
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
    {#if latest && !running && !opened && !shared}<SingleCheck download={latest.result.download} found={single} step={singleStep} value={singleNow} problem={singleProblem} busy={repeating} run={runCompare} stop={() => abort?.abort()} />{/if}
  </section>
  </Layer>
  <Layer title="Tools" news={`${historyNews(history)}. Find what is wrong, watch for dropouts, or help someone`} bind:open={layers.tools} onchoose={(now) => chooseLayer("tools", now)}>
  <div class="tools">
    {#snippet tool(id: Tool, state: Partial<State> | undefined, children: Snippet)}
      <ToolRow {id} {state} bind:open={open[id]} onchoose={(now) => choose(id, now)} {children} />
    {/snippet}
    {#snippet guided()}<Guide known={{ entries: history, crowded, plan, watches, found, wifi: kept }} busy={filling || repeating} ongo={follow} />{/snippet}
    {#snippet tests()}
      {#if saveFailed}<p class="fine">{UNSAVED}</p>{/if}
      <History entries={history} {crowded} current={saved?.at ?? null} onchange={setHistory} backup={() => toBackup(everything())} onrestore={(text) => addBackup(text)?.text ?? restoredText(null, [])} onpick={showPicked} />
    {/snippet}
    {#snippet times()}<Insights entries={history} {crowded} {plan} {watches} {found} />{/snippet}
    {#snippet wifi()}<WifiCheck entries={history} {crowded} {plan} busy={filling || repeating} {message} run={runCheck} {allowed} stop={() => abort?.abort()} keep={keepCheck} report={reports.wifi} />{/snippet}
    {#snippet walk()}<WifiWalk bind:incoming={signal} {names} testing={filling} oncheck={() => openTool("wifi")} report={reports.walk} show={() => show("walk")} />{/snippet}
    {#snippet device()}<DeviceCheck bind:incoming={other} entries={history} {crowded} busy={filling || repeating} {message} run={runCheck} {allowed} stop={() => abort?.abort()} report={reports.device} show={() => show("device")} />{/snippet}
    {#snippet monitor()}<Monitor {watches} {found} onchange={setWatches} testing={filling} report={reports.monitor} />{/snippet}
    {#snippet finder()}<Finder {found} onchange={setFound} />{/snippet}
    {#snippet lookAfter()}<Homes bind:incoming={home} testing={filling} report={reports.homes} show={() => show("homes")} />{/snippet}
    {#snippet repeated()}<Repeat recent={history} {crowded} {plan} running={filling} blocked={filling} run={repeat} bind:stopped={heldBack} bind:active={repeating} report={reports.repeat} />{/snippet}
    {#snippet move()}<Move bind:incoming any={history.length > 0 || watches.length > 0 || found !== null} testing={filling} backup={() => toBackup(everything())} look={lookAt} add={addBackup} report={reports.move} show={() => show("move")} />{/snippet}
    {#snippet help()}<Help onwatched={(code) => (watcher = code)} report={reports.help} />{/snippet}
    {@render tool("guide", { news: "Not sure where to start? Pick what bothers you" }, guided)}
    {@render tool("history", { news: historyNews(history) }, tests)}
    {#if history.length > 0 || found}{@render tool("times", { news: timesNews(history, crowded) }, times)}{/if}
    {@render tool("wifi", states.wifi, wifi)}
    {@render tool("walk", states.walk, walk)}
    {@render tool("device", states.device, device)}
    {@render tool("monitor", states.monitor, monitor)}
    {@render tool("finder", { news: finderNews(found) }, finder)}
    {#if site.homes}{@render tool("homes", states.homes, lookAfter)}{/if}
    {@render tool("repeat", states.repeat, repeated)}
    {@render tool("move", states.move, move)}
    {@render tool("help", states.help, help)}
  </div>
  </Layer>
  <div><p class="sr" role="status">{said}</p></div>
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
    display: grid; gap: 1.25rem; max-width: 66rem; margin: 0 auto; padding: 1.25rem 1.25rem 3rem;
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
  .fine { font-size: 0.875rem; color: var(--ink-2); }
  .first { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; width: 100%; max-width: 40rem; margin: 0 auto 1rem; }
  .first:empty { display: none; }
  .meter > :global(.answer) { max-width: 40rem; margin: 1.25rem auto; text-align: left; }
  .meter .uses { margin-top: 1rem; }
  .uses i { width: 10px; height: 10px; border-radius: 50%; }
  .uses b { font-weight: 600; font-variant-numeric: tabular-nums; }
  .uses, .active { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.5rem 1.25rem; margin: 0; padding: 0; list-style: none; }
  .uses li { display: flex; align-items: center; gap: 0.4rem; }
  .active i { display: inline-block; width: 0.5rem; height: 0.5rem; margin-right: 0.5rem; border-radius: 50%; background: var(--good); }
  .card { padding: 1.25rem; background: var(--surface); border-radius: 0.75rem; }
  .card .quiet { margin-top: 1rem; }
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
    main { padding-block: 2rem 4rem; }
    dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 3rem; }
  }
</style>
