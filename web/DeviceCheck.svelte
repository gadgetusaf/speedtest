<script lang="ts">
  import { onMount, tick } from "svelte";
  import { median } from "../engine/stats.ts";
  import { keepAwake } from "./awake.ts";
  import { type Crowded, SURE, type Unsure } from "./crowded.ts";
  import { type Device, deviceVerdict, EACH, fromHash, isFresh, nameOf, toHash } from "./device.ts";
  import { least } from "./limit.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import { type Entry, MAX_NAME, tidyName } from "./record.ts";
  import type { State } from "./tools.ts";
  import { held, once } from "./twice.ts";
  import Words from "./Words.svelte";
  import { doubtOf } from "./wifi.ts";

  interface Props {
    /** The other device's speeds from the address; null if they were damaged. */
    incoming: Device | null | undefined;
    entries: Entry[];
    crowded: Crowded;
    unsure?: Unsure;
    mobile?: Crowded;
    /** Another test is running or being repeated. */
    busy: boolean;
    /** Why the last test didn't finish, if it didn't. */
    message: string;
    run: (name: string) => Promise<Entry | null>;
    /** Asks first if this many tests would pass a data limit. */
    allowed: (tests: number) => Promise<boolean>;
    stop: () => void;
    report: (s: State) => void;
    /** Opens this tool, as it needs an answer. */
    show: () => void;
  }
  let { incoming = $bindable(), entries, crowded, unsure = SURE, mobile, busy, message, run, allowed, stop, report, show }: Props = $props();

  // Phones drop pages from memory, and a reload would lose what the link brought.
  const KEY = "speedtest.device-check";
  interface Kept { name: string; tests: number[]; other: Device | null }
  function read(): Kept {
    try {
      const k = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as { name?: unknown; tests?: unknown; other?: unknown } | null;
      return {
        name: typeof k?.name === "string" ? tidyName(k.name) : "",
        tests: Array.isArray(k?.tests) ? k.tests.filter((t) => typeof t === "number").slice(0, EACH) : [],
        other: typeof k?.other === "string" ? (fromHash(k.other) ?? null) : null,
      };
    } catch {
      return { name: "", tests: [], other: null };
    }
  }
  let kept = $state.raw(read());
  let step = $state(0); // the test that is running, from 1
  let said = $state("");
  let box = $state<HTMLDivElement>();
  let copied = $state("");
  let showLink = $state(false);
  let named = $state<HTMLInputElement>();

  function set(change: Partial<Kept>) {
    kept = { ...kept, ...change };
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ ...kept, other: kept.other && toHash(kept.other) }));
    } catch {
      // It still works until the page is closed.
    }
  }
  // Looked up each time, so a deleted test stops counting.
  const mine = $derived(kept.tests.flatMap((at) => entries.find((e) => e.at === at) ?? []));
  const done = $derived(!step && mine.length >= EACH);
  const busyServer = $derived(mine.some((e) => crowded.has(e.at)));
  const doubt = $derived(doubtOf(kept.tests, unsure, mobile));
  const verdict = $derived(done && kept.other ? deviceVerdict(kept.other, mine.map((e) => e.result), busyServer, doubt) : null);
  const link = $derived.by(() => {
    if (!done || kept.other || busyServer || doubt.hidden || doubt.mobile) return "";
    const d = { at: Math.max(...mine.map((e) => e.at)), name: kept.name, tests: mine.map((e) => e.result) };
    const page = location.origin + location.pathname;
    // A long name in another script may not fit a small code.
    return qr(page + toHash(d)) ? page + toHash(d) : page + toHash({ ...d, name: "" });
  });
  const usual = (key: "download" | "upload") => least(median(mine.map((e) => e.result[key])), key);
  const dots = $derived(link ? qr(link) : null);

  async function measure() {
    if (kept.other && !isFresh(kept.other, Date.now())) return void old();
    if (!(await allowed(EACH)) || busy || step) return;
    said = copied = "";
    showLink = false;
    // Tapping a button on an iPhone leaves the field focused, so its change may not have been told.
    set({ tests: [], ...(named && { name: tidyName(named.value) }) });
    const rest = keepAwake(() => {}); // two tests take longer than some phones stay on
    for (step = 1; step <= EACH; step++) {
      const e = await run(kept.name);
      if (!e) {
        said = message;
        break;
      }
      set({ tests: [...kept.tests, e.at] });
    }
    rest();
    step = 0;
    await tick();
    box?.scrollIntoView({ block: "center" });
  }
  function old() {
    set({ other: null, tests: [] });
    said = "That link is over an hour old, and the network may have changed since. Start again on the slow device.";
  }
  /** The other device would refuse a code this old. */
  function look(): boolean {
    if (!done || kept.other || isFresh({ at: Math.max(...mine.map((e) => e.at)), name: "", tests: [] }, Date.now())) return false;
    set({ tests: [] });
    copied = "";
    showLink = false;
    return true;
  }
  onMount(() => void look());
  function seen() {
    if (!document.hidden && look()) said = "The tests here are over an hour old, and the network may have changed since. Test this device again.";
  }
  async function restart() {
    said = copied = "";
    showLink = false;
    set({ other: null, tests: [] });
    await tick(); // the button just pressed disappears
    box?.focus({ preventScroll: true });
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      copied = "Copied.";
    } catch {
      // Browsers only allow copying on secure (https) pages.
      showLink = true;
      copied = "Copy the link below.";
    }
  }

  // After a reload, what is still to do here mustn't be hidden in a closed row.
  onMount(() => {
    if (kept.other && isFresh(kept.other, Date.now()) && !verdict) show();
  });
  $effect(() => {
    if (incoming === undefined || step) return; // after the tests under way
    const d = incoming;
    incoming = undefined;
    show();
    void tick().then(() => box?.scrollIntoView({ block: "center" }));
    if (!d) said = "That link is damaged. Scan it again, or start again on the slow device.";
    else if (!isFresh(d, Date.now())) old();
    else {
      said = "";
      set({ other: d, tests: [] });
    }
  });
  $effect(() => report({
    on: step ? "Testing" : "",
    news: step ? `Test ${step} of ${EACH}` : verdict ? verdict.headline : said || (link ? "Now scan the code with another device" : kept.other ? "Now test this device" : "One device is slow? Compare it with another in the same spot"),
    say: verdict ? verdict.headline : said,
  }));
