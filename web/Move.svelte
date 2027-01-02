<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { loadHomes } from "./homes.ts";
  import { Gate, LIFE, MoveError, newCode, readTyped, receive, send, showCode, toLink } from "./move.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import { site } from "./site.ts";
  import { hearTests } from "./tabs.ts";
  import type { State } from "./tools.ts";
  import Words from "./Words.svelte";

  interface Props {
    /** A code from the address; null if it was broken. */
    incoming: string | null | undefined;
    /** Is there anything to send? */
    any: boolean;
    /** A speed test is running, and needs the connection. */
    testing: boolean;
    backup: () => string;
    look: (text: string) => { text: string; news: boolean } | null;
    add: (text: string) => { text: string; undo: () => void } | null;
    report: (s: State) => void;
    /** Opens this tool, as it needs an answer. */
    show: () => void;
  }
  let { incoming = $bindable(), any, testing, backup, look, add, report, show }: Props = $props();

  type Step =
    | { at: "start" } | { at: "typing" }
    | { at: "waiting"; code: string; dots: boolean[][] | null; until: string }
    | { at: "sending" } | { at: "getting" }
    | { at: "asking"; data: string; text: string }
    | { at: "added"; undo: () => void };
  let step = $state.raw<Step>({ at: "start" });
  /** Homes stay behind, as whoever has a home's link can delete it. Looked up at each step, as one may have been added. */
  const homes = $derived.by(() => {
    void step;
    try {
      return site.homes && loadHomes(localStorage).length > 0;
    } catch {
      return false;
    }
  });
  let message = $state("");
  let typed = $state("");
  let box = $state<HTMLDivElement>();
  let stop: AbortController | null = null;
  const gate = new Gate();
  // A test in another tab needs the same connections.
  let elsewhere = $state(false);
  const waiting = $derived(step.at === "waiting");
  $effect(() => (waiting ? hearTests((on) => (elsewhere = on)) : undefined));
  const paused = $derived(testing || elsewhere);
  $effect.pre(() => gate.set(paused));

  const TROUBLE = {
    expired: "That code is over 10 minutes old. Make a new one.",
    nothing: "Nothing is waiting under this code. Check it, keep the other device's page open, and make a new code if this one was used before.",
    busy: "Too many tries or transfers right now. Wait a few minutes and try again.",
    blocked: "This site doesn't accept transfers from your network. You can use Back up and Restore a backup instead.",
    lost: "The connection to the other device broke. Nothing was added. Make a new code and try again.",
    unreadable: "What arrived was damaged, so nothing was added. Make a new code and try again.",
  };
  const works = typeof crypto.subtle === "object";
  /** Known beforehand, as finding out later would use up the code. */
  const packs = typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  const trouble = (e: unknown) => (e instanceof MoveError ? TROUBLE[e.why] : "Something went wrong. Nothing was added.");

  // The button just pressed disappears, so move focus rather than lose it, but not from elsewhere on the page.
  async function go(next: Step, say = "") {
    const here = document.activeElement;
    const ours = !here || here === document.body || !!box?.closest("details")?.contains(here);
    step = next;
    message = say;
    if (next.at === "asking") show();
    await tick();
    if (!ours) return;
    (box?.querySelector<HTMLElement>("input") ?? box)?.focus({ preventScroll: true });
    box?.scrollIntoView({ block: "nearest" }); // tests just added push this down, in Safari out of view
  }
  function cancel(say = "") {
    stop?.abort();
    stop = null;
    void go({ at: "start" }, say);
  }

  async function give() {
    const mine = (stop = new AbortController());
    const code = newCode();
    const until = new Date(Date.now() + LIFE).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    void go({ at: "waiting", code, dots: qr(toLink(location.origin + location.pathname, code)), until });
    // Otherwise the screen soon turns off, and the connection with it.
    const awake: { lock: WakeLockSentinel | null } = { lock: null };
    let over = false;
    const hold = async () => {
      const got = (await navigator.wakeLock?.request("screen").catch(() => null)) ?? null;
      if (over) return void got?.release();
      void awake.lock?.release();
      awake.lock = got;
    };
    // Browsers take it back when the page is hidden, as while the person looks at another app.
    const back = () => { if (document.visibilityState === "visible") void hold(); };
    document.addEventListener("visibilitychange", back);
    await hold();
    try {
      mine.signal.throwIfAborted();
      await send(code, backup(), mine.signal, () => void go({ at: "sending" }, "Sending…"), gate);
      cancel("Sent. Finish on the other device. Your tests stay here too.");
    } catch (e) {
      if (!mine.signal.aborted) cancel(trouble(e).replace(" Nothing was added.", ""));
    } finally {
      over = true;
      document.removeEventListener("visibilitychange", back);
      void awake.lock?.release();
    }
  }

  async function get(code: string | null) {
    if (!code) return void (message = "That isn't a whole code. It has 16 letters and numbers.");
    stop?.abort();
    const mine = (stop = new AbortController());
    void go({ at: "getting" }, "Getting it from the other device…");
    try {
      const data = await receive(code, mine.signal);
      const seen = look(data);
      if (!seen) throw new MoveError("unreadable");
      typed = "";
      if (seen.news) void go({ at: "asking", data, text: seen.text });
      else cancel(seen.text);
    } catch (e) {
      if (!mine.signal.aborted) cancel(trouble(e));
    }
  }
  function accept() {
    const done = step.at === "asking" && add(step.data);
    if (done) void go({ at: "added", undo: done.undo }, done.text);
  }
  function undo() {
    if (step.at !== "added") return;
    step.undo();
    void go({ at: "start" }, "Taken back. Everything is as it was.");
  }

  $effect(() => {
    if (incoming === undefined) return;
    const code = incoming;
    incoming = undefined;
    show();
    void tick().then(() => box?.scrollIntoView({ block: "center" }));
    if (!works || !packs) return;
    if (code) void get(code);
    else cancel("That link's code is damaged. Scan it again, or type the code.");
  });
  $effect(() => report({
    on: step.at === "waiting" ? "Waiting" : step.at === "sending" || step.at === "getting" ? "Moving" : "",
    news: step.at === "waiting" ? paused ? "Paused while a test runs" : `For the other device, until ${step.until}` : message || "Copies your tests and results to your phone or another computer",
    say: message,
  }));
  onDestroy(() => stop?.abort());
