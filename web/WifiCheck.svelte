<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { Result } from "../engine/index.ts";
  import { median } from "../engine/stats.ts";
  import { keepAwake } from "./awake.ts";
  import { type Crowded, SURE, type Unsure } from "./crowded.ts";
  import { least } from "./limit.ts";
  import { DIRECTIONS, type Plan } from "./plan.ts";
  import { type Entry, MAX_NAME, tidyName } from "./record.ts";
  import { testGB, upTo } from "./repeat.ts";
  import type { State } from "./tools.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";
  import { type Check, doubtOf, type KeptCheck, kindOf, EACH, handover, isOld, loadCheck, nearName, NEW_CHECK, roomName, saveCheck, wifiVerdict } from "./wifi.ts";

  interface Props {
    entries: Entry[];
    crowded: Crowded;
    unsure?: Unsure;
    mobile?: Crowded;
    plan: Plan;
    /** Another test is running or being repeated. */
    busy: boolean;
    /** Why the last test didn't finish, if it didn't. */
    message: string;
    /** Runs a test; null if it didn't finish. */
    run: (name: string) => Promise<Entry | null>;
    /** Asks first if this many tests would pass a data limit. */
    allowed: (tests: number) => Promise<boolean>;
    stop: () => void;
    /** Remembers the answer for the guide. */
    keep: (k: KeptCheck) => void;
    report: (s: State) => void;
  }
  let { entries, crowded, unsure = SURE, mobile, plan, busy, message, run, allowed, stop, keep, report }: Props = $props();

  let check = $state.raw(read());
  let spot = $state<"near" | "far" | null>(null);
  let room = $state<HTMLElement>();
  let outcome = $state<HTMLElement>();
  let done = $state(0);
  /** Kept here, as `message` changes with any later test. */
  let failed = $state.raw<{ where: "near" | "far"; why: string } | null>(null);
  /** The first spot was tested too long ago, so it starts over. */
  let late = $state(false);
  let first = $state<HTMLInputElement>();
  let named = $state<HTMLInputElement>();

  function read(): Check {
    try {
      return loadCheck(sessionStorage);
    } catch {
      return NEW_CHECK;
    }
  }
  function set(change: Partial<Check>) {
    check = { ...check, ...change };
    try {
      saveCheck(sessionStorage, check);
    } catch {
      // It still works until the page is closed.
    }
  }
  // Looked up each time, so a deleted test stops counting.
  const results = (ats: number[]) => ats.flatMap((at) => entries.find((e) => e.at === at)?.result ?? []);
  const near = $derived(results(check.near));
  const far = $derived(results(check.far));
  const verdict = $derived(spot ? null : wifiVerdict(near, far, check, plan, [...check.near, ...check.far].some((at) => crowded.has(at)), doubtOf([...check.near, ...check.far], unsure, mobile)));
  const last = $derived(entries[0]?.result);
  /** The spot that is being tested, or comes next. */
  const step = $derived(spot ?? (near.length < EACH ? "near" : far.length < EACH ? "far" : null));
  const TINT = { lost: "problem", same: "", unclear: "unclear" };
  /** What a spot got, each beside the best of both spots, so that a loss can be seen. */
  const got = (rs: Result[]) => DIRECTIONS.map((key) => {
    const mbps = median(rs.map((x) => x[key]));
    const best = Math.max(...[near, far].filter((all) => all.length >= EACH).map((all) => median(all.map((x) => x[key]))));
    return { key, name: key === "download" ? "Download" : "Upload", text: `${least(mbps, key)} Mbps`, share: best > 0 ? (mbps / best) * 100 : 0 };
  });
  $effect(() => report({
    on: spot ? "Testing" : "",
    news: verdict ? verdict.headline
      : spot ? `Stay where you are: test ${done + 1} of ${EACH}`
      : failed ? "The last test didn't finish. Open this to try again"
      : late ? "The first spot was tested too long ago. Start there again"
      : near.length >= EACH ? "Halfway there: now test in the other room"
      : "Is it your Wi-Fi or your provider? Test two spots to find out",
    say: verdict ? verdict.headline : failed ? failed.why : "",
  }));

  let agreed = 0; // tests still covered by the last question about data
  function expire() {
    failed = null;
    late = true;
    agreed = 0;
    set({ near: [], far: [] });
  }
  /** Phones keep a page for days, and an evening's room against a morning's router would blame the Wi-Fi. */
  function look() {
    if (!spot && near.length >= EACH && far.length < EACH && isOld(check.near, Date.now())) expire();
  }
  async function measure(where: "near" | "far") {
    if (where === "far" && isOld(check.near, Date.now())) {
      expire();
      // The button just pressed is off now, so move focus rather than lose it.
      await tick();
      return first?.focus();
    }
    const old = isOld(check.far, Date.now());
    if (agreed < EACH) {
      const need = where === "near" && (old || far.length < EACH) ? EACH * 2 : EACH;
      if (!(await allowed(need)) || busy || spot) return;
      agreed = need;
    }
    agreed -= EACH;
    // Tapping a button on an iPhone leaves the field focused, so its change may not have been told.
    if (named) set({ room: tidyName(named.value) });
    spot = where;
    failed = null;
    late = false;
    set(where === "near" && old ? { near: [], far: [] } : { [where]: [] });
    const rest = keepAwake(() => {}); // two tests take longer than some phones stay on
    for (done = 0; done < EACH; done++) {
      const e = await run(where === "near" ? nearName(check) : roomName(check));
      if (!e) {
        failed = { where, why: message };
        break;
      }
      set({ [where]: [...check[where], e.at] });
    }
    rest();
    spot = null;
    // Not whenever it is worked out again, or two tabs would answer each other forever.
    if (verdict && !failed) {
      const usual = (key: "download" | "upload") => median(near.map((r) => r[key]));
      // Over a single connection it may have read too low.
      const sure = !doubtOf(check.near, unsure).shared;
      keep({ at: Math.max(...check.near, ...check.far), cable: check.cable, kind: kindOf(verdict), headline: verdict.headline, tests: [...check.near, ...check.far], ...(sure && { near: { download: usual("download"), upload: usual("upload") } }) });
    }
    // The results above appear and push this down, which Safari doesn't make up for.
    await tick();
    (where === "near" ? room : outcome)?.scrollIntoView({ block: "center" });
  }
  async function restart() {
    failed = null;
    late = false;
    agreed = 0;
    set(NEW_CHECK);
    // The button just pressed disappears, so move focus rather than lose it.
    await tick();
    first?.focus();
  }
  onMount(() => {
    handover.take = (name) => {
      if (spot || (verdict && name === check.room && !isOld(check.far, Date.now()))) return;
      // An answer about another room makes way. Halfway through, the router spot still counts.
      if (far.length >= EACH) {
        failed = null;
        agreed = 0;
        set({ ...NEW_CHECK, room: name });
      } else set({ room: name, far: [] });
      look();
    };
    look();
    return () => (handover.take = () => {});
  });
  const label = (where: "near" | "far", n: number) => (n >= EACH ? "Test this spot again" : where === "near" ? "I'm there, test it" : "I'm in the room, test it");
