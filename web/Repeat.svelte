<script lang="ts">
  import { once } from "./twice.ts";
  import { keepAwake } from "./awake.ts";
  import { alone, type Crowded } from "./crowded.ts";
  import { askPermission, isSlow, notifySlow, type Permission, suggestLimit } from "./alerts.ts";
  import type { Entry } from "./record.ts";
  import { speed } from "./format.ts";
  import type { Plan } from "./plan.ts";
  import type { State } from "./tools.ts";
  import { CHOICES, dataText, HOURS } from "./repeat.ts";

  interface Props {
    /** Newest first: to estimate data use and suggest a limit. */
    recent: Entry[];
    crowded: Crowded;
    plan: Plan;
    running: boolean;
    /** Something else is using the connection. */
    blocked: boolean;
    /** Runs a test; null if it didn't finish. */
    run: () => Promise<Entry | null>;
    active: boolean;
    /** Why it stopped by itself, if it did. */
    stopped: string;
    report: (s: State) => void;
  }
  let { recent, crowded, plan, running, blocked, run, active = $bindable(), stopped = $bindable(), report }: Props = $props();

  const last = $derived(recent[0]?.result);
  let alerting = $state(false);
  /** What the person typed; until then, a suggestion. */
  let chosen = $state<number | null>(null);
  const limit = $derived(chosen ?? suggestLimit(alone(recent, crowded).slice(0, 10).map((e) => e.result), plan));
  let permission = $state<Permission | null>(null);
  let slow = $state.raw<Entry[]>([]);

  async function setAlerting(on: boolean) {
    alerting = on;
    // Fixed now, or each slow test would lower it.
    if (on) chosen = limit;
    const answer = on ? await askPermission() : null;
    permission = alerting ? answer : null; // may be off again by now
  }

  let minutes = $state(30);
  let next = $state(0);
  let ends = $state(0);
  let awake = $state(false);
  /** The tests of this series, oldest first. */
  let series = $state.raw<Entry[]>([]);
  let done = $state(0);
  let waited = 0; // since when a due test has had no network
  let failed = $state(0);
  let finished = $state(false);
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" });

  function toggle() {
    active = !active;
    if (!active) return;
    ends = Date.now() + HOURS * 3_600_000;
    next = Date.now();
    done = failed = 0;
    slow = [];
    series = [];
    finished = false;
    waited = 0;
    stopped = "";
  }

  // Checks the clock rather than counting, since computers sleep and browsers
  // slow down timers in background tabs.
  $effect(() => {
    if (!active) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    if (!active) return;
    const end = keepAwake((held) => (awake = held));
    return () => {
      end();
      awake = false;
    };
  });
  async function tick() {
    const now = Date.now();
    // If the clock was set back, don't wait for the old time.
    next = Math.min(next, now + minutes * 60_000);
    ends = Math.min(ends, now + HOURS * 3_600_000);
    if (now < next || running) return;
    if (now >= ends) {
      active = false;
      finished = true;
      return;
    }
    // Just after waking up there is no network yet, and that test would be lost.
    // If it stays away for a minute, that counts.
    if (!navigator.onLine) {
      waited ||= now;
      if (Math.abs(now - waited) < 60_000) return;
    }
    waited = 0;
    next = now + minutes * 60_000;
    const e = await run();
    if (!e) {
      if (active) failed++;
      return;
    }
    done++;
    series = [...series, e];
    // Others testing at the same time can slow one down, which isn't news about this connection.
    if (alerting && !crowded.has(e.at) && isSlow(e.result, limit)) {
      slow = [...slow, e];
      await notifySlow(e.result, limit).catch(() => {}); // it is marked below anyway
    }
  }
  const count = $derived(`${done} ${done === 1 ? "test" : "tests"} done${failed ? `, ${failed} couldn't run` : ""}.`);
  const status = $derived(active ? `${running ? "Testing now." : `Next test at ${time(Math.max(next, Date.now()))}.`} ${count}` : finished ? `Finished after ${HOURS} hours. ${count}` : stopped ? `${stopped} ${count}` : "");
  /** When it was slowest and fastest, which is what repeating is for. */
  const range = $derived.by(() => {
    const own = alone(series, crowded).toSorted((a, b) => a.result.download - b.result.download);
    const [low, high] = [own[0], own.at(-1)];
    if (!low || !high || own.length < 2) return "";
    const [least, most] = [speed(low.result.download), speed(high.result.download)];
    return least === most ? `Download was ${least} Mbps each time.` : `Slowest download ${least} Mbps at ${time(low.at)}, fastest ${most} Mbps at ${time(high.at)}.`;
  });
  const others = $derived(series.length - alone(series, crowded).length);
  const top = $derived(Math.max(0.01, ...series.map((e) => e.result.download)));
  const tall = (mbps: number) => Math.max(2, (mbps / top) * 56);
  $effect(() => {
    const low = slow.at(-1);
    report({
      on: active ? "Repeating" : "",
      news: status ? `${status}${slow.length ? ` ${slow.length} below your limit.` : ""}` : "Every 15, 30 or 60 minutes, to see when it slows down",
      // The page itself says when a test runs.
      say: finished || stopped ? status : low ? `Below your limit at ${time(low.at)}: ${speed(low.result.download)} Mbps.` : "",
    });
  });
</script>

<p class="note">
  {#if active}
    {awake ? "Keep this page open and in view, and the screen stays on." : "Keep this page open and your device awake."} It stops at {time(ends)}.
  {:else}
    See when your connection slows down. Keep this page open and your device awake. It stops after {HOURS} hours.
  {/if}
</p>
<div class="row">
  <label>Every <select bind:value={minutes} disabled={active}>{#each CHOICES as c (c)}<option value={c}>{c} minutes</option>{/each}</select></label>
  <button class="quiet" disabled={blocked && !active} onclick={once(toggle)}>{active ? "Stop repeating" : "Start repeating"}</button>
</div>
{#if !active && last}<p class="note">{dataText(last, minutes)}</p>{/if}
{#if slow.length}<div class="slow" role="status"><b>Below your limit:</b> {slow.map((e) => `${time(e.at)}, ${speed(e.result.download)} Mbps`).join("; ")}</div>{/if}
<p class="status" role="status">{status}</p>
{#if series.length > 1}
  <svg class="bars" width={series.length * 14} height="56" viewBox="0 0 {series.length * 14} 56" preserveAspectRatio="none" role="img" aria-label="Download speed of the {series.length} tests in this series, oldest first. The list of your tests has every value.">
    {#each series as e, i}<rect class={{ shared: crowded.has(e.at), low: slow.includes(e) }} x={i * 14 + 1} y={56 - tall(e.result.download)} width="12" height={tall(e.result.download)} />{/each}
  </svg>
  <p class="note">{range}{#if others}{" "}Pale bars don't count, as others were testing at the same time.{/if}</p>
{/if}
<div class="row alerts">
  <label><input type="checkbox" checked={alerting} onchange={(e) => setAlerting(e.currentTarget.checked)} /> Alert me when download is below</label>
  <label><input class="limit" type="number" inputmode="decimal" min="0" step="any" value={limit || null} aria-label="Alert limit, Mbps" onchange={(e) => (chosen = e.currentTarget.valueAsNumber || 0)} /> Mbps</label>
</div>
{#if permission === "denied"}<p class="note">This browser is blocking notifications for this site, so slow tests will only be marked here. You can change that in the browser's site settings.</p>
{:else if permission === "unsupported"}<p class="note">This browser can't show notifications here, so slow tests will only be marked on this page. On an iPhone or iPad, add the site to your Home Screen and open it from there.</p>
{:else if alerting && !(limit > 0)}<p class="note">Enter a limit to get alerts.</p>{/if}

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .alerts { gap: 0.25rem 0.75rem; margin-bottom: 0; padding-top: 0.75rem; border-top: 1px solid var(--grid); }
  label { display: inline-flex; flex-wrap: wrap; max-width: 100%; align-items: center; gap: 0.5rem; min-height: 2.5rem; }
  .status { font-weight: 600; font-variant-numeric: tabular-nums; }
  .bars { display: block; max-width: 100%; margin-block: 0.75rem 0.5rem; }
  .bars rect { fill: var(--download); }
  .bars .low { fill: var(--fair); }
  .bars .shared { opacity: 0.35; }
  .limit { width: 7rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  input[type="checkbox"] { width: 1.1rem; height: 1.1rem; flex: none; }
  .slow { max-width: 46rem; margin-block: 0.75rem; padding-left: 0.75rem; border-left: 4px solid var(--fair); }
  select { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