</script>

{#snippet leftOut()}{#if homes}<p class="note">Your homes aren't included. Open each home's link on the other device.</p>{/if}{/snippet}

<div bind:this={box} tabindex="-1">
  {#if !works}
    <p class="note">This needs the site's secure address, starting with https://. You can use Back up and Restore a backup instead.</p>
  {:else if !packs}
    <p class="note">This browser is too old for this. You can use Back up and Restore a backup instead.</p>
  {:else}
    {#if step.at === "start"}
      <p class="note">
        Copies your tests, names, plan, drop monitor sessions and problem finder results. They stay here too.
        <Words text={any ? "Start on the device that has them." : "There are none on this device yet, so it can only receive."} />
      </p>
      {@render leftOut()}
      <p class="note">They're encrypted in this browser and pass through our server without being kept.</p>
      <div class="row">
        {#if any}<button class="quiet main" onclick={give}>Send from this device</button>{/if}
        <button class="quiet" onclick={() => go({ at: "typing" })}>Receive on this device</button>
      </div>
    {:else if step.at === "waiting"}
      <div class="wait">
        {#if step.dots}
          <div class="qr"><Qr dots={step.dots} label="QR code that opens this page with this code" /></div>
        {/if}
        <div>
          <p>Scan this with the other device, or choose Receive there and type the code:</p>
          <p class="code">{showCode(step.code)}</p>
          {#if paused}<p>Paused while a speed test runs. The code works again when it ends.</p>{/if}
          {@render leftOut()}
          <p class="note">Keep this page open. The code works once, until {step.until}.</p>
          <p class="note">Anyone who has it can get your tests, so use it only for your own device.</p>
          <p class="note">In the installed app on an iPhone, type the code. Scanning opens the browser instead.</p>
        </div>
      </div>
      <div class="row"><button class="quiet" onclick={() => cancel()}>Cancel</button></div>
    {:else if step.at === "typing"}
      <form onsubmit={(e) => { e.preventDefault(); void get(readTyped(typed)); }}>
        <label>Code from the other device <input bind:value={typed} placeholder="ABCD-EFGH-JKMN-PQRS" maxlength="500" enterkeyhint="go" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" /></label>
        <div class="row"><button class="quiet main" type="submit">Get the tests</button><button class="quiet" type="button" onclick={() => cancel()}>Cancel</button></div>
      </form>
    {:else if step.at === "asking"}
      <p>{step.text}</p>
      <p class="note">Add these only if you started this yourself. Nothing that's already here is replaced.</p>
      <div class="row"><button class="quiet main" onclick={accept}>Add to this device</button><button class="quiet" onclick={() => cancel("Nothing was added.")}>Don't add</button></div>
    {:else if step.at === "added"}
      <div class="row"><button class="quiet" onclick={undo}>Undo</button><button class="quiet" onclick={() => cancel()}>Done</button></div>
    {:else}
      <div class="row"><button class="quiet" onclick={() => cancel("Stopped.")}>Cancel</button></div>
    {/if}
  {/if}
  <p role="status"><Words text={message} /></p>
</div>

<style>
  div:focus { outline: none; }
  p { max-width: 46rem; }
  .note, label, [role="status"] { font-size: 0.875rem; color: var(--ink-2); }
  [role="status"] { min-height: 1.5em; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  /* The step that goes on, where another only goes back. */
  .row .main { font-weight: 600; color: var(--accent-ink); background: var(--accent); border-color: var(--accent-edge); }
  .row .main:not(:disabled):hover { background: var(--accent); opacity: 0.88; }
  .wait { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.25rem 1.5rem; }
  .wait > div { flex: 1 1 15rem; min-width: 0; }
  .wait > .qr { flex: none; max-width: 100%; }
  .wait p + p { margin-top: 0.5rem; }
  .wait .code { width: fit-content; max-width: 100%; margin-block: 0.75rem; padding: 0.5rem 0.75rem; font: 600 1.125rem/1.5 ui-monospace, monospace; letter-spacing: 0.02em; border: 1px solid var(--axis); border-radius: 0.5rem; user-select: all; -webkit-user-select: all; }
  form { margin-top: 0.25rem; }
  .note + .note { margin-top: 0.25rem; }
  label { display: grid; gap: 0.4rem; max-width: 20rem; }
  input { min-width: 0; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: 1rem ui-monospace, monospace; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
</style>
