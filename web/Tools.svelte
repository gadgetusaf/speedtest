<script lang="ts">
  // The tools below the results. App.svelte loads this after the page is on screen, as most
  // visitors only want the test. What the page itself needs from the start stays there.
  import type { Snippet } from "svelte";
  import { combine, restore, restoredText, type Saved, takeBack, toBackup } from "./backup.ts";
  import { atHome, type Crowded, type Unsure } from "./crowded.ts";
  import type { Device } from "./device.ts";
  import DeviceCheck from "./DeviceCheck.svelte";
  import type { Watch } from "./drops.ts";
  import Finder from "./Finder.svelte";
  import type { Found } from "./finder.ts";
  import Guide from "./Guide.svelte";
  import type { Go } from "./guide.ts";
  import Help from "./Help.svelte";
  import History from "./History.svelte";
  import Homes from "./Homes.svelte";
  import Insights from "./Insights.svelte";
  import Monitor from "./Monitor.svelte";
  import Move from "./Move.svelte";
  import type { Plan } from "./plan.ts";
  import type { Entry } from "./record.ts";
  import Repeat from "./Repeat.svelte";
  import Lasts from "./Lasts.svelte";
  import type { Borrow } from "./lasts.ts";
  import type { Missed } from "./repeat.ts";
  import type { Signal } from "./signal.ts";
  import { site } from "./site.ts";
  import ToolRow from "./Tool.svelte";
  import { finderNews, historyNews, type Open, type State, timesNews, type Tool } from "./tools.ts";
  import type { KeptCheck } from "./wifi.ts";
  import WifiCheck from "./WifiCheck.svelte";
  import WifiWalk from "./WifiWalk.svelte";

  interface Props {
    entries: Entry[];
    crowded: Crowded;
    unsure: Unsure;
    /** Tests on mobile data. */
    mobile: Crowded;
    plan: Plan;
    watches: Watch[];
    found: Found | null;
    wifi: KeptCheck | null;
    names: string[];
    /** When the test on screen was done, if it is one of these. */
    current: number | null;
    /** Said above the tests if they can't be saved. */
    unsaved: string;
    /** Something fills the connection. */
    testing: boolean;
    message: string;
    states: Partial<Record<Tool, State>>;
    reports: Record<Exclude<Tool, "guide" | "history" | "times" | "finder">, (s: State) => void>;
    open: Open;
    onchoose: (tool: Tool, open: boolean) => void;
    /** Opens a tool where it is, and goes to it. */
    show: (tool: Tool) => void;
    go: (tool: Tool) => void;
    follow: (go: Go) => void;
    /** Codes and results from the address. */
    signal: Signal | null | undefined;
    device: Device | null | undefined;
    home: string | null | undefined;
    code: string | null | undefined;
    onwatched: (code: string) => void;
    check: (name: string) => Promise<Entry | null>;
    allowed: (tests: number) => Promise<boolean>;
    stop: () => void;
    borrow: Borrow;
    repeat: () => Promise<Entry | Missed | null>;
    repeating: boolean;
    heldBack: string;
    setHistory: (entries: Entry[]) => void;
    setWatches: (watches: Watch[], save: boolean) => void;
    setFound: (found: Found | null) => boolean;
    keepCheck: (k: KeptCheck) => void;
    onpick: (hash: string) => void;
    /** Everything saved here, and the way to replace it, which returns a warning if that failed. */
    everything: () => Saved;
    keep: (s: Saved) => string;
  }
  let {
    entries, crowded, unsure, mobile, plan, watches, found, wifi: keptCheck, names, current, unsaved, testing, message, states, reports, open = $bindable(), onchoose, show, go, follow,
    signal = $bindable(), device: other = $bindable(), home = $bindable(), code = $bindable(), onwatched, check, allowed, stop, borrow, repeat: again, repeating = $bindable(), heldBack = $bindable(),
    setHistory, setWatches, setFound, keepCheck, onpick, everything, keep,
  }: Props = $props();
  const busy = $derived(testing || repeating);

  /** Says what a backup would add, without adding it. */
  function lookAt(text: string): { text: string; news: boolean } | null {
    const have = everything();
    const r = restore(text, have.entries);
    if (!r) return null;
    const { news, left } = combine(have, r);
    return { text: restoredText(r, news, false, left), news: news.length > 0 };
  }
  /** Adds a backup; `undo` takes it back, and returns a warning if that couldn't be saved. */
  function addBackup(text: string): { text: string; news: boolean; undo: () => string } | null {
    const before = everything();
    const r = restore(text, before.entries);
    if (!r) return null;
    const { next, news, left } = combine(before, r);
    const warning = keep(next);
    return { text: restoredText(r, news, true, left) + warning, news: news.length > 0, undo: () => keep(takeBack(everything(), before, next)) };
  }