</script>

<svelte:document onvisibilitychange={seen} />

<div bind:this={box} tabindex="-1">
  {#if kept.other}
    <p>Compare this device with {kept.other.name ? `“${nameOf(kept.other)}”` : nameOf(kept.other)}. Hold it in the same spot, on the same Wi-Fi.</p>
  {:else}
    <p class="note">Is one device slow, or everything here? Start on the slow one. Then scan its code with another device in the same spot, and test there too. Each device takes {EACH} tests, about a minute.</p>
    <label>Name of this device <input bind:this={named} value={kept.name} maxlength={MAX_NAME} placeholder="Laptop" autocomplete="off" disabled={step > 0} onchange={(e) => set({ name: tidyName(e.currentTarget.value) })} /></label>
  {/if}
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class={["quiet", { go: !step && !done }]} disabled={!step && busy} onclick={once(() => (step ? stop() : measure()))} onkeydown={held}><Words text={step ? "Stop" : done ? "Test this device again" : "Test this device"} /></button>
    {#if step}<span class="parts" aria-hidden="true">{#each { length: EACH }, i}<i class={{ done: i + 1 < step, at: i + 1 === step }}></i>{/each}</span>{/if}
    <span class="note" role="status"><Words text={step ? `Testing, ${step} of ${EACH}. Leave it where it is.` : ""} /></span>
  </div>
  <div role="status">
    {#if said}<p><Words text={said} /></p>{/if}
    {#if verdict}
      <div class="verdict">
        <h3><Words text={verdict.headline} /></h3>
        {#each verdict.notes as n (n)}<p>{n}</p>{/each}
      </div>
    {:else if done && doubt.mobile && !kept.other}<p>Some of these tests ran on mobile data. Connect to the Wi-Fi and turn mobile data off, then test again.</p>
    {:else if done && busyServer && !kept.other}<p>Other people's tests ran during some of yours, which can slow them. Test again in a few minutes.</p>
    {:else if done && doubt.hidden && !kept.other}<p>This page was in the background for some of the tests, which can slow them. Test again, and keep it open until it's done.</p>
    {:else if link}<p>This device got {usual("download")} Mbps down and {usual("upload")} up.</p><p class="next">Now scan this with another device in the same spot, within an hour:</p>{/if}
  </div>
  {#if link}
    {#if dots}<Qr {dots} label="QR code that opens this page on another device with these speeds" />{/if}
    <div class="row"><button class="quiet" onclick={copy}>Copy the link</button><span class="note" role="status"><Words text={copied} /></span></div>
    {#if showLink}<input class="link" readonly value={link} aria-label="Link for the other device" onfocus={(e) => e.currentTarget.select()} />{/if}
    <p class="note">The link holds only these speeds, the time and the name. Our server never gets them.</p>
  {/if}
  {#if !step && (kept.other || kept.tests.length)}<div class="row"><button class="quiet" onclick={restart}>Start again</button></div>{/if}
</div>

<style>
  div:focus { outline: none; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.4rem; max-width: min(16rem, 100%); margin-top: 0.75rem; }
  input { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .link { width: 100%; max-width: 30rem; margin-bottom: 0.75rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-block: 0.75rem; }
  .next { margin-block: 0.25rem 0.75rem; font-weight: 600; }
  .parts { display: inline-flex; gap: 0.25rem; }
  .parts i { width: 1.75rem; height: 0.375rem; border-radius: 1rem; background: var(--axis); }
  .parts .done { background: var(--accent); }
  .parts .at { background: var(--accent); animation: pulse 1.4s ease-in-out infinite alternate; }
  @keyframes pulse { to { opacity: 0.25; } }
  @media (prefers-reduced-motion: reduce) { .parts .at { animation: none; opacity: 0.5; } }
</style>
