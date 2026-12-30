<script lang="ts">
  import { onDestroy } from "svelte";
  import { lasted, steady } from "./drops.ts";
  import { ms } from "./format.ts";
  import { MAX_NAME, tidyName } from "./record.ts";
  import type { State } from "./tools.ts";
  import { answer, checked, ENOUGH, enter, EVERY, GAP, gapText, NEW_WALK, repliesText, rooms, type Walk, walkVerdict } from "./walk.ts";

  interface Props {
    /** Names given to tests, for a quick start. */
    names: string[];
    /** A speed test fills the connection, which would look like trouble. */
    testing: boolean;
    /** Opens the Wi-Fi check. */
    oncheck: () => void;
    report: (s: State) => void;
  }
  let { names, testing, oncheck, report }: Props = $props();

  const ROUTER = "By the router";
  const LONGEST = 3_600_000;
  const WAKING = 5000;
  const BARS = 60;
  const clock = steady();
  let walk = $state.raw<Walk>(NEW_WALK);
  let on = $state(false);
  let hidden = $state(false);
  let sound = $state(false);
  let problem = $state("");
  let typed = $state("");
  let now = $state(0);
  /** When the check under way was sent; 0 if none is. */
  let asked = $state(0);
  let recent = $state.raw<number[]>([]);
  /** Has this connection answered since the start or the last pause? */
  let live = $state(false);

  let ws: WebSocket | null = null;
  let opened = false;
  let tries = 0; // since the last answer
  let tried = 0;
  let began = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let resumed = 0;
  let awake: WakeLockSentinel | null = null;
  let turn = 0; // so that a lock that comes late is let go
  let audio: AudioContext | null = null;

  const paused = $derived(testing || hidden);
  const here = $derived(walk.visits.at(-1)?.room ?? "");
  const waited = $derived(asked ? now - asked : 0);
  /** With the wait that is still going on. */
  const sofar = $derived(waited >= GAP ? answer(walk, asked, now) : walk);
  const left = $derived(Math.max(0, Math.ceil((ENOUGH - checked(sofar, here)) / 1000)));
  const choices = $derived([...new Set([ROUTER, ...walk.visits.map((v) => v.room), ...names.filter((n) => n !== "On a cable").slice(0, 6)])]);
  const found = $derived(!on && walk.visits.length ? { rooms: rooms(walk), verdict: walkVerdict(walk) } : null);

  function connect() {
    const s = new WebSocket(new URL("/api/monitor", location.origin.replace(/^http/, "ws")));
    ws?.close();
    ws = s;
    tries++;
    tried = clock();
    s.onopen = () => {
      if (s !== ws) return s.close();
      opened = true;
      ask();
    };
    s.onmessage = () => {
      if (s === ws && asked) heard();
    };
    s.onclose = () => {
      if (s !== ws) return;
      ws = null;
      // Losing the connection is a question without an answer. Before the first one it says nothing.
      if (opened) asked ||= clock();
    };
  }
  function ask() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    asked ||= clock(); // after a break, the wait goes on from where it began
    ws.send(new Uint8Array(1));
  }
  function heard() {
    const at = clock();
    walk = answer(walk, asked, at);
    recent = [...recent, at - asked].slice(-BARS);
    next = setTimeout(ask, Math.max(0, EVERY - (at - asked)));
    asked = tries = 0;
    live = true;
    if (sound) beep();
  }
  function look() {
    now = clock();
    if (now - began > LONGEST) return stop();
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
      walk = NEW_WALK;
      problem = "Couldn't connect. The server may be full or restarting, or something is blocking WebSockets. Try again in a minute.";
    } else connect();
  }
  function hangUp() {
    clearInterval(timer);
    clearTimeout(next);
    const s = ws;
    ws = null;
    s?.close();
    opened = live = false;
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
    problem = "";
    recent = [];
    began = clock();
    walk = enter(NEW_WALK, ROUTER, began);
    on = true;
    if (sound) speaker();
  }
  function stop() {
    if (asked && clock() - asked >= GAP) walk = answer(walk, asked, clock());
    on = false;
    hangUp();
  }
  function move(room: string) {
    const name = tidyName(room);
    if (name) walk = enter(walk, name, clock());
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
    if (paused) hangUp(); // that time is left out
    else go();
  });
  const status = $derived(
    !on ? problem
    : testing ? "Paused during the speed test."
    : hidden ? "Paused while the page is out of sight."
    : waited >= GAP ? `No reply for ${lasted(waited)}`
    : live ? `Reply after ${ms(recent.at(-1)!)} ms` : "Connecting…",
  );
  $effect(() => report({
    on: on ? (paused ? "Paused" : "Walking") : "",
    news: problem ? "It didn't start. Open this to see why" : on ? `Now: ${here}` : found ? found.verdict.headline : "Walk through your home and find the bad spots",
    say: problem || (found?.verdict.headline ?? ""),
  }));
  onDestroy(() => {
    on = false;
    hangUp();
    void audio?.close();
  });