</script>

<div class="tools">
  {#snippet tool(id: Tool, state: Partial<State> | undefined, children: Snippet)}
    <ToolRow {id} {state} bind:open={open[id]} onchoose={(now) => onchoose(id, now)} {children} />
  {/snippet}
  {#snippet guided()}<Guide known={{ entries, crowded, unsure, mobile, plan, watches, found, wifi: keptCheck }} {busy} ongo={follow} />{/snippet}
  {#snippet tests()}
    {#if unsaved}<p class="fine">{unsaved}</p>{/if}
    <History {entries} {crowded} {unsure} {mobile} {current} onchange={setHistory} backup={() => toBackup(everything())} onrestore={(text) => addBackup(text) ?? { text: restoredText(null, []), news: false }} {onpick} />
  {/snippet}
  {#snippet times()}<Insights {entries} {crowded} {unsure} {mobile} {plan} {watches} {found} />{/snippet}
  {#snippet wifi()}<WifiCheck {entries} {crowded} {unsure} {mobile} {plan} {busy} {message} run={check} {allowed} {stop} keep={keepCheck} report={reports.wifi} />{/snippet}
  {#snippet walk()}<WifiWalk bind:incoming={signal} {names} {testing} oncheck={() => go("wifi")} report={reports.walk} show={() => show("walk")} />{/snippet}
  {#snippet device()}<DeviceCheck bind:incoming={other} {entries} {crowded} {unsure} {mobile} {busy} {message} run={check} {allowed} {stop} report={reports.device} show={() => show("device")} />{/snippet}
  {#snippet lasts()}<Lasts last={entries[0]?.result} {busy} {borrow} {stop} report={reports.lasts} />{/snippet}
  {#snippet monitor()}<Monitor {watches} {found} onchange={setWatches} {testing} report={reports.monitor} />{/snippet}
  {#snippet finder()}<Finder {found} onchange={setFound} />{/snippet}
  {#snippet lookAfter()}<Homes bind:incoming={home} {testing} report={reports.homes} show={() => show("homes")} />{/snippet}
  {#snippet repeated()}<Repeat recent={entries} {crowded} {mobile} {plan} running={testing} blocked={testing} run={again} bind:stopped={heldBack} bind:active={repeating} report={reports.repeat} />{/snippet}
  {#snippet move()}<Move bind:incoming={code} any={entries.length > 0 || watches.length > 0 || found !== null} {testing} backup={() => toBackup(everything())} look={lookAt} add={addBackup} report={reports.move} show={() => show("move")} />{/snippet}
  {#snippet help()}<Help {onwatched} report={reports.help} />{/snippet}
  <div class="group" role="group" aria-labelledby="group-find">
    <p id="group-find">Find the problem</p>
    <div class="cards">
      {@render tool("guide", { news: "Not sure where to start? Pick what bothers you" }, guided)}
      {@render tool("wifi", states.wifi, wifi)}
      {@render tool("walk", states.walk, walk)}
      {@render tool("device", states.device, device)}
      {#if site.longTest}{@render tool("lasts", states.lasts, lasts)}{/if}
      {@render tool("help", states.help, help)}
    </div>
  </div>
  <div class="group" role="group" aria-labelledby="group-watch">
    <p id="group-watch">Keep watch</p>
    <div class="cards">
      {@render tool("monitor", states.monitor, monitor)}
      {@render tool("finder", { news: finderNews(found) }, finder)}
      {#if site.homes}{@render tool("homes", states.homes, lookAfter)}{/if}
      {@render tool("repeat", states.repeat, repeated)}
    </div>
  </div>
  <div class="group" role="group" aria-labelledby="group-tests">
    <p id="group-tests">Look back</p>
    <div class="cards">
      {@render tool("history", { news: historyNews(entries) }, tests)}
      {#if entries.length > 0 || found}{@render tool("times", { news: timesNews(atHome(entries, mobile), crowded, unsure) }, times)}{/if}
      {@render tool("move", states.move, move)}
    </div>
  </div>
</div>

<style>
  .tools { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.75rem; }
  .group > p { margin-bottom: 0.625rem; font-size: 0.875rem; font-weight: 600; color: var(--ink-2); }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr)); gap: 0.625rem; }
  .fine { font-size: 0.875rem; color: var(--ink-2); }
</style>