</script>

<svelte:document onvisibilitychange={() => !document.hidden && look()} />

<p class="note">
  Is it your Wi-Fi or your provider? Test the same device in two spots to find out. Each spot takes {EACH} tests, about a minute. <Words text={last ? `At your last speeds, all of it uses ${upTo(testGB(last) * EACH * 2)}.` : ""} />
</p>
<ol>
  <li class={{ now: step === "near", done: step !== "near" && near.length >= EACH }} aria-current={step === "near" ? "step" : undefined}>
    <h3>Start at the router</h3>
    <!-- After a failed try the spot starts over, so the choice is open again. -->
    <fieldset disabled={spot !== null || (check.near.length > 0 && failed?.where !== "near")}>
      <legend class="note">A cable gives the clearest answer, if your device has a port for one.</legend>
      <label><input bind:this={first} type="radio" name="near" checked={!check.cable} onchange={() => set({ cable: false })} /> Beside it, on Wi-Fi</label>
      <label><input type="radio" name="near" checked={check.cable} onchange={() => set({ cable: true })} /> Plugged in with a cable</label>
    </fieldset>
    {@render action("near", near)}
  </li>
  <li bind:this={room} class={{ now: step === "far", done: step !== "far" && far.length >= EACH }} aria-current={step === "far" ? "step" : undefined}>
    <h3>Go to the room that feels slow</h3>
    <label class="room">Room name
      <input bind:this={named} value={check.room} maxlength={MAX_NAME} placeholder="Other room" autocomplete="off" disabled={spot !== null || (check.far.length > 0 && failed?.where !== "far")} onchange={(e) => set({ room: tidyName(e.currentTarget.value) })} />
    </label>
    {#if check.cable}<p class="note">Unplug the cable first, so this one uses Wi-Fi.</p>{/if}
    {@render action("far", far)}
  </li>
</ol>
{#snippet action(where: "near" | "far", rs: Result[])}
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class={["quiet", { go: !spot && step === where }]} disabled={spot !== where && (busy || spot !== null || (where === "far" && near.length < EACH))} onclick={once(() => (spot === where ? stop() : measure(where)))} onkeydown={held}><Words text={spot === where ? "Stop" : label(where, rs.length)} /></button>
    {#if spot === where}<span class="parts" aria-hidden="true">{#each { length: EACH }, i}<i class={{ done: i < done, at: i === done }}></i>{/each}</span>{/if}
    <span class="note" role="status">
      <Words text={spot === where ? `Testing, ${done + 1} of ${EACH}. Stay where you are.`
        : failed?.where === where ? failed.why
        : late && where === "near" ? "The tests here are over an hour old, and the network may have changed since. Start here again."
        : rs.length >= EACH ? "Done." : ""} />
    </span>
  </div>
  {#if spot !== where && rs.length >= EACH}
    <dl>
      {#each got(rs) as g (g.key)}
        <div><dt>{g.name}</dt><dd><svg class={g.key} viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true"><path d="M0 0H{g.share.toFixed(1)}V1H0z" /></svg><span><Words text={g.text} /></span></dd></div>
      {/each}
    </dl>
  {/if}
{/snippet}
<div role="status" bind:this={outcome}>
  {#if verdict}
    <div class={["verdict", TINT[kindOf(verdict)]]}>
      <h3><Words text={verdict.headline} /></h3>
      {#each verdict.notes as n (n)}<p>{n}</p>{/each}
    </div>
  {/if}
</div>
{#if !spot && (check.near.length || check.far.length)}<button class="quiet" onclick={restart}>Start a new check</button>{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  ol { counter-reset: step; display: grid; margin: 1rem 0 0.5rem; padding: 0; list-style: none; }
  li { counter-increment: step; position: relative; min-width: 0; max-width: 46rem; padding: 0 0 1.5rem 2.5rem; }
  /* The number, and a line from the first to the second. */
  li::before { content: counter(step); position: absolute; left: 0; top: 0; display: grid; place-items: center; width: 1.75rem; height: 1.75rem; border: 1px solid var(--axis); border-radius: 50%; font-size: 0.875rem; font-weight: 600; color: var(--ink-2); }
  li:not(:last-child)::after { content: ""; position: absolute; left: 0.875rem; top: 2rem; bottom: 0.25rem; border-left: 1px solid var(--axis); }
  li.now::before { color: var(--accent-ink); background: var(--accent); border-color: var(--accent); }
  li.done::before { content: "✓"; color: var(--ink); border-color: var(--ink-2); }
  h3 { margin: 0 0 0.25rem; padding-top: 0.125rem; font-size: 1rem; font-weight: 600; }
  fieldset { display: flex; flex-wrap: wrap; gap: 0 1.25rem; margin: 0; padding: 0; border: 0; }
  fieldset:disabled label { color: var(--ink-2); }
  legend { padding: 0; margin-bottom: 0.25rem; }
  label { display: inline-flex; flex-wrap: wrap; max-width: 100%; align-items: center; gap: 0.5rem; min-height: 2.5rem; }
  input[type="radio"] { width: 1.1rem; height: 1.1rem; margin: 0; flex: none; accent-color: var(--accent); }
  .room { flex-wrap: wrap; font-size: 0.875rem; color: var(--ink-2); }
  .room input { width: 13rem; max-width: 100%; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-top: 0.5rem; overflow-wrap: anywhere; }
  .parts { display: inline-flex; gap: 0.25rem; }
  .parts i { width: 1.75rem; height: 0.375rem; border-radius: 1rem; background: var(--axis); }
  .parts .done { background: var(--accent); }
  .parts .at { background: var(--accent); animation: pulse 1.4s ease-in-out infinite alternate; }
  @keyframes pulse { to { opacity: 0.25; } }
  @media (prefers-reduced-motion: reduce) { .parts .at { animation: none; opacity: 0.5; } }
  dl { display: grid; gap: 0.25rem; max-width: 28rem; margin: 0.75rem 0 0; font-size: 0.875rem; }
  dl div { display: grid; grid-template-columns: 4.25rem minmax(0, 1fr); align-items: center; gap: 0.5rem; }
  dt { color: var(--ink-2); }
  dd { display: grid; grid-template-columns: minmax(1rem, 1fr) auto; align-items: center; gap: 0.625rem; margin: 0; }
  dd span { font-weight: 600; font-variant-numeric: tabular-nums; }
  svg { display: block; width: 100%; height: 0.5rem; border-radius: 1rem; background: var(--grid); }
  .download path { fill: var(--download); }
  .upload path { fill: var(--upload); }
</style>
