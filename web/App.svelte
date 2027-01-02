<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { answer, assumesHome, failText, halfAnswer, type Link, linkOf, loadHome, newer, saveHome } from "./answer.ts";
  import Answer from "./Answer.svelte";
  import { keepAwake } from "./awake.ts";
  import { fromHash as fromHomeTest, type FromHome, toHash as homeTestHash } from "./home/back.ts";
  import { numbers as homeNumbers, verdict as homeVerdict } from "./home/verdict.ts";
  import Layer from "./Layer.svelte";
  import Mark from "./Mark.svelte";
  import { type Half, type Latency, type Phase, runSingle, runSpeedTest, type Single, type SingleStep, UploadError } from "../engine/index.ts";
  import type { Saved } from "./backup.ts";
  import { helpFrom, homeFrom, HOMES_KEY, moveFrom, WALK_KEY } from "./codes.ts";
  import { askText, type DataUse, loadData, movedGB, saveData, tooMuch } from "./data.ts";
  import { type Device, fromHash as deviceFrom } from "./device.ts";
  import DataForm from "./DataForm.svelte";
  import { type Found, loadFound, merge, packFound, saveFound } from "./finder.ts";
  import { hearTests, tellTest, testsElsewhere } from "./tabs.ts";
  import { type Crowded, loadCrowded, type MarkName, saveCrowded, type Unsure } from "./crowded.ts";
  import type { Go } from "./guide.ts";
  import Gauge from "./Gauge.svelte";
  import Score from "./Score.svelte";
  import Everyday from "./Everyday.svelte";
  import SpeedChart, { type Point } from "./SpeedChart.svelte";
  import Diagnosis from "./Diagnosis.svelte";
  import { diagnose, fair } from "./diagnose.ts";
  import { atLimit, least, LIMITED } from "./limit.ts";
  import { dateTime, ms, speed, usualRange } from "./format.ts";
  import { loadWatches, saveWatches, type Watch } from "./drops.ts";
  import { type Later, loadTools } from "./load.ts";
  import NameTest from "./NameTest.svelte";
  import { cleanPlan, loadPlan, NO_PLAN, type Plan, planText, savePlan } from "./plan.ts";
  import { loadNumbers, type Numbers, numbersOf, saveNumbers } from "./number.ts";
  import PlanForm from "./PlanForm.svelte";
  import RecordNumber from "./RecordNumber.svelte";
  import { compare, encode, type Entry, fromHash, load, partRanges, rebase, save, settle, tidyName, toHash } from "./record.ts";
  import { type Missed, missed, testGB } from "./repeat.ts";
  import { logNotice, site } from "./site.ts";
  import Share from "./Share.svelte";
  import { fromHash as signalFrom, type Signal } from "./signal.ts";
  import SingleCheck from "./Single.svelte";
  import { singleGB } from "./single.ts";
  import { historyNews, type Layer as LayerId, loadLayers, loadOpen, saveLayer, saveOpen, type State, type Tool, TOOLS } from "./tools.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";
  import { type KeptCheck, loadKept, onCable, saveKept, stillCounts } from "./wifi.ts";

  /** `onsettled` runs once the tools are here, or couldn't be had. */
  let { onsettled }: { onsettled?: () => void } = $props();

  const WARMUP = 2;
  const DURATION = 8;
  const UNSAVED = "This browser won't let the page save anything, so these will be gone when you close it.";
  const STOPPED = "Test stopped.";
  const HIDDEN = "This page was in the background for part of the test, so the result may be low.";
  const SHARED = "This site's setup put the whole test on one connection, so fast speeds may read low";
  const CROWDED = "Other tests were running on this server, so this may read low.";
  const MOBILE = "It ran on mobile data, so it says nothing about your plan or your internet at home.";

  /** Some browsers block storage altogether, and even looking at it throws. */
  function stored<T>(use: () => T, or: T): T {
    try {
      return use();
    } catch {
      return or;
    }
  }
  const readHistory = () => stored(() => load(localStorage), []);
  const MARKS: MarkName[] = ["crowded", "hidden", "shared", "mobile"];
  const readMarks = (es: Entry[], name: MarkName): Crowded => stored(() => loadCrowded(localStorage, es, name), new Set<number>());
  const readNumbers = () => stored(() => loadNumbers(localStorage), new Map<number, string>());
  const readPlan = () => stored(() => loadPlan(localStorage), NO_PLAN);
  const readWatches = () => stored(() => loadWatches(localStorage), []);
  const readFound = () => stored(() => loadFound(localStorage), null);
  /** Set while the count and the limit couldn't be saved, as when storage is full: what is saved is then out of date. */
  let dataUnsaved = false;
  const readData = (or: DataUse) => stored(() => loadData(dataUnsaved ? { getItem: () => JSON.stringify(or) } : localStorage), or);
  stored(() => partRanges(localStorage), undefined);
  /** What was last read or saved, to tell what changed here from what another tab changed. */
  const disk = { history: readHistory(), marks: { crowded: [], hidden: [], shared: [], mobile: [] } as Record<MarkName, number[]>, plan: readPlan(), watches: readWatches(), found: readFound() };
  for (const name of MARKS) disk.marks[name] = [...readMarks(disk.history, name)];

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
  /** What may have slowed which tests, and which ran on mobile data. */
  let marks = $state.raw<Record<MarkName, Crowded>>({ crowded: new Set(disk.marks.crowded), hidden: new Set(disk.marks.hidden), shared: new Set(disk.marks.shared), mobile: new Set(disk.marks.mobile) });
  const crowded = $derived(marks.crowded);
  const unsure: Unsure = $derived({ hidden: marks.hidden, shared: marks.shared });
  /** Of the records that the site's log has of these tests. */
  let numbers = $state.raw<Numbers>(readNumbers());
  let saveFailed = $state(false);
  let message = $state("");
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let download = $state.raw<Point[]>([]);
  let upload = $state.raw<Point[]>([]);
  let pings = $state.raw<number[]>([]);
  let wasHidden = $state(false);
  let shared = $state(false);
  /** What the browser says about the connection, and what the person says. Only for this test, as phones
   * switch. Mobile data is also marked with the test, and from then on only that mark counts. */
  let seenLink = $state<Link | null>(null);
  let saidLink = $state<Link | null>(null);
  let half = $state.raw<{ got: Half; why: string; message: string; again: boolean } | null>(null);
  /** One download against several, after the last test here. It isn't kept. */
  let single = $state.raw<Single | null | undefined>(undefined);
  /** The page was in the background for a part of that. */
  let singleHidden = $state(false);
  let singleStep = $state<SingleStep["step"] | 0 | null>(null);
  let singleNow = $state(0);
  let singleProblem = $state("");
  /** A tool has the connection for a run of its own. */
  let borrowed = $state(false);
  let plan = $state.raw(disk.plan);
  let repeating = $state(false);
  let data = $state.raw(readData(loadData({ getItem: () => null })));
  /** A question about the data limit, while it is on screen. */
  let asking = $state.raw<{ text: string; answer: (yes: boolean) => void } | null>(null);
  let dialog = $state<HTMLDialogElement>();
  /** Why repeated tests stopped by themselves. */
  let heldBack = $state("");
  let kept = $state.raw(stored(() => loadKept(localStorage), null));
  /** Likewise for the Wi-Fi check's answer. */
  let keptUnsaved = false;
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
  const LINKS = [["mobile", "Mobile data"], ["cable", "Cable"]] as const;
  let abort: AbortController | null = null;
  let main = $state<HTMLButtonElement>();
  let meter = $state<HTMLElement>();
  let heading = $state<HTMLElement>();

  const running = $derived(phase !== null);
  /** Something fills the connection. */
  const filling = $derived(running || singleStep !== null || borrowed);
  /** Another tab tests. Both at once would share the line, and over plain HTTP a browser
   * has too few connections for two, so neither would finish. */
  let elsewhere = false;
  $effect(() => hearTests((on) => {
    elsewhere = on;
    if (!on && message === ELSEWHERE) message = ""; // it isn't true any more
  }));
  $effect(() => (filling ? tellTest() : undefined));

  /** The tools come after the page itself: most visitors only want the test, and a slow line would
   * keep them waiting for it. At once if they will be seen right away. */
  let later = $state.raw<Later | null>(null);
  /** What to offer, if they couldn't be loaded. */
  let lacking = $state<"again" | "reload" | null>(null);
  let painted = $state(false);
  let loading: Promise<void> | null = null;
  const coded = $derived([incoming, watcher, home, other, signal].some((c) => c !== undefined));
  onMount(() => {
    // Hidden pages aren't painted, but may be looking after something.
    const limit = setTimeout(() => (painted = true), 1000);
    const frame = requestAnimationFrame(() => setTimeout(() => (painted = true)));
    return () => { clearTimeout(limit); cancelAnimationFrame(frame); };
  });
  // Never during a test, which it would slow down.
  $effect(() => {
    if (later || lacking || filling || !(painted || layers.tools || coded)) return;
    untrack(() => { loading ??= getTools(); });
  });
  async function getTools() {
    const got = await loadTools();
    loading = null;
    if (typeof got === "object") later = got;
    else {
      lacking = got;
      if (coded) layers.tools = true; // or whoever opened that link would see nothing happen
    }
    onsettled?.();
  }
  /** How long a test waits for the tools, if it is started while they load. */
  const PATIENCE = 5000;
  let readying = $state(false);
  async function ready(signal: AbortSignal) {
    if (!loading) return;
    readying = true;
    await Promise.race([loading, new Promise<void>((done) => {
      setTimeout(done, PATIENCE);
      signal.addEventListener("abort", () => done(), { once: true });
    })]);
    readying = false;
    signal.throwIfAborted();
  }

  const ELSEWHERE = "Another tab is running a speed test. Wait until it's done, then try again.";
  const shown = $derived(running ? null : (linked ?? latest));
  const result = $derived(shown?.result ?? null);
  /** Opened from a link or the history, not just measured. */
  const opened = $derived(shown !== null && shown === linked && !same(shown, latest));
  /** The one on screen as saved, with its name; undefined if it isn't ours. */
  const saved = $derived(shown ? history.find((e) => same(e, shown)) : undefined);
  const mine = $derived(saved !== undefined);
  const comparison = $derived(saved ? compare(saved, history, crowded, unsure, marks.mobile) : null);
  // Someone else's result says nothing about this person's plan.
  const ours = $derived(shown !== null && (!opened || mine));
  const onMobile = $derived(ours && marks.mobile.has(shown!.at));
  /** The Wi-Fi check's own name for a test on a cable says how it was connected. */
  const named = $derived(ours && onCable((saved ?? shown!).name));
  const link = $derived<Link | null>(onMobile ? "mobile" : (opened || seenLink === "mobile" ? null : seenLink ?? saidLink) ?? (named ? "cable" : null));
  // Nor does one on mobile data.
  const planFor = $derived(!ours || onMobile ? NO_PLAN : plan);
  const wifiSays = $derived(stillCounts(kept, marks.mobile));
  /** With the name it has now, as that says which tests it is compared with. Only for one's own new result: others say nothing about this connection now. */
  const judged = (link: Link | null) => (shown && !opened ? answer(saved ?? shown, { entries: history, crowded, unsure, mobile: marks.mobile, plan, watches, found, wifi: wifiSays, home: newer(inside, homeTest), hidden: wasHidden, shared, link }, Date.now()) : null);
  const verdict = $derived(judged(link));
  const doubtful = $derived(ours && [marks.crowded, marks.hidden, marks.shared].some((m) => m.has(shown!.at)));
  const diagnosis = $derived(result && diagnose(result, planFor, link, { doubtful, notWifi: verdict?.notWifi }));
  /** Most browsers don't say how the device is connected, and then the answer takes Wi-Fi at home for granted. */
  const askLink = $derived.by(() => {
    if (seenLink || opened || !shown) return false;
    if (onMobile) return true; // to take it back
    const plain = named ? null : judged(null);
    return plain !== null && assumesHome(plain);
  });
  /** Only the upload failed: what was measured is shown, but not saved. */
  const halfway = $derived(half && half.message === message && !filling && !shown ? halfAnswer(half.got, half.why, half.again) : null);
  const insideSays = $derived(inside ? homeVerdict(inside) : null);
  const active = $derived((Object.keys(TOOLS) as Tool[]).filter((t) => states[t]?.on));
  const reached = $derived(result && planText(result, planFor));
  const names = $derived([...new Set(history.flatMap((e) => e.name ?? []))]);
  const speeds = $derived(result ?? live);
  /** The dial keeps its scale while a speed goes up and down. */
  const top = $derived(result ? Math.max(result.download, result.upload) : Math.max(0, ...download.map((p) => p.mbps), ...upload.map((p) => p.mbps)));
  /** The readings here are those of the result on screen. */
  const drawn = $derived(shown !== null && (shown === latest || same(shown, latest)));
  const idle = $derived(!filling && !result);
  /** For whoever comes back, or whose new test didn't finish: the dial is empty. */
  const last = $derived(!running && !shown && linked === undefined ? history[0] : undefined);
  /** The status line says why there is no result, which shouldn't look like the usual small talk. */
  const trouble = $derived(idle && !halfway && (linked === null || !online || (message !== "" && message !== STOPPED)));
  const broken = $derived(
    linked !== null ? ""
    : location.hash === "#r=gone" ? "That short link has expired or was deleted."
    : "That link doesn't contain a readable result. It may have been cut off.",
  );
  /** Why the button did nothing, as the status line speaks of the result on screen then. */
  const refused = $derived(message === ELSEWHERE && (shown || broken) ? message : "");
  const status = $derived(
    readying ? "Getting ready…"
    : phase === "ping" ? "Measuring ping…"
    : phase === "download" ? "Testing download…"
    : phase === "upload" ? "Testing upload…"
    : diagnosis ? diagnosis.headline
    : borrowed ? "A tool below is testing your connection."
    : broken || message || (online ? "Takes 15 to 30 seconds." : `You're offline, so tests can't run.${history.length ? " Your saved tests are below." : ""}`),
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
    const code = moveFrom(location.hash);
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
    // An older link, opened again, doesn't replace a newer test.
    if (h && h === newer(h, stored(() => loadHome(localStorage), null))) stored(() => saveHome(localStorage, homeTestHash(h)), undefined);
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
    (heading?.closest("section") ?? meter)?.scrollIntoView();
  }

  /** Opens a row, and what it is in. */
  function show(tool: Tool) {
    layers.tools = open[tool] = true;
    stored(() => sessionStorage.setItem(LED, "1"), undefined);
  }
  /** The tool to go to once the tools are here. */
  let wanted: Tool | null = null;
  let wait = $state<HTMLElement>();
  async function openTool(tool: Tool) {
    show(tool);
    await tick();
    if (!later) {
      wanted = tool;
      if (lacking === "again") lacking = null; // opening it is another try
      await tick();
      wait?.focus({ preventScroll: true });
      wait?.scrollIntoView({ block: "center" });
      return;
    }
    const row = document.getElementById(tool)?.closest("summary");
    row?.focus({ preventScroll: true });
    row?.scrollIntoView();
  }
  $effect.pre(() => {
    if (!later) return;
    // Not if they went on to something else meanwhile.
    const still = untrack(() => wanted !== null && wait?.contains(document.activeElement));
    if (still) void tick().then(() => { if (wanted) void openTool(wanted); wanted = null; });
    else wanted = null;
  });
  /** Where the guide's one button leads. */
  async function follow(go: Go) {
    if (go === "run") {
      meter?.scrollIntoView();
      if (abort) return;
      main?.focus({ preventScroll: true }); // the button just pressed goes away, or off
      toggle();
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
    keptUnsaved = !stored(() => (saveKept(localStorage, k), true), false);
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
    lasts: (s: State) => hear("lasts", s),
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
    if (layer === "tools") {
      stored(() => sessionStorage.removeItem(LED), undefined);
      if (now && lacking === "again") lacking = null; // opening it is another try
    }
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
    const here = new Set(next.map((e) => e.at));
    if (mineOpen && !here.has(linked!.at)) clearLink(); // it was deleted
    const joined = { ...marks };
    for (const name of MARKS) {
      const saved = [...readMarks(next, name)];
      const gone = [...marks[name]].filter((t) => !here.has(t)); // these stay, for Undo
      joined[name] = new Set([...rebase(saved, disk.marks[name], [...marks[name]], (t) => t), ...gone]);
      disk.marks[name] = saved;
    }
    marks = joined;
    numbers = new Map([...readNumbers(), ...numbers]); // those of deleted tests stay here too, for Undo
    if (!write) return;
    if (numbers.size) stored(() => saveNumbers(localStorage, numbersOf(numbers, next)), undefined);
    saveFailed = !stored(() => save(localStorage, next), false);
    if (!saveFailed) disk.history = next;
    for (const name of MARKS) if (stored(() => (saveCrowded(localStorage, joined[name], name), true), false)) disk.marks[name] = [...joined[name]];
  }
  /** It comes some time after the result, which may be deleted by then. */
  function keepNumber(at: number, number: string) {
    if (!history.some((e) => e.at === at)) return;
    const saved = readNumbers();
    numbers = new Map([...saved, ...numbers, [at, number]]);
    stored(() => saveNumbers(localStorage, new Map([...saved, [at, number]])), undefined);
  }
  function setPlan(p: Plan, write = true) {
    const [now, want] = [readPlan(), cleanPlan(p)];
    const pick = (key: keyof Plan) => (want[key] === disk.plan[key] ? now : want)[key];
    plan = { download: pick("download"), upload: pick("upload") };
    disk.plan = now;
    if (write && stored(() => (savePlan(localStorage, plan), true), false)) disk.plan = plan;
  }
  /** The session under way, which needn't be saved each time it grows. */
  function showWatches(w: Watch[], save: boolean) {
    if (save) setWatches(w);
    else watches = w;
  }
  function setWatches(w: Watch[], write = true) {
    const now = readWatches();
    watches = rebase(now, disk.watches, w, (x) => x.start);
    disk.watches = now;
    if (!write) return;
    // The one being watched is on show, even if the clock was set back since the others.
    // By its start, as saving it twice reads back a copy.
    const first = w[0]?.start;
    watches.sort((a, b) => +(b.start === first) - +(a.start === first) || b.start - a.start);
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
  /** Reads what another tab saved under this key, or everything. A tab that watches for
   * dropouts saves again and again, and thousands of tests needn't be read again for that. */
  function catchUp(key: string | null = null) {
    const has = (name: string) => key === null || key === `speedtest.${name}`;
    if (has("history") || has("ranges") || has("records") || MARKS.some(has)) setHistory(history, false);
    if (has("plan")) setPlan(plan, false);
    // While watching here, each save reads them too, and the session on show stays.
    if (has("watches") && !states.monitor?.on) setWatches(watches, false);
    if (has("finder")) setFound(found, false);
    if (has("data")) data = readData(data);
    if (has("wifi-result") && !keptUnsaved) kept = stored(() => loadKept(localStorage), kept);
    if (has("home-result")) homeTest = newer(stored(() => loadHome(localStorage), null), homeTest); // the finder's link opens in a new tab
  }
  function setData(d: DataUse) {
    data = d;
    dataUnsaved = !stored(() => (saveData(localStorage, d), true), false);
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
  /** What the person says about a test, when the browser didn't know or was wrong. */
  function setMobile(at: number, on: boolean) {
    const mobile = new Set(marks.mobile);
    if (on) mobile.add(at);
    else mobile.delete(at);
    marks = { ...marks, mobile };
    setHistory(history);
  }
  function say(id: "mobile" | "cable") {
    setMobile(shown!.at, id === "mobile" && !onMobile);
    saidLink = id === "cable" && saidLink !== id ? id : null;
  }
  /** Everything saved here, as another tab may have changed it. */
  function everything(): Saved {
    catchUp();
    return { entries: history, plan, crowded, unsure, mobile: marks.mobile, watches, found, ...(numbers.size > 0 && { numbers }) };
  }
  /** Says so if the problem finder's results couldn't be saved; the list of tests does so itself. */
  function keep(s: Saved): string {
    marks = { ...marks, crowded: s.crowded, ...s.unsure, ...(s.mobile && { mobile: s.mobile }) };
    numbers = s.numbers ?? new Map();
    setHistory(s.entries);
    setPlan(s.plan);
    if (s.watches !== watches) setWatches(s.watches);
    const foundKept = s.found === found || setFound(s.found);
    if (saveFailed) return " This browser couldn't save them, so they'll be gone when you close the page.";
    return foundKept ? "" : " This browser couldn't save the problem finder results, so they'll be gone when you close the page.";
  }
  function clearLink() {
    if (linked === undefined) return;
    window.history.replaceState(null, "", location.pathname + location.search);
    linked = undefined;
  }

  function toggle() {
    if (!abort) return void allowed(1).then((yes) => {
      if (!yes || abort) return;
      const above = opened;
      void run();
      // The card above the dial is gone, which may have pulled the dial out of view.
      if (above) void tick().then(() => meter?.scrollIntoView({ block: "nearest" }));
    });
    repeating = false;
    abort.abort();
  }
  const runCheck = async (name: string) => ((await run(name)) ? latest : null);
  /** A test that someone who helps asked for. It starts only with a tap here. */
  async function runAsked(name?: string): Promise<Entry | null> {
    if ((await allowed(1)) && !abort && !repeating) return (await run(name)) ? latest : null;
    message = ""; // why an earlier test failed isn't why this one didn't run
    return null;
  }
  /** Repeated tests carry on the name given to the one before. */
  async function repeat(): Promise<Entry | Missed | null> {
    data = readData(data);
    if (tooMuch(data, each ?? 0)) { // nobody may be there to ask
      repeating = false;
      heldBack = `Stopped. ${askText(data, each ?? 0, 1)}`;
      return null;
    }
    const mine = round; // it may be stopped, and another begun, before this test ends
    if (!(await run(history.find((e) => e.at === mine.last)?.name))) {
      return message === ELSEWHERE ? { why: "another tab was running a test" } : missed(failure, navigator.onLine);
    }
    mine.last = latest?.at;
    return latest;
  }
  /** What stopped the last test that didn't finish. */
  let failure: unknown;
  let round: { last?: number } = {};
  $effect(() => { if (!repeating) round = {}; });

  const linkNow = () => linkOf((navigator as { connection?: unknown }).connection);
  /** Runs a test and says whether it finished. */
  async function run(name?: string): Promise<boolean> {
    if (elsewhere && (await testsElsewhere())) {
      message = ELSEWHERE;
      return false;
    }
    if (abort) return false; // begun while that was asked
    // A name still being typed is saved before its field goes away.
    if (document.activeElement instanceof HTMLInputElement && meter?.contains(document.activeElement)) document.activeElement.blur();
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
    pings = [];
    wasHidden = document.hidden;
    shared = false;
    seenLink = saidLink = null;
    let done = 0;
    try {
      await ready(controller.signal);
      const before = linkNow();
      const r = await runSpeedTest({
        warmup: WARMUP,
        duration: DURATION,
        early: true,
        signal: controller.signal,
        log: site.log !== "",
        onRecord: (number) => keepNumber(done, number),
        onProgress: (p) => {
          phase = p.phase;
          live[p.phase] = p.value;
          if (p.phase === "ping") pings = [...pings, p.value];
          const point = { s: p.t / 1000, mbps: p.value };
          if (p.phase === "download" && p.t > 0) download = [...download, point];
          if (p.phase === "upload" && p.t > 0) upload = [...upload, point];
        },
      });
      clearLink(); // a history link may have been clicked meanwhile
      shared = r.shared ?? false;
      half = null;
      // A phone may join the Wi-Fi midway, and then a part was still measured on mobile data.
      seenLink = before === "mobile" ? before : linkNow();
      latest = settle({ at: Date.now(), result: fair(r), ...(name && { name }) });
      const { at } = latest;
      done = at;
      const mark = (name: MarkName, on = false) => (on ? new Set([...marks[name], at]) : marks[name]);
      marks = { crowded: mark("crowded", r.crowded), hidden: mark("hidden", wasHidden), shared: mark("shared", shared), mobile: mark("mobile", seenLink === "mobile") };
      setHistory([latest, ...history]);
      return true;
    } catch (e) {
      live = { ping: 0, download: 0, upload: 0 };
      failure = e;
      message = controller.signal.aborted ? STOPPED : failText(e, navigator.onLine);
      if (!controller.signal.aborted) {
        clearLink(); // as above, or that result would hide why this one failed
        half = e instanceof UploadError ? { got: e.half, why: e.message, message, again: half !== null } : null;
      }
      return false;
    } finally {
      // One that was stopped moved data too.
      count(movedGB(download) + movedGB(upload) || (latest ? testGB((latest as Entry).result) : 0));
      phase = null;
      abort = null;
    }
  }

  function count(used: number) {
    data = readData(data);
    if (used > 0) setData({ ...data, used: data.used + used });
  }

  /** Compares one download with several, and shows it below the results. */
  async function runCompare() {
    const mine = latest;
    if (!mine || !(await allowed(1, singleGB(mine.result.download))) || abort || latest !== mine) return;
    if (elsewhere && (await testsElsewhere())) return void (singleProblem = ELSEWHERE);
    if (abort || latest !== mine) return;
    const controller = (abort = new AbortController());
    const moved: Point[][] = [[], [], []];
    single = undefined;
    singleProblem = "";
    singleHidden = document.hidden;
    singleStep = 0;
    singleNow = 0;
    try {
      await ready(controller.signal);
      single = await runSingle({
        signal: controller.signal,
        onStep: ({ step, value, t }) => {
          singleStep = step;
          singleNow = value;
          if (t > 0) moved[step - 1]!.push({ s: t / 1000, mbps: value });
        },
      });
    } catch (e) {
      singleProblem = controller.signal.aborted ? "Comparison stopped." : failText(e, navigator.onLine);
    } finally {
      count(moved.reduce((sum, points) => sum + movedGB(points), 0)); // also if it was stopped
      singleStep = null;
      abort = null;
    }
  }
  /** Gives a tool the whole connection, and counts what it says it moved. Returns why it didn't
   * finish, or "" if it did or wasn't to start. */
  async function borrow(need: number, use: (signal: AbortSignal, moved: Point[]) => Promise<void>): Promise<string> {
    const taken = () => abort !== null || repeating;
    if (taken() || !(await allowed(1, need)) || taken()) return "";
    if (elsewhere && (await testsElsewhere())) return ELSEWHERE;
    if (taken()) return "";
    const controller = (abort = new AbortController());
    const moved: Point[] = [];
    borrowed = true;
    try {
      await use(controller.signal, moved);
      return "";
    } catch (e) {
      return controller.signal.aborted ? STOPPED : failText(e, navigator.onLine);
    } finally {
      count(movedGB(moved)); // also if it was stopped
      borrowed = false;
      abort = null;
    }
  }
  // Another result on screen would hide it while it uses data.
  $effect(() => { if (opened && untrack(() => singleStep) !== null) abort?.abort(); });

  // A phone that locks itself in the middle would spoil a test. Not from the start, so
  // that a test stopped at once asks for nothing.
  const moving = $derived(phase === "download" || phase === "upload" || singleStep !== null || borrowed);
  $effect(() => {
    if (!moving) return;
    return keepAwake(() => {});
  });

  const pingText = (p: Latency | null | undefined) => (p ? `${ms(p.median)} ms` : "–");
  const speedRow = (name: string, key: "download" | "upload", note: string) => {
    const held = result !== null && atLimit(result[key], key);
    return { name, key, value: result ? `${held ? "At least " : ""}${speed(result[key])} Mbps` : "–", note: held ? LIMITED : note };
  };
  const rows = $derived([
    speedRow("Download", "download", "Loading pages, streaming, getting files"),
    speedRow("Upload", "upload", "Sending files, backups, your side of video calls"),
    { name: "Ping", key: "", value: pingText(result?.ping), note: `Delay before anything responds, when idle${usualRange(result?.ping) && `. Usually ${usualRange(result?.ping)} ms`}` },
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
  onstorage={(e) => { if (e.key !== WALK_KEY && e.key !== HOMES_KEY) catchUp(e.key); }}
  onpagehide={() => abort?.abort() /* or the data it used would never be counted */}
  onpageshow={(e) => { if (e.persisted) catchUp(); /* a page that Back brings back heard nothing meanwhile */ }}
/>
<svelte:document onvisibilitychange={() => { if (!document.hidden) return; if (running) wasHidden = true; if (singleStep !== null) singleHidden = true; }} />

{#if later}<later.Helped bind:incoming={watcher} {phase} {live} {latest} {message} entries={history} {crowded} {unsure} mobile={marks.mobile} busy={filling || repeating} test={runAsked} stop={() => abort?.abort()} />{/if}
<main>
  <h1>{site.name}</h1>
  <!-- Before the dial, as they say whose numbers those are. -->
  {#if opened && shown}
    <section class="card" aria-labelledby="opened">
      <h2 id="opened" tabindex="-1" bind:this={heading}><Words text={mine ? "Saved result" : "Shared result"} /></h2>
      <p><Words text={dateTime(shown.at)} /></p>
      <p class="fine">
        <Words text={mine
          ? [comparison ?? "This is one of your earlier tests.", crowded.has(shown.at) && CROWDED, unsure.hidden.has(shown.at) && HIDDEN, unsure.shared.has(shown.at) && `${SHARED}.`, onMobile && MOBILE].filter(Boolean).join(" ")
          : "Someone sent you this result. It describes their connection, not yours, and links can be edited, so it isn't proof."} />
      </p>
      <div class="ways">
        {#if mine}<button class="quiet" aria-pressed={onMobile} onclick={() => setMobile(shown.at, !onMobile)}>On mobile data</button>{/if}
        <button class="quiet" onclick={() => { clearLink(); main?.focus(); }}>Close this result</button>
      </div>
    </section>
  {/if}
  {#if broken && result}
    <section class="card" aria-label="Broken link">
      <p role="status"><Words text={`${broken} Below is the last test you ran here.`} /></p>
      <button class="quiet" onclick={() => { clearLink(); main?.focus(); }}>Close</button>
    </section>
  {/if}
  {#if inside !== undefined}
    <section class="card" aria-labelledby="inside">
      <h2 id="inside">Test inside your home</h2>
      <div role="status">
        <p><Words text={insideSays ? insideSays.headline : "That link from the problem finder can't be read. It may have been cut off."} /></p>
        {#if inside && insideSays}{#each [...homeNumbers(inside), ...insideSays.notes] as n (n)}<p class="fine">{n}</p>{/each}{/if}
      </div>
      <button class="quiet" onclick={() => { homeTest = newer(inside, homeTest); inside = undefined; main?.focus(); }}>Close</button>
    </section>
  {/if}
  <section bind:this={meter} class={{ meter: true, idle }} aria-label="Test">
    <Gauge download={speeds.download} upload={speeds.upload} {top} {idle} {...gauge} />
    <button bind:this={main} class={{ running: filling }} onclick={once(toggle)} onkeydown={held}><Words text={filling ? "Stop" : opened ? "Test my connection" : result || message ? "Run again" : "Start test"} /></button>
    <!-- The answer below says it in fewer words. Screen readers get both. -->
    <p class={{ status: true, trouble, sr: verdict !== null || halfway !== null }} role="status"><Words text={status} /></p>
    {#if refused}<p class="refused" role="alert">{refused}</p>{/if}
    {#if phase}<Score {phase} values={live} {download} {upload} {pings} length={WARMUP + DURATION} />
    {:else if result && shown}
      <Score phase={null} values={{ download: result.download, upload: result.upload, ping: result.ping.median }}
        download={drawn ? download : []} upload={drawn ? upload : []} pings={drawn ? pings : []} range={usualRange(result.ping)} length={WARMUP + DURATION} />
    {/if}
    <p class="fine">
      {#if result && !opened}
        {#if shown && crowded.has(shown.at)}<span>{CROWDED}</span>{/if}
        {#if shared}<span>{SHARED}{site.busyPing ? " and busy ping high." : "."}</span>{/if}
        {#if wasHidden}<span>{HIDDEN}</span>{/if}
      {:else if !running && !result && each === null}
        <span>Fast connections can use several GB of data per test.</span>
      {/if}
    </p>
    {#if verdict}
      <Answer {...verdict} busy={filling || repeating} ongo={follow} />
      {#if askLink}
        <div class="link" role="group" aria-label="How this device is connected">
          <span>Not on Wi-Fi?</span>
          {#each LINKS as [id, name] (id)}<button class="quiet" aria-pressed={id === "mobile" ? onMobile : !onMobile && saidLink === id} onclick={() => say(id)}>{name}</button>{/each}
        </div>
      {/if}
    {:else if halfway}<Answer {...halfway} busy={repeating} ongo={follow} />{/if}
    {#if result && diagnosis}
      <ul class="uses" aria-label="Good enough for">
        {#each diagnosis.ratings as r (r.name)}<li><Mark level={r.level} /><Words text={`${r.name}: ${r.level.toLowerCase()}`} /></li>{/each}
      </ul>
    {/if}
    {#if result}<Everyday {result} mine={!opened || mine} />{/if}
    {#if last}{#key toHash(last)}<a class="last" href={toHash(last)} onclick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) void showPicked(toHash(last)); }}>
      <span>Last test</span> <span><b>{least(last.result.download, "download")}</b> Mbps down, <b>{least(last.result.upload, "upload")}</b> up</span> <span>{dateTime(last.at)}</span>
    </a>{/key}{/if}
    {#if saveFailed && !layers.tools}<p class="fine">{UNSAVED.replace("these", "your tests")}</p>{/if}
    {#if site.log}<p class="fine">{logNotice(site.log)} <a href="/privacy">Privacy policy</a></p>{/if}
    {#if !running && (each !== null || data.used || data.limit)}<DataForm {data} {each} onchange={setData} />{/if}
    {#if shown}{#key shown}<Share entry={shown} />{#if saved}<NameTest name={saved.name ?? ""} known={names} onchange={(name) => rename(saved.at, name)} />{/if}{/key}{/if}
  </section>
  <div class="first">
    {#if active.length && !layers.tools}
      <ul class="active" aria-label="Running">
        {#each active as t (t)}<li><button class="quiet" onclick={() => openTool(t)}><i></i><Words text={`${TOOLS[t]}: ${states[t]!.on}`} /></button></li>{/each}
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
      <SpeedChart {download} {upload} warmup={WARMUP} length={WARMUP + DURATION} ended={!running} />
    </section>
    {/if}
  <section class="results" aria-labelledby="results">
    <h2 id="results">Results</h2>
    {#if comparison && !opened}<p class="compare"><Words text={comparison} /></p>{/if}
    {#if reached}<p class="compare"><Words text={reached} /></p>{/if}
    <dl>
      {#each rows as r (r.name)}
        <div>
          <dt>{#if r.key}<i class={r.key}></i>{/if}{r.name}</dt>
          <dd class="value"><Words text={r.value} /></dd>
          <dd class="note"><Words text={r.note} /></dd>
        </div>
      {/each}
    </dl>
    {#if site.log && saved && numbers.has(saved.at)}{#key saved.at}<RecordNumber number={numbers.get(saved.at)!} />{/key}{/if}
    {#if !opened || mine}<PlanForm {plan} onchange={setPlan} />{/if}
    {#if latest && !running && !opened && !shared}<SingleCheck download={latest.result.download} found={single} hidden={singleHidden} step={singleStep} value={singleNow} problem={singleProblem} busy={repeating || borrowed} run={runCompare} stop={() => abort?.abort()} />{/if}
  </section>
  </Layer>
  <Layer title="Tools" news={`${historyNews(history)}. Find what is wrong, watch for dropouts, or help someone`} bind:open={layers.tools} onchoose={(now) => chooseLayer("tools", now)}>
  {#if later}
    <later.Tools entries={history} {crowded} {unsure} mobile={marks.mobile} {plan} {watches} {found} wifi={wifiSays} {names} current={saved?.at ?? null} unsaved={saveFailed ? UNSAVED : ""} testing={filling} {message} {states} {reports}
      bind:open onchoose={choose} {show} go={openTool} {follow} bind:signal bind:device={other} bind:home bind:code={incoming} onwatched={(code) => (watcher = code)}
      check={runCheck} {allowed} stop={() => abort?.abort()} {borrow} {repeat} bind:repeating bind:heldBack {setHistory} setWatches={showWatches} {setFound} {keepCheck} onpick={showPicked} {everything} {keep} />
  {:else}
    <div class="coming" tabindex="-1" bind:this={wait}>
      <p role="status"><Words text={lacking === "reload" ? "The tools couldn't be loaded. The site may have been updated since you opened this page, and opening it again should help."
        : lacking ? "The tools couldn't be loaded. Check your connection, then try again."
        : filling ? "The tools load when the test is done." : "Loading the tools…"} /></p>
      {#if lacking === "reload"}<button class="quiet" disabled={filling} onclick={() => location.reload()}>Reload the page</button>
      {:else if lacking}<button class="quiet" onclick={() => { wait?.focus(); lacking = null; }}>Try again</button>{/if}
    </div>
  {/if}
  </Layer>
  <div><p class="sr" role="status"><Words text={said} /></p></div>
  {#if asking}
    <dialog bind:this={dialog} aria-labelledby="ask" onclose={() => asking?.answer(dialog?.returnValue === "yes")}>
      <p id="ask"><Words text={asking.text} /></p>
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
    display: grid; --side: 1.25rem; gap: 1.25rem; max-width: 66rem; margin: 0 auto; padding: 1.25rem var(--side) 3rem;
    grid-template-columns: minmax(0, 1fr);
  }
  @media (max-width: 30rem) { main { --side: 1rem; } }
  h1 { display: flex; align-items: center; gap: 0.6rem; font-size: 1.125rem; font-weight: 600; overflow-wrap: anywhere; }
  h1::before { content: ""; flex: none; width: 1.75rem; height: 1.75rem; border-radius: 0.4rem; background: url("/icon.svg") center / cover; }
  h2 { font-size: 0.9375rem; font-weight: 600; margin-bottom: 0.5rem; }
  h2:focus { outline: none; }
  .coming { padding: 0.5rem 0.25rem; }
  .coming:focus { outline: none; }
  .coming button { margin-top: 0.75rem; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  dialog { max-width: min(26rem, 100% - 2rem); padding: 1.25rem; border: 1px solid var(--axis); border-radius: 0.875rem; color: var(--ink); background: var(--surface); }
  dialog::backdrop { background: rgb(0 0 0 / 0.5); }
  dialog div { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1rem; }
  footer { font-size: 0.875rem; color: var(--ink-2); }
  /* On a phone held sideways the dial leaves room for the button and the speeds. */
  .meter { --dial: min(26rem, 100vw - 2 * var(--side), max(16rem, 100svh - 6rem)); width: 100%; max-width: 46rem; margin: 0 auto; text-align: center; }
  .meter > :global(svg) { max-width: var(--dial); }
  /* Before a test, the button sits in the middle of the dial. */
  .meter.idle { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: center; }
  .meter.idle > :global(svg), .idle > button:not(.quiet) { grid-area: 1 / 1; }
  .idle > button:not(.quiet) {
    width: calc(var(--dial) * 0.45); height: calc(var(--dial) * 0.45); min-width: 0; margin-top: calc(var(--dial) * 0.25); padding: 0.75rem;
    align-self: start; border-radius: 50%; font-size: 1.375rem; line-height: 1.25; animation: ripple 2.4s ease-out 2; /* it invites, and then lets the page and the battery rest */
  }
  @keyframes ripple {
    from { box-shadow: inset 0 0 0 1px var(--accent-edge), 0 0 0 0 color-mix(in srgb, var(--accent) 45%, transparent); }
    70%, to { box-shadow: inset 0 0 0 1px var(--accent-edge), 0 0 0 1.1rem transparent; }
  }
  @media (prefers-reduced-motion: reduce) { .idle > button:not(.quiet) { animation: none; } }
  button:not(.quiet) {
    min-width: 11rem; min-height: 3rem; padding: 0.6rem 1.5rem; border: 0; border-radius: 0.5rem;
    font: inherit; font-weight: 600; cursor: pointer; color: var(--accent-ink); background: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-edge);
  }
  @media (hover: hover) { button:not(.quiet):hover { opacity: 0.88; } }
  button:not(.quiet):active { opacity: 0.75; }
  /* Contrast themes drop shadows and backgrounds, and with them the button's edge. */
  @media (forced-colors: active) { button:not(.quiet), button.running:not(.quiet) { border: 2px solid ButtonText; } }
  button.running:not(.quiet) { color: var(--ink); background: transparent; box-shadow: inset 0 0 0 2px var(--axis); }
  .status { margin: 0.75rem auto; max-width: 30rem; min-height: 2.25em; text-wrap: balance; }
  .idle .status { margin-top: 0.25rem; min-height: 0; font-size: 1.0625rem; }
  .idle .trouble { margin: 0.5rem 0; padding: 0.75rem 1rem; font-size: 1rem; background: color-mix(in srgb, var(--fair) 12%, var(--surface)); border: 1px solid color-mix(in srgb, var(--fair) 55%, var(--grid)); border-radius: 0.875rem; overflow-wrap: anywhere; }
  .status.sr { margin: 0; min-height: 0; }
  .refused { max-width: 30rem; margin: 0.5rem auto 1rem; text-wrap: balance; }
  .meter > .fine { margin-top: 0.5rem; }
  .meter > .fine:empty { display: none; }
  .meter:not(.idle) > button { margin-bottom: 1rem; }
  .fine { font-size: 0.875rem; color: var(--ink-2); }
  .last {
    display: flex; flex-wrap: wrap; justify-content: center; align-items: baseline; gap: 0 0.75rem; min-height: 2.5rem; margin-top: 1rem; padding: 0.5rem 1rem;
    font-size: 0.875rem; text-decoration: none; color: var(--ink-2); background: var(--surface); border: 1px solid var(--grid); border-radius: 0.875rem; font-variant-numeric: tabular-nums;
  }
  .last:hover { border-color: var(--axis); }
  .last span:first-child { text-decoration: underline; }
  .last b { font-weight: 600; color: var(--ink); }
  .first { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; width: 100%; max-width: 40rem; margin: 0 auto 1rem; }
  .first:empty { display: none; }
  .meter > :global(.answer) { margin: 1.25rem 0 0; text-align: left; }
  .ways { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .link { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0.5rem; margin-top: 0.75rem; font-size: 0.875rem; color: var(--ink-2); }
  .link [aria-pressed="true"], .ways [aria-pressed="true"] { border-color: var(--ink); font-weight: 600; }
  .meter .uses { margin-top: 1rem; }
  .uses, .active { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.5rem 1.25rem; margin: 0; padding: 0; list-style: none; }
  .uses li { display: flex; align-items: center; gap: 0.4rem; }
  .active i { display: inline-block; width: 0.5rem; height: 0.5rem; margin-right: 0.5rem; border-radius: 50%; background: var(--good); }
  .card { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.25rem 0.75rem; width: 100%; max-width: 46rem; margin: 0 auto; padding: 0.875rem; background: var(--surface); border: 1px solid var(--grid); border-radius: 0.875rem; overflow-wrap: anywhere; }
  .card h2 { margin: 0; font-size: 1rem; }
  .card > p:not(.fine) { font-size: 0.875rem; }
  .card > .fine, .card > div { flex-basis: 100%; min-width: 0; }
  .card .quiet { margin-top: 0.5rem; }
  .compare { margin-bottom: 0.75rem; }
  .chart { background: var(--surface); padding: 1rem; border: 1px solid var(--grid); border-radius: 0.875rem; align-self: start; }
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