</script>

<svelte:document onvisibilitychange={() => (hidden = document.hidden)} />

<p class="note">
  Walk through your home with this device. Start beside the router, tap each room as you enter it, and stay {ENOUGH / 1000} seconds. It checks for a reply twice a second and uses very little data. Keep this page in front.
</p>
<div class="row">
  <button class="quiet" onclick={() => (on ? stop() : start())}>{on ? "Finish" : found ? "Walk again" : "I'm beside the router, start"}</button>
  <label class="check"><input type="checkbox" bind:checked={sound} onchange={() => sound && speaker()} /> A tick for each reply</label>
</div>
{#if problem}<p role="status">{problem}</p>{/if}

{#if on}
  <p class={["now", { bad: waited >= GAP }]}>{status}</p>
  <svg viewBox="0 0 {BARS * 5} 40" preserveAspectRatio="none" aria-hidden="true">
    {#each recent as v, i (i)}
      <rect class={{ bad: v >= GAP }} x={(BARS - recent.length + i) * 5} width="4" y={40 - Math.min(40, 3 + v / 25)} height={Math.min(40, 3 + v / 25)} />
    {/each}
  </svg>
  <p role="status">Now: {here}. {left ? "Stay here for now." : "That's enough here. Go on to the next room, or visit the worst one again."}</p>
  {#if left}<p class="note">{left} more {left === 1 ? "second" : "seconds"}.</p>{/if}
  <div class="row rooms">
    {#each choices as c (c)}<button class="quiet" aria-pressed={c === here} onclick={() => move(c)}>{c}</button>{/each}
  </div>
  <form class="row" onsubmit={(e) => { e.preventDefault(); move(typed); }}>
    <label>Another room <input bind:value={typed} maxlength={MAX_NAME} placeholder="Bedroom" autocomplete="off" /></label>
    <button class="quiet" type="submit">I'm there</button>
  </form>
{:else if found}
  <div class="verdict" role="status">
    <h3>{found.verdict.headline}</h3>
    {#each found.verdict.notes as n (n)}<p>{n}</p>{/each}
  </div>
  <table>
    <thead><tr><th scope="col">Room</th><th scope="col">Replies</th><th scope="col">Longest gap</th></tr></thead>
    <tbody>
      {#each found.rooms as r (r.room)}<tr><th scope="row">{r.room}</th><td>{repliesText(r)}{r.bad.length ? "" : ", too short to count"}</td><td>{gapText(r)}</td></tr>{/each}
      {#each walk.ways as w, i (i)}<tr><th scope="row">{w.from} to {w.to}</th><td>–</td><td>{lasted(w.ms)}</td></tr>{/each}
    </tbody>
  </table>
  <p class="note">Browsers can't see the signal strength or which mesh unit is in use, so causes are guesses. This list is gone when you close the page.</p>
  {#if found.verdict.worst}<div class="row"><button class="quiet" onclick={oncheck}>Test the speed there with the Wi-Fi check</button></div>{/if}
{/if}

<style>
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  h3 { margin: 0 0 0.25rem; font-size: 1rem; font-weight: 600; }
  .row { display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; margin-block: 0.75rem; }
  .check { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.5rem; }
  .now { font-size: 1.5rem; font-weight: 600; font-variant-numeric: tabular-nums; }
  .now.bad { text-decoration: underline 3px var(--poor); text-underline-offset: 0.2em; }
  svg { display: block; width: 100%; max-width: 46rem; height: 3.5rem; margin-block: 0.5rem; border-bottom: 1px solid var(--axis); }
  rect { fill: var(--download); }
  rect.bad { fill: var(--poor); }
  .rooms button { min-height: 3rem; overflow-wrap: anywhere; }
  .rooms [aria-pressed="true"] { border: 2px solid var(--ink); font-weight: 600; }
  form label { display: grid; gap: 0.25rem; }
  form input { width: 13rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .verdict { max-width: 46rem; margin-block: 0.75rem; padding: 1rem; background: var(--surface); border-radius: 0.75rem; }
  .verdict p + p { margin-top: 0.5rem; }
  table { width: 100%; max-width: 46rem; margin-block: 0.75rem; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 0.35rem 0.4rem; text-align: left; font-weight: 400; border-bottom: 1px solid var(--grid); overflow-wrap: anywhere; }
  th:first-child { padding-left: 0; }
  thead th { font-size: 0.875rem; color: var(--ink-2); }
</style>
