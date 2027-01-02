<script lang="ts">
  import { hearTests } from "./tabs.ts";
  import { onDestroy, tick, untrack } from "svelte";
  import { linkOf } from "./answer.ts";
  import { ASK_AGAIN, BLOCKED, blockedText, GOING_AWAY, isBlocked } from "./blocked.ts";
  import { lasted, steady } from "./drops.ts";
  import type { Level } from "./diagnose.ts";
  import { apart, ms } from "./format.ts";
  import Mark from "./Mark.svelte";
  import { MAX_NAME, tidyName } from "./record.ts";
  import { detailText, type Signal, signalText, signalVerdict } from "./signal.ts";
  import { site } from "./site.ts";
  import type { State } from "./tools.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";
  import { answer, checked, ENOUGH, enter, EVERY, GAP, gapText, type KeptWalk, measured, NEW_WALK, packWalk, repliesText, type Room, rooms, unpackWalk, type Walk, WALK_KEY, walkVerdict } from "./walk.ts";
  import { handover } from "./wifi.ts";

  interface Props {
    /** The Wi-Fi signal from the address; null if it was damaged. */
    incoming: Signal | null | undefined;
    /** Names given to tests, for a quick start. */
    names: string[];
    /** A speed test fills the connection, which would look like trouble. */
    testing: boolean;
    /** Opens the Wi-Fi check. */
    oncheck: () => void;
    report: (s: State) => void;
    /** Opens this tool, as a signal came in. */
    show: () => void;
  }
  let { incoming = $bindable(), names, testing, oncheck, report, show }: Props = $props();

  const ROUTER = "By the router";
  const LONGEST = 3_600_000;
  const WAKING = 5000;
  /** A site that restarts gets longer, as in the drop monitor. */
  const RESTARTING = 60_000;
  /** A longer gap in our own clock means that the device slept. */
  const ASLEEP = 10_000;
  const BARS = 60;
  const SAVE = 5000;
  /** Which page this tab showed last, to go on after a reload. */
  const TAB = "speedtest.walk-tab";
  /** This page. A copy of the tab gets the same storage, but another one of these. */
  const me = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const clock = steady();
  let walk = $state.raw<Walk>(NEW_WALK);
  let on = $state(false);
  let hidden = $state(document.hidden);
  /** The walk goes on in another tab. */
  let away = $state(false);
  let kept = $state(true);
  let savedAt = 0;
  /** Finished on this page, so it is news. */
  let fresh = $state(false);
  let said = $state("");
  /** A signal without a walk to add it to. */
  let alone = $state.raw<ReturnType<typeof signalVerdict> | null>(null);
  let box = $state<HTMLDivElement>();
  let sound = $state(false);
  let problem = $state("");
  let typed = $state("");
  let now = $state(0);
  /** When the check under way was sent; 0 if none is. */
  let asked = $state(0);
  let recent = $state.raw<number[]>([]);
  /** Has this connection answered since the start or the last pause? */
  let live = $state(false);
  /** The last reply came over mobile data, so it says nothing about the Wi-Fi. */
  let mobile = $state(false);

  let ws: WebSocket | null = null;
  let opened = false;
  let tries = 0; // since the last answer
  let tried = 0;
  let askedWhy = -ASK_AGAIN;
  let trouble = false; // since the last answer, something else than a block was in the way
  let began = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let resumed = 0;
  let awake: WakeLockSentinel | null = null;
  let turn = 0; // so that a lock that comes late is let go
  let audio: AudioContext | null = null;

  /** Another tab runs a speed test. */
  let elsewhere = $state(false);
  $effect(() => (on ? hearTests((busy) => (elsewhere = busy)) : undefined));
  const paused = $derived(testing || elsewhere || hidden);
  const here = $derived(walk.visits.at(-1)?.room ?? "");
  const waited = $derived(asked ? now - asked : 0);
  /** With the wait that is still going on. */
  const sofar = $derived(waited >= GAP ? answer(walk, asked, now) : walk);
  const left = $derived(Math.max(0, Math.ceil((ENOUGH - checked(sofar, here)) / 1000)));
  const choices = $derived([...new Set([ROUTER, ...walk.visits.map((v) => v.room), ...names.filter((n) => n !== "On a cable").slice(0, 6)])]);
  const found = $derived(!on && !away && walk.visits.length ? { rooms: rooms(walk), verdict: walkVerdict(walk) } : null);

  /** Rooms with a visit that was long enough. */
  const enough = $derived(new Set(sofar.visits.filter((v) => checked({ visits: [v], ways: [] }, v.room) >= ENOUGH).map((v) => v.room)));
  /** Null if nobody stayed long enough to tell. One bad visit isn't proof. */
  const level = (r: Room): Level | null => (!r.bad.length ? null : !r.bad.includes(true) ? "Good" : r.bad.length > 1 && !r.bad.includes(false) ? "Poor" : "Fair");
  const tint = $derived.by(() => {
    if (!found) return "";
    // Without the router there is nothing to compare with.
    if (!found.rooms.find((r) => r.room === walk.visits[0]?.room)?.bad.length) return "";
    const known = found.rooms.map(level).filter((l) => l !== null);
    if (known.length < 2) return "";
    return !known.some((l) => l !== "Good") ? "fine" : found.verdict.worst && known.includes("Poor") ? "problem" : "unclear";
  });
  const signals = $derived(found?.rooms.some((r) => r.signal) ?? false);

  function read(): KeptWalk | null {
    try {
      const k = unpackWalk(localStorage.getItem(WALK_KEY), Date.now());
      if (!k) localStorage.removeItem(WALK_KEY); // too old, or damaged
      return k;
    } catch {
      return null;
    }
  }
  /** Only one page may write. If another took over, this one lets go. */
  function taken(): boolean {
    const k = read();
    if (!k || k.owner === me) return false;
    on = false;
    hangUp();
    view(k);
    return true;
  }
  /** Shows a walk that this page doesn't own. */
  function view(k: KeptWalk) {
    walk = k.walk;
    away = k.on;
    fresh = false;
  }
  function save(own = false) {
    if (!walk.visits.length || (!own && taken())) return;
    savedAt = clock();
    const text = packWalk({ owner: me, on, at: Date.now(), began, walk });
    const put = () => {
      localStorage.setItem(WALK_KEY, text);
      sessionStorage.setItem(TAB, me);
      kept = true;
    };
    try {
      put();
    } catch {
      kept = false; // it still works until the page is closed
      if (!own) return;
      // If storage is full, another page's walk would stay and seem to have taken over.
      try {
        localStorage.removeItem(WALK_KEY);
        put();
      } catch {
        // Nothing can be saved here at all.
      }
    }
  }
  function forget() {
    walk = NEW_WALK;
    try {
      localStorage.removeItem(WALK_KEY);
    } catch {
      // Nothing was saved then.
    }
  }
  /** Goes on with a walk from before a reload, or from another tab. The time in
   * between has no checks, so it counts for nothing. */
  function resume(k: KeptWalk | null) {
    away = false;
    problem = "";
    if (!k) {
      walk = NEW_WALK;
      problem = "That walk is over. Start a new one.";
      return;
    }
    walk = k.walk;
    began = k.began;
    recent = [];
    on = true;
    save(true);
  }
  /** Another tab saved something. */
  function changed() {
    if (on) return void taken();
    const k = read();
    if (k && k.owner !== me) view(k);
    else if (!k && away) {
      away = false;
      walk = NEW_WALK;
    }
  }
  /** Keeps a wait that is still going on, up to when this page last looked: the
   * time that a pause or sleep leaves out only begins now. */
  function hold() {
    const at = clock();
    const until = at - now > ASLEEP ? now : at;
    if (!asked || until - asked < GAP) return;
    walk = answer(walk, asked, until);
    asked = until;
  }
  function leave() {
    hold();
    save();
  }
  function seen() {
    if (on) {
      if (document.hidden) leave(); // it may never be shown again
      else taken(); // while it was asleep, nobody told it
    }
    hidden = document.hidden;
  }
  function take(s: Signal | null) {
    show();
    void tick().then(() => box?.scrollIntoView({ block: "center" }));
    if (on) taken();
    if (!on) {
      const k = read();
      if (k?.on) resume(k);
    }
    alone = null;
    said = "";
    if (!s) said = "That signal couldn't be read. The shortcut's text needs the strength, noise, channel and both rates in this order, with commas between them.";
    else if (on && s.rssi !== null) {
      walk = measured(walk, s);
      said = `Signal in “${apart(here)}”: ${signalText(s.rssi)}. ${detailText(s)}`;
      save();
    } else alone = signalVerdict(s);
  }
  {
    const k = read();
    let tab: string | null = null;
    try {
      tab = sessionStorage.getItem(TAB);
    } catch {
      // As if this were a new tab.
    }
    if (k?.on && k.owner === tab) resume(k);
    else if (k) view(k);
  }
  $effect(() => {
    if (incoming === undefined) return;
    const s = incoming;
    incoming = undefined;
    untrack(() => take(s));
  });

  function connect() {
    const s = new WebSocket(new URL("/api/monitor", location.origin.replace(/^http/, "ws")));
    ws?.close();
    ws = s;
    tries++;
    tried = clock();
    let up = false;
    s.onopen = () => {
      if (s !== ws) return s.close();
      up = true;
      opened = true;
      ask();
    };
    s.onmessage = () => {
      if (s === ws && asked) heard();
    };
    s.onclose = (e) => {
      if (s !== ws) return;
      ws = null;
      if (up && e.code === BLOCKED) return refused();
      if (up && e.code === GOING_AWAY) {
        // The site restarts. That silence isn't the Wi-Fi's, but a wait from before it is.
        hold();
        asked = tries = 0;
        opened = live = false;
        resumed = clock() + RESTARTING - WAKING;
        return;
      }
      if (!up && opened) void askWhy();
      // Losing the connection is a question without an answer. Before the first one it says nothing.
      if (opened) asked ||= clock();
    };
  }
  async function askWhy() {
    if (clock() - askedWhy < ASK_AGAIN) return;
    askedWhy = clock();
    const blocked = await isBlocked();
    if (!on || paused) return;
    if (!blocked) trouble = true;
    else if (ws?.readyState !== WebSocket.OPEN) refused();
  }
  /** The site ended it on purpose, which says nothing about the Wi-Fi here. */
  function refused() {
    if (!trouble) asked = 0;
    stop();
    if (away) return;
    if (!walk.visits.some((v) => v.waits.length)) forget();
    problem = blockedText;
  }
  function ask() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    clearTimeout(next); // a new connection asks at once, and one question at a time is enough
    asked ||= clock(); // after a break, the wait goes on from where it began
    ws.send(new Uint8Array(1));
  }
  /** Few browsers tell, so the page also asks people to turn it off. */
  const onMobile = () => linkOf((navigator as { connection?: unknown }).connection) === "mobile";
  function heard() {
    const at = clock();
    if (at - now > ASLEEP) return look();
    // Where the Wi-Fi ends, a phone goes on over mobile data. The Wi-Fi still hasn't answered.
    if ((mobile = onMobile())) {
      next = setTimeout(ask, EVERY);
      return;
    }
    walk = answer(walk, asked, at);
    recent = [...recent, at - asked].slice(-BARS);
    next = setTimeout(ask, Math.max(0, EVERY - (at - asked)));
    asked = tries = 0;
    trouble = false;
    live = true;
    if (sound) beep();
  }
  function look() {
    // Nothing was checked while the device slept, so that isn't bad Wi-Fi.
    if (clock() - now > ASLEEP) {
      hold();
      go();
    }
    now = clock();
    if (now - began > LONGEST) return stop();
    if (now - savedAt > SAVE) save();
    if (!on) return; // another tab has it now
    // An old connection repeats lost data ever more slowly, so a fresh one may answer first.
    // After a pause, Wi-Fi needs a moment to reconnect. From then on, silence counts.
    if (!opened && now - resumed > WAKING && walk.visits.some((v) => v.waits.length)) {
      opened = true;
      asked ||= now;
    }
    const stuck = ws ? (opened ? asked > 0 && now - asked > 2000 : true) && now - tried > 4000 : now - tried > 500;
    if (!stuck) return;
    if (!opened && !walk.visits.some((v) => v.waits.length) && tries >= 3) {
      stop();
      if (!away) forget();
      problem = !navigator.onLine ? "This device is offline. Connect it to the Wi-Fi, then start again." : "Couldn't connect. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
    } else connect();
  }
  function hangUp() {
    clearInterval(timer);
    clearTimeout(next);
    const s = ws;
    ws = null;
    s?.close();
    opened = live = mobile = false;
    asked = tries = 0;
    turn++;
    void awake?.release();
    awake = null;
  }
  function go() {
    hangUp();
    now = resumed = clock();
    const mine = turn;
    timer = setInterval(look, 250);
    connect();
    void navigator.wakeLock?.request("screen").then((lock) => {
      if (mine === turn) awake = lock;
      else void lock.release();
    }, () => null);
  }
  function start() {
    problem = said = "";
    alone = null;
    if (onMobile()) {
      problem = "This device is on mobile data. Connect it to the Wi-Fi and turn mobile data off, then start again.";
      return;
    }
    recent = [];
    began = clock();
    walk = enter(NEW_WALK, ROUTER, began);
    on = true;
    save(true);
    if (sound) speaker();
  }
  function stop() {
    hold();
    on = false;
    fresh = true;
    said = "";
    hangUp();
    save();
  }
  function move(room: string) {
    const name = tidyName(room);
    if (name) {
      if (name !== here) said = "";
      walk = enter(walk, name, clock());
      save();
    }
    typed = "";
  }
  function speaker() {
    audio ??= new AudioContext();
    void audio.resume();
  }
  function beep() {
    if (!audio) return;
    const [tone, volume] = [audio.createOscillator(), audio.createGain()];
    tone.frequency.value = 880;
    volume.gain.setValueAtTime(0.08, audio.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.05);
    tone.connect(volume).connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + 0.05);
  }
  $effect(() => {
    if (!on) return;
    if (paused) {
      untrack(hold);
      hangUp(); // that time is left out
    } else go();
  });
  const status = $derived(
    !on ? problem
    : testing ? "Paused during the speed test."
    : elsewhere ? "Paused during a speed test in another tab."
    : hidden ? "Paused while the page is out of sight."
    : waited >= GAP && mobile ? `On mobile data, so no Wi-Fi for ${lasted(waited)}`
    : waited >= GAP ? `No reply for ${lasted(waited)}`
    : live ? `Reply after ${ms(recent.at(-1)!)} ms` : "Connecting…",
  );
  $effect(() => report({
    on: on ? (paused ? "Paused" : "Walking") : "",
    news: problem ? `It ${found ? "stopped" : "didn't start"}. Open this to see why` : on ? `Now: ${here}` : away ? "Under way in another tab" : found ? found.verdict.headline : "Walk through your home and find the bad spots",
    say: problem || (fresh && found ? found.verdict.headline : ""),
  }));
  onDestroy(() => {
    on = false;
    hangUp();
    void audio?.close();
  });
