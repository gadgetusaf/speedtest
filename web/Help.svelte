<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { diagnose } from "./diagnose.ts";
  import Diagnosis from "./Diagnosis.svelte";
  import { ms, speed } from "./format.ts";
  import Gauge from "./Gauge.svelte";
  import { add, ENDED, fromMsg, helpVerdict, type Kept, loadKept, type Msg, PLACES, saveKept, type Seen, STEP_NAMES, stepOf, type StepName, toLink } from "./help.ts";
  import { LIFE, Line, type Link, newMe, stayAwake } from "./helpline.ts";
  import { newCode, readCode, showCode } from "./move.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import type { State } from "./tools.ts";

  interface Props {
    /** This person typed a helper's code, to be helped. */
    onwatched: (code: string) => void;
    report: (s: State) => void;
  }
  let { onwatched, report }: Props = $props();

  let kept = $state.raw<Kept | null>(null);
  let link = $state<Link>("connecting");
  /** Theirs: never saved, and gone with this page. */
  let seen = $state.raw<Seen[]>([]);
  let live = $state.raw<(Msg & { t: "live" }) | null>(null);
  let failed = $state(false);
  let typing = $state(false);
  let typed = $state("");
  let message = $state("");
  let showLink = $state(false);
  let box = $state<HTMLElement>();
  let line: Line | null = null;
  const works = typeof crypto.subtle === "object";

  const address = $derived(kept ? toLink(location.origin + location.pathname, kept.code) : "");
  const dots = $derived(kept ? qr(address) : null);
  const until = $derived(kept ? new Date(kept.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
  /** They have been here. */
  const met = $derived(kept !== null && kept.peer !== null);
  const pending = $derived(kept?.step && kept.n > kept.did ? kept.step : null);
  const last = $derived(seen.at(-1));
  const meaning = $derived(last && diagnose(last.entry.result));
  const found = $derived(helpVerdict(seen));
  const PHASES = { ping: "Measuring their ping…", download: "Testing their download…", upload: "Testing their upload…" };
  const news = $derived(
    !kept ? message
    : link === "connecting" ? "Connecting…"
    : link === "waiting" ? "Waiting for the other person to open the link and agree."
    : link === "away" ? "The other person's connection was lost. This goes on when they're back."
    : link === "lost" ? "Your connection was lost. Trying again…"
    : live ? PHASES[live.phase]
    : pending ? `Asked: “${stepOf(pending).pick}”. Waiting for them to press the button.${failed ? " The last test didn't finish." : ""}`
    : failed ? "Their test didn't finish."
    : kept.step ? "They did that. Pick the next step."
    : "Connected. You see each test they run. Pick the first step.",
  );
  const gauge = $derived(
    live ? { label: { ping: "Ping", download: "Download", upload: "Upload" }[live.phase], value: live.phase === "ping" ? ms(live.value) : speed(live.value), unit: live.phase === "ping" ? "ms" : "Mbps" }
    : last ? { label: "Last download", value: speed(last.entry.result.download), unit: "Mbps" }
    : { label: "No test yet", value: "–", unit: "Mbps" },
  );
  const ring = $derived(live ? { download: live.phase === "download" ? live.value : 0, upload: live.phase === "upload" ? live.value : 0 } : last ? last.entry.result : { download: 0, upload: 0 });

  function set(change: Partial<Kept>) {
    if (!kept) return;
    kept = { ...kept, ...change };
    saveKept("helper", kept);
  }
  // The button just pressed disappears, so move focus rather than lose it, but not from elsewhere on the page.
  async function focus() {
    const here = document.activeElement;
    const ours = !here || here === document.body || !!box?.closest("details")?.contains(here);
    await tick();
    if (ours) (box?.querySelector<HTMLElement>("input") ?? box)?.focus({ preventScroll: true });
  }

  function begin(k: Kept) {
    kept = k;
    saveKept("helper", k);
    link = "connecting";
    message = "";
    showLink = false;
    const mine = (line = new Line({
      role: "helper", code: k.code, me: k, peer: k.peer, until: k.until,
      onlink: (l) => { link = l; if (l !== "connected") live = null; },
      onend: (why) => {
        if (line !== mine) return;
        const [done, early] = [kept?.step === "done", why === "stopped" && !kept?.peer];
        line = null;
        kept = null;
        live = null;
        saveKept("helper", null);
        message = done ? "All done. You don't see their tests any more." : early ? "Canceled. That code doesn't work any more." : ENDED.helper[why];
        void focus();
      },
      onpeer: (peer) => set({ peer }),
      greet: () => (kept?.step && pending ? [{ t: "step", n: kept.n, step: kept.step }] : []),
      hear,
    }));
    void mine.start();
  }
  function start() {
    seen = [];
    failed = false;
    begin({ code: newCode(), ...newMe(), peer: null, until: Date.now() + LIFE, n: 0, step: null, did: 0, place: "here", vpnOff: false, paused: false, tests: [] });
    void focus();
  }
  function hear(m: Msg) {
    if (m.t === "live") { live = m; failed = false; }
    else if (m.t === "still") { live = null; failed = m.failed; }
    else if (m.t === "result") { seen = add(seen, fromMsg(m)); live = null; failed = false; }
    else if (m.t === "did" && kept && m.n === kept.n) set({ did: m.n });
  }
  function ask(step: StepName) {
    if (!kept) return;
    failed = false;
    set({ n: kept.n + 1, step });
    line?.send({ t: "step", n: kept.n, step });
    const mine = line;
    if (step === "done") setTimeout(() => mine?.stop(), 3000); // their page normally ends it at once
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      message = "Link copied.";
    } catch {
      // Browsers only allow copying on secure (https) pages.
      showLink = true;
      message = "Copy the link below.";
    }
  }
  function enter() {
    const code = readCode(typed);
    if (!code) return void (message = "That isn't a whole code. It has 16 letters and numbers.");
    typed = message = "";
    typing = false;
    onwatched(code);
  }

  // Phones drop pages from memory while people write a message.
  const before = works ? loadKept("helper", Date.now(), LIFE) : null;
  if (before) begin(before);
  $effect(() => {
    if (kept === null) return;
    return stayAwake();
  });
  $effect(() => report({
    on: !kept ? "" : met ? "Watching" : "Waiting",
    news: kept ? news : message || "See their tests live while you talk, and say what to try",
    say: news,
  }));
  onDestroy(() => line?.leave());

  const conditions = (s: Seen) => [s.vpnOff && "VPN off", s.paused && "other downloads paused", s.crowded && "other tests ran on this server, so it may read low"].filter(Boolean).join(", ");
</script>

<div bind:this={box} tabindex="-1">
  {#if !works}
    <p class="note">This needs the site's secure address, starting with https://.</p>
  {:else if !kept}
    <p class="note">
      For when you're on the phone with someone whose internet is slow. They open your link and agree. Then you see their speed tests live and pick what they should try. You can't do anything on their device.
    </p>
    {#if typing}
      <form onsubmit={(e) => { e.preventDefault(); enter(); }}>
        <label>Code from the person who helps you <input bind:value={typed} placeholder="ABCD-EFGH-JKMN-PQRS" maxlength="40" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" /></label>
        <div class="row"><button class="quiet" type="submit">Go on</button><button class="quiet" type="button" onclick={() => { typing = false; message = ""; void focus(); }}>Cancel</button></div>
      </form>
    {:else}
      <div class="row">
        <button class="quiet" onclick={start}>Help someone now</button>
        <button class="quiet" onclick={() => { typing = true; message = ""; void focus(); }}>I got a code</button>
      </div>
    {/if}
  {:else if !met}
    <p>Send this link to the person you help, let them scan the picture, or read them the code. They type it under “Help someone”, “I got a code”.</p>
    <p class="code">{showCode(kept.code)}</p>
    <div class="row"><button class="quiet" onclick={copy}>Copy link</button><button class="quiet" onclick={() => line?.stop()}>Cancel</button></div>
    {#if message}<p class="note" role="status">{message}</p>{/if}
    {#if showLink}<input class="link" readonly value={address} aria-label="Link for the person you help" onfocus={(e) => e.currentTarget.select()} />{/if}
    {#if dots}<Qr {dots} label="QR code that opens this page with the code above" />{/if}
    <p class="note">It works for one person, until {until}. Send it only to the person you talk to. You can leave this page to send it, then come back.</p>
  {:else}
    <div class="row"><button class="quiet" onclick={() => line?.stop()}>Stop watching</button><span class="note">Until {until} at the latest.</span></div>
  {/if}
  <p role="status" class={{ now: met }}>{news}</p>
  {#if met || seen.length}
    <div class="cols">
      <div><Gauge {...ring} {...gauge} /></div>
      {#if met}<div>
        <h3 id="help-steps">Ask them to…</h3>
        <ul class="steps" aria-labelledby="help-steps">
          {#each STEP_NAMES as s (s)}
            <li><button class="quiet" disabled={link !== "connected" || pending === "done" || (live !== null && s !== "done")} aria-pressed={pending === s} onclick={() => ask(s)}>{stepOf(s).pick}</button></li>
          {/each}
        </ul>
      </div>{/if}
    </div>
    <h3>Wi-Fi or provider?</h3>
    {#if found.verdict}
      <div class="verdict" role="status">
        <b>{found.verdict.headline}</b>
        {#each found.verdict.notes as n (n)}<p>{n}</p>{/each}
        <p class="note">Here, “you” is the person you help.</p>
      </div>
    {:else}<p class="note">{found.need}</p>{/if}
    {#if meaning}
      <h3>Their tests, newest first</h3>
      <ol class="tests">
        {#each [...seen].reverse() as s (s.entry.at)}
          <li>
            <b>{PLACES[s.place]}</b>{#if conditions(s)}<span class="note"> ({conditions(s)})</span>{/if}
            <span class="numbers">Download {speed(s.entry.result.download)} Mbps, upload {speed(s.entry.result.upload)} Mbps, ping {ms(s.entry.result.ping.median)} ms</span>
          </li>
        {/each}
      </ol>
      <p class="note">These aren't saved here. They're gone when you close this page.</p>
      <h3>What their last test means</h3>
      <p>{meaning.headline}</p>
      <details class="more"><summary>More about it</summary><Diagnosis {...meaning} /></details>
    {/if}
  {/if}
</div>

<style>
  div:focus { outline: none; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  h3 { margin: 1.25rem 0 0.4rem; font-size: 1rem; font-weight: 600; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  [role="status"] { min-height: 1.5em; }
  .now { font-weight: 600; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .code { margin-block: 0.5rem; font: 600 1.25rem ui-monospace, monospace; letter-spacing: 0.02em; }
  label { display: grid; gap: 0.4rem; max-width: 20rem; }
  input { min-width: 0; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: 1rem ui-monospace, monospace; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .link { width: 100%; max-width: 32rem; }
  .cols { display: grid; gap: 0.5rem 3rem; margin-top: 0.75rem; }
  .cols h3 { margin-top: 0; }
  ul, ol { margin: 0; padding: 0; list-style: none; }
  .steps { display: grid; gap: 0.5rem; max-width: 24rem; }
  .steps button { width: 100%; text-align: left; }
  .steps [aria-pressed="true"] { border-color: var(--ink); font-weight: 600; }
  .verdict { max-width: 46rem; padding: 1rem; background: var(--surface); border-radius: 0.75rem; overflow-wrap: anywhere; }
  .verdict p { margin-top: 0.5rem; }
  .tests { max-width: 46rem; margin-bottom: 0.5rem; }
  .tests li { padding-block: 0.6rem; border-top: 1px solid var(--grid); }
  .numbers { display: block; font-variant-numeric: tabular-nums; }
  .more { margin-top: 0.5rem; }
  .more summary { cursor: pointer; padding-block: 0.4rem; font-size: 0.875rem; color: var(--ink-2); }
  @media (min-width: 56rem) { .cols { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
</style>
