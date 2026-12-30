<script lang="ts">
  import { tick } from "svelte";
  import type { Crowded } from "./crowded.ts";
  import type { Plan } from "./plan.ts";
  import { type Entry, MAX_NAME, tidyName } from "./record.ts";
  import { about, testGB } from "./repeat.ts";
  import type { State } from "./tools.ts";
  import { type Check, type KeptCheck, kindOf, EACH, loadCheck, nearName, NEW_CHECK, roomName, saveCheck, wifiVerdict } from "./wifi.ts";

  interface Props {
    entries: Entry[];
    crowded: Crowded;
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
  let { entries, crowded, plan, busy, message, run, allowed, stop, keep, report }: Props = $props();

  let check = $state.raw(read());
  let spot = $state<"near" | "far" | null>(null);
  let room = $state<HTMLElement>();
  let outcome = $state<HTMLElement>();
  let done = $state(0);
  /** Kept here, as `message` changes with any later test. */
  let failed = $state.raw<{ where: "near" | "far"; why: string } | null>(null);
  let first = $state<HTMLInputElement>();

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
  const verdict = $derived(spot ? null : wifiVerdict(near, far, check, plan, [...check.near, ...check.far].some((at) => crowded.has(at))));
  const last = $derived(entries[0]?.result);
  $effect(() => report({
    on: spot ? "Testing" : "",
    news: verdict ? verdict.headline
      : spot ? `Stay where you are: test ${done + 1} of ${EACH}`
      : failed ? "The last test didn't finish. Open this to try again"
      : near.length >= EACH ? "Halfway there: now test in the other room"
      : "Is it your Wi-Fi or your provider? Test two spots to find out",
    say: verdict ? verdict.headline : failed ? failed.why : "",
  }));

  let agreed = 0; // tests still covered by the last question about data
  async function measure(where: "near" | "far") {
    if (agreed < EACH) {
      const need = where === "near" && far.length < EACH ? EACH * 2 : EACH;
      if (!(await allowed(need)) || busy || spot) return;
      agreed = need;
    }
    agreed -= EACH;
    spot = where;
    failed = null;
    set({ [where]: [] });
    for (done = 0; done < EACH; done++) {
      const e = await run(where === "near" ? nearName(check) : roomName(check));
      if (!e) {
        failed = { where, why: message };
        break;
      }
      set({ [where]: [...check[where], e.at] });
    }
    spot = null;
    // Not whenever it is worked out again, or two tabs would answer each other forever.
    if (verdict && !failed) keep({ at: Math.max(...check.near, ...check.far), cable: check.cable, kind: kindOf(verdict), headline: verdict.headline });
    // The results above appear and push this down, which Safari doesn't make up for.
    await tick();
    (where === "near" ? room : outcome)?.scrollIntoView({ block: "center" });
  }
  async function restart() {
    failed = null;
    agreed = 0;
    set(NEW_CHECK);
    // The button just pressed disappears, so move focus rather than lose it.
    await tick();
    first?.focus();
  }
  const label = (where: "near" | "far", n: number) => (n >= EACH ? "Test this spot again" : where === "near" ? "I'm there, test it" : "I'm in the room, test it");
</script>

<p class="note">
  Is it your Wi-Fi or your provider? Test in two spots with the same device to find out. Each spot takes {EACH} tests, about a minute.{last ? ` At your last speeds, all of it uses ${about(testGB(last) * EACH * 2)}.` : ""}
</p>
<ol>
  <li>
    <h3>Start at the router</h3>
    <fieldset disabled={spot !== null || check.near.length > 0}>
      <legend class="note">A cable gives the clearest answer, if your device has a port for one.</legend>
      <label><input bind:this={first} type="radio" name="near" checked={!check.cable} onchange={() => set({ cable: false })} /> Beside it, on Wi-Fi</label>
      <label><input type="radio" name="near" checked={check.cable} onchange={() => set({ cable: true })} /> Plugged in with a cable</label>
    </fieldset>
    {@render action("near", near.length)}
  </li>
  <li bind:this={room}>
    <h3>Go to the room that feels slow</h3>
    <label class="room">Room name
      <input value={check.room} maxlength={MAX_NAME} placeholder="Other room" autocomplete="off" disabled={spot !== null || check.far.length > 0} onchange={(e) => set({ room: tidyName(e.currentTarget.value) })} />
    </label>
    {#if check.cable}<p class="note">Unplug the cable first, so this one uses Wi-Fi.</p>{/if}
    {@render action("far", far.length)}
  </li>
</ol>
{#snippet action(where: "near" | "far", n: number)}
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class="quiet" disabled={spot !== where && (busy || spot !== null || (where === "far" && near.length < EACH))} onclick={() => (spot === where ? stop() : measure(where))}>{spot === where ? "Stop" : label(where, n)}</button>
    <span class="note" role="status">
      {#if spot === where}Testing, {done + 1} of {EACH}. Stay where you are.
      {:else if failed?.where === where}{failed.why}
      {:else if n >= EACH}Done.{/if}
    </span>
  </div>
{/snippet}
<div role="status" bind:this={outcome}>
  {#if verdict}
    <div class="verdict">
      <h3>{verdict.headline}</h3>
      {#each verdict.notes as n (n)}<p>{n}</p>{/each}
    </div>
  {/if}
</div>
{#if !spot && (check.near.length || check.far.length)}<button class="quiet" onclick={restart}>Start a new check</button>{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  ol { display: grid; gap: 1.25rem; margin: 1rem 0; padding-left: 1.25rem; }
  h3 { margin: 0 0 0.25rem; font-size: 1rem; font-weight: 600; }
  fieldset { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; margin-bottom: 0.25rem; }
  label { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.25rem; }
  .room { flex-wrap: wrap; font-size: 0.875rem; color: var(--ink-2); }
  .room input { width: 13rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-top: 0.5rem; }
  .verdict { max-width: 46rem; overflow-wrap: anywhere; margin-bottom: 1rem; padding: 1rem; background: var(--surface); border-radius: 0.75rem; }
  .verdict p + p { margin-top: 0.5rem; }
</style>