</script>

<svelte:document onvisibilitychange={seen} />
<svelte:window onpagehide={() => on && leave()} onstorage={(e) => (e.key === WALK_KEY || e.key === null) && changed()} />

<div bind:this={box}>

{#if on}<p class="note">Keep this page in front. On a phone, keep mobile data off.</p>
{:else if !found}
<p class="note">
  Find the spots where your Wi-Fi is bad. Start beside the router with this device. Tap each room as you enter it, and stay {ENOUGH / 1000} seconds. The page checks for a reply twice a second, which uses very little data. On a phone, turn mobile data off first, or it takes over where the Wi-Fi ends and that room looks fine.
</p>
{/if}
<div class="row">
  <button class={["quiet", { go: on ? enough.size > 1 : !found }]} onclick={once(() => (on ? stop() : away ? resume(read()) : start()))} onkeydown={held}><Words text={on ? "Finish" : away ? "Go on here" : found ? "Walk again" : "I'm beside the router, start"} /></button>
  <label class="check"><input type="checkbox" bind:checked={sound} onchange={() => sound && speaker()} /> Tick at each reply</label>
</div>
{#if away}<p><Words text={`A walk is under way in another tab, now in “${here}”.`} /></p>{/if}
{#if site.shortcut}<p class="note">Browsers can't see the Wi-Fi signal, but a shortcut on an iPhone or iPad can. <a href={site.shortcut} target="_blank" rel="noopener">Get the shortcut</a>, then run it in each room. It opens this page and adds the signal to the room you're in.</p>{/if}
<!-- Always here, so that screen readers hear what appears in it. -->
<div role="status">
  {#if problem}<p><Words text={problem} /></p>{/if}
  {#if said}<p><Words text={said} /></p>{/if}
  {#if alone}
    <div class="verdict">
      <h3>{alone.headline}</h3>
      {#each alone.notes as n (n)}<p>{n}</p>{/each}
    </div>
  {/if}
  {#if found}
    <div class={["verdict", tint]}>
      <h3>{found.verdict.headline}</h3>
      {#each found.verdict.notes as n (n)}<p>{n}</p>{/each}
    </div>
  {/if}
</div>

<div class={{ live: on }}>
  <p class="here" role="status"><Words text={on ? `Now: ${here}. ${left ? "Stay here for now." : "That's enough here. Go on to the next room, or visit the worst one again."}` : ""} /></p>
  {#if on}
    <svg class="stay" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true"><path d="M0 0H{Math.max(0, 100 - (left * 100_000) / ENOUGH)}V1H0z" /></svg>
    {#if left}<p class="note"><Words text={`${left} more ${left === 1 ? "second" : "seconds"}.`} /></p>{/if}
    <p class={["now", { bad: waited >= GAP }]}><Words text={status} /></p>
    <svg class="replies" viewBox="0 0 {BARS * 5} 40" preserveAspectRatio="none" aria-hidden="true">
      {#each recent as v, i (i)}
        <rect class={{ bad: v >= GAP }} x={(BARS - recent.length + i) * 5} width="4" y={40 - Math.min(40, 3 + v / 25)} height={Math.min(40, 3 + v / 25)} />
      {/each}
    </svg>
  {/if}
</div>
{#if on}
  <div class="row rooms" role="group" aria-label="The room you're in">
    {#each choices as c (c)}<button class={["quiet", { done: enough.has(c) }]} aria-pressed={c === here} onclick={() => move(c)}>{c}</button>{/each}
  </div>
  <form class="row" onsubmit={(e) => { e.preventDefault(); move(typed); }}>
    <label>Another room <input bind:value={typed} maxlength={MAX_NAME} placeholder="Bedroom" autocomplete="off" enterkeyhint="done" /></label>
    <button class="quiet" type="submit">I'm there</button>
  </form>
{:else if found}
  {#if found.verdict.worst}<div class="row"><button class="quiet go" onclick={() => { handover.take(found!.verdict.worst!); oncheck(); }}>Test the speed there with the Wi-Fi check</button></div>{/if}
  <div class="scroll"><table>
    <thead><tr><th scope="col">Room</th><th scope="col">Replies</th><th scope="col">Longest gap</th>{#if signals}<th scope="col">Signal</th>{/if}</tr></thead>
    <tbody>
      {#each found.rooms as r (r.room)}<tr><th scope="row"><span class="name">{#if level(r)}<Mark level={level(r)!} />{/if}<span>{r.room}</span></span></th><td>{repliesText(r)}{r.bad.length ? "" : ", too short to count"}</td><td>{gapText(r)}</td>{#if signals}<td>{r.signal?.rssi != null ? signalText(r.signal.rssi) : "–"}</td>{/if}</tr>{/each}
      {#each walk.ways as w, i (i)}<tr><th scope="row">{w.from} to {w.to}</th><td>–</td><td>{lasted(w.ms)}</td>{#if signals}<td>–</td>{/if}</tr>{/each}
    </tbody>
  </table></div>
  <p class="note">Browsers can't see {signals ? "" : "the signal strength or "}which mesh unit is in use, so causes are guesses. {kept ? "This browser keeps this list for an hour, so that a reload doesn't lose it." : "This list is gone when you close the page."}</p>
{/if}
</div>

<style>
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  .row { display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; margin-block: 0.75rem; }
  .check input { width: 1.1rem; height: 1.1rem; margin: 0; accent-color: var(--accent); }
  .name { display: flex; align-items: center; gap: 0.5rem; }
  .name span { min-width: 0; }
  .check { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.5rem; }
  .live { max-width: 46rem; padding: 1rem; border: 1px solid var(--grid); border-radius: 0.875rem; background: var(--page); }
  .here { font-size: 1.25rem; line-height: 1.35; font-weight: 600; }
  .stay { height: 0.5rem; margin-block: 0.75rem 0.375rem; border-radius: 1rem; background: var(--grid); }
  .stay path { fill: var(--accent); }
  .now { margin-top: 0.75rem; font-variant-numeric: tabular-nums; }
  .now.bad { font-weight: 600; text-decoration: underline 3px var(--poor); text-underline-offset: 0.2em; }
  .stay, .replies { display: block; width: 100%; }
  .replies { height: 3rem; margin-top: 0.375rem; border-bottom: 1px solid var(--axis); }
  rect { fill: var(--download); }
  rect.bad { fill: var(--poor); }
  .rooms button { min-height: 3rem; overflow-wrap: anywhere; }
  .rooms [aria-pressed="true"] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); box-shadow: inset 0 0 0 1px var(--accent); font-weight: 600; }
  /* Older browsers know only the first. */
  .rooms .done::after { content: " ✓"; content: " ✓" / ", done"; }
  form label { display: grid; gap: 0.25rem; }
  form input { width: 13rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); overflow-wrap: anywhere; }
  th:first-child { padding-left: 0; }
  thead th { font-size: 0.875rem; color: var(--ink-2); overflow-wrap: normal; }
</style>
