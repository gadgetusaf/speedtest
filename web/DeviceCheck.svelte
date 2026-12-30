<script lang="ts">
  import { tick } from "svelte";
  import type { Crowded } from "./crowded.ts";
  import { type Device, deviceVerdict, EACH, fromHash, isFresh, nameOf, toHash } from "./device.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import { type Entry, MAX_NAME, tidyName } from "./record.ts";
  import type { State } from "./tools.ts";

  interface Props {
    /** The other device's speeds from the address; null if they were damaged. */
    incoming: Device | null | undefined;
    entries: Entry[];
    crowded: Crowded;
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
  let { incoming = $bindable(), entries, crowded, busy, message, run, allowed, stop, report, show }: Props = $props();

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
  const verdict = $derived(done && kept.other ? deviceVerdict(kept.other, mine.map((e) => e.result), busyServer) : null);
  const link = $derived.by(() => {
    if (!done || kept.other || busyServer) return "";
    const d = { at: Math.max(...mine.map((e) => e.at)), name: kept.name, tests: mine.map((e) => e.result) };
    const page = location.origin + location.pathname;
    // A long name in another script may not fit a small code.
    return qr(page + toHash(d)) ? page + toHash(d) : page + toHash({ ...d, name: "" });
  });
  const dots = $derived(link ? qr(link) : null);

  async function measure() {
    if (kept.other && !isFresh(kept.other, Date.now())) return void old();
    if (!(await allowed(EACH)) || busy || step) return;
    said = "";
    set({ tests: [] });
    for (step = 1; step <= EACH; step++) {
      const e = await run(kept.name);
      if (!e) {
        said = message;
        break;
      }
      set({ tests: [...kept.tests, e.at] });
    }
    step = 0;
    await tick();
    box?.scrollIntoView({ block: "center" });
  }
  function old() {
    set({ other: null, tests: [] });
    said = "That link is over an hour old, and the network may have changed since. Start again on the slow device.";
  }
  async function restart() {
    said = "";
    set({ other: null, tests: [] });
    await tick(); // the button just pressed disappears
    box?.focus({ preventScroll: true });
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      copied = "Copied.";
    } catch {
      copied = "Couldn't copy.";
    }
  }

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

<div bind:this={box} tabindex="-1">
  {#if kept.other}
    <p>Compare this device with {kept.other.name ? `“${nameOf(kept.other)}”` : nameOf(kept.other)}. Hold it in the same spot, on the same Wi-Fi.</p>
  {:else}
    <p class="note">Is one device slow, or everything here? Test the slow device {EACH} times, then scan its code with another device in the same spot and test there.</p>
    <label>Name of this device <input value={kept.name} maxlength={MAX_NAME} placeholder="Laptop" autocomplete="off" disabled={step > 0} onchange={(e) => set({ name: tidyName(e.currentTarget.value) })} /></label>
  {/if}
  <div class="row">
    <!-- One button for both, so that it keeps the focus. -->
    <button class="quiet" disabled={!step && busy} onclick={() => (step ? stop() : measure())}>{step ? "Stop" : done ? "Test this device again" : "Test this device"}</button>
    <span class="note">{step ? `Testing, ${step} of ${EACH}. Leave it where it is.` : ""}</span>
  </div>
  <div role="status">
    {#if said}<p>{said}</p>{/if}
    {#if verdict}
      <div class="verdict">
        <h3>{verdict.headline}</h3>
        {#each verdict.notes as n (n)}<p>{n}</p>{/each}
      </div>
    {:else if done && busyServer && !kept.other}<p>Other people's tests ran during some of yours, which can slow them. Test again in a few minutes.</p>
    {:else if link}<p>Now scan this with another device in the same spot, within an hour:</p>{/if}
  </div>
  {#if link}
    {#if dots}<Qr {dots} label="QR code that opens this page on another device with these speeds" />{/if}
    <div class="row"><button class="quiet" onclick={copy}>Copy the link</button><span class="note" role="status">{copied}</span></div>
    <p class="note">The link holds only these speeds, the time and the name. Our server never gets them.</p>
  {/if}
  {#if !step && (kept.other || kept.tests.length)}<div class="row"><button class="quiet" onclick={restart}>Start again</button></div>{/if}
</div>

<style>
  div:focus { outline: none; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  h3 { margin: 0 0 0.25rem; font-size: 1rem; font-weight: 600; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  label { display: grid; gap: 0.4rem; max-width: 16rem; margin-top: 0.75rem; }
  input { min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; margin-block: 0.75rem; }
  .verdict { max-width: 46rem; margin-bottom: 1rem; padding: 1rem; background: var(--surface); border-radius: 0.75rem; }
  .verdict p + p { margin-top: 0.5rem; }
</style>
