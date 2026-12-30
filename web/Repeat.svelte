<script lang="ts">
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
  let ends = 0;
  let done = $state(0);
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
    finished = false;
    stopped = "";
  }

  // Checks the clock rather than counting, since computers sleep and browsers
  // slow down timers in background tabs.
  $effect(() => {
    if (!active) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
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
    next = now + minutes * 60_000;
    const e = await run();
    if (!e) {
      if (active) failed++;
      return;
    }
    done++;
    // Others testing at the same time can slow one down, which isn't news about this connection.
    if (alerting && !crowded.has(e.at) && isSlow(e.result, limit)) {
      slow = [...slow, e];
      await notifySlow(e.result, limit).catch(() => {}); // it is marked below anyway
    }
  }
  const count = $derived(`${done} ${done === 1 ? "test" : "tests"} done${failed ? `, ${failed} couldn't run` : ""}.`);
  const status = $derived(active ? `${running ? "Testing now." : `Next test at ${time(Math.max(next, Date.now()))}.`} ${count}` : finished ? `Finished after ${HOURS} hours. ${count}` : stopped ? `${stopped} ${count}` : "");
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

<p class="note">See when your connection slows down. Keep this page open and your device awake. It stops after {HOURS} hours.</p>
<div class="row">
  <label>Every <select bind:value={minutes} disabled={active}>{#each CHOICES as c (c)}<option value={c}>{c} minutes</option>{/each}</select></label>
  <button class="quiet" disabled={blocked && !active} onclick={toggle}>{active ? "Stop repeating" : "Start repeating"}</button>
</div>
<div class="row">
  <label><input type="checkbox" checked={alerting} onchange={(e) => setAlerting(e.currentTarget.checked)} /> Alert me when download is below</label>
  <label><input class="limit" type="number" inputmode="decimal" min="0" step="any" value={limit || null} aria-label="Alert limit, Mbps" onchange={(e) => (chosen = e.currentTarget.valueAsNumber || 0)} /> Mbps</label>
</div>
{#if permission === "denied"}<p class="note">This browser is blocking notifications for this site, so slow tests will only be marked here. You can change that in the browser's site settings.</p>
{:else if permission === "unsupported"}<p class="note">This browser can't show notifications here, so slow tests will only be marked on this page. On an iPhone or iPad, add the site to your Home Screen and open it from there.</p>
{:else if alerting && !(limit > 0)}<p class="note">Enter a limit to get alerts.</p>{/if}
{#if slow.length}<div class="slow" role="status"><b>Below your limit:</b> {slow.map((e) => `${time(e.at)}, ${speed(e.result.download)} Mbps`).join("; ")}</div>{/if}
{#if !active && last}<p class="note">{dataText(last, minutes)}</p>{/if}
<p class="note" role="status">{status}</p>

<style>
  .note { font-size: 0.875rem; color: var(--ink-2); max-width: 46rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  label { display: inline-flex; align-items: center; gap: 0.5rem; }
  .limit { width: 7rem; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  input[type="checkbox"] { width: 1.1rem; height: 1.1rem; flex: none; }
  .slow { max-width: 46rem; margin-block: 0.75rem; padding-left: 0.75rem; border-left: 4px solid var(--fair); }
  select { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
