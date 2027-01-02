<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { diagnose } from "./diagnose.ts";
  import Diagnosis from "./Diagnosis.svelte";
  import { ms, speed } from "./format.ts";
  import Gauge from "./Gauge.svelte";
  import { add, ENDED, fromMsg, helpVerdict, type Kept, loadKept, type Msg, nextStep, PLACES, readTyped, saveKept, type Seen, STEP_NAMES, stepOf, type StepName, toLink } from "./help.ts";
  import { LIFE, Line, type Link, newMe, stayAwake } from "./helpline.ts";
  import { newCode, showCode } from "./move.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import type { State } from "./tools.ts";
  import Words from "./Words.svelte";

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
  /** What is wrong with the code that was typed. */
  let wrong = $state("");
  let showLink = $state(false);
  let box = $state<HTMLElement>();
  let line: Line | null = null;
  const works = typeof crypto.subtle === "object";
  const canShare = typeof navigator.share === "function";

  const address = $derived(kept ? toLink(location.origin + location.pathname, kept.code) : "");
  const dots = $derived(kept ? qr(address) : null);
  const until = $derived(kept ? new Date(kept.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
  /** They have been here. */
  const met = $derived(kept !== null && kept.peer !== null);
  const pending = $derived(kept?.step && kept.n > kept.did ? kept.step : null);
  const last = $derived(seen.at(-1));
  const meaning = $derived(last && diagnose(last.entry.result, undefined, last.mobile ? "mobile" : last.place === "cable" ? "cable" : null, { doubtful: last.crowded || last.hidden || last.shared }));
  const found = $derived(helpVerdict(seen));
  /** The step to point out, while there is one to pick. */
  const next = $derived(kept && link === "connected" && !pending && !live ? nextStep(seen, kept.step) : null);
  const PHASES = { ping: "Measuring their ping…", download: "Testing their download…", upload: "Testing their upload…" };
  const news = $derived(
    !kept ? message
    : link === "connecting" ? "Connecting…"
    : link === "waiting" ? "Waiting for the other person to open the link and agree."
    : link === "away" ? "The other person's connection was lost. This goes on when they're back."
    : link === "lost" ? "Your connection was lost. Trying again…"
    : live ? PHASES[live.phase]
    : pending === "done" ? "Ending…"
    : pending ? `Asked: “${stepOf(pending).pick}”. Waiting for them to press the button.${failed ? " The last test didn't finish." : ""}`
    : failed ? "Their test didn't finish."
    : found.verdict ? "There is an answer below. Go on, or finish with “All done, thank you”."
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

  function begin(k: Kept, back = false) {
    kept = k;
    saveKept("helper", k);
    link = "connecting";
    message = "";
    showLink = false;
    const mine = (line = new Line({
      role: "helper", code: k.code, me: k, peer: k.peer, back, until: k.until,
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
      onpeer: (peer) => {
        set({ peer });
        void focus(); // the buttons for the link go away
      },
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
  /** For `aria-disabled`, as a button that is really off loses the keyboard's place. */
  const off = (s: StepName) => link !== "connected" || pending === "done" || (live !== null && s !== "done");
  function ask(step: StepName) {
    if (!kept) return;
    failed = false;
    set({ n: kept.n + 1, step });
    line?.send({ t: "step", n: kept.n, step });
    const mine = line;
    if (step === "done") setTimeout(() => mine?.stop(), 3000); // their page normally ends it at once
  }
  async function share() {
    message = "";
    try {
      await navigator.share({ title: "Help with your internet", text: "Open this while we talk, so that I can see your speed tests.", url: address });
    } catch (e) {
      if ((e as Error).name === "AbortError") return; // they changed their mind
      showLink = true;
      message = "Copy the link below.";
    }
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
    const code = readTyped(typed);
    if (!code) {
      wrong = "That isn't a whole code. It has 16 letters and numbers.";
      return void box?.querySelector("input")?.focus();
    }
    typed = message = wrong = "";
    typing = false;
    onwatched(code);
  }

  // Phones drop pages from memory while people write a message.
  const before = works ? loadKept("helper", Date.now(), LIFE) : null;
  if (before) begin(before, true);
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

  const conditions = (s: Seen) => [s.vpnOff && "VPN off", s.paused && "other downloads paused", s.crowded && "other tests ran on this server, so it may read low", s.hidden && "their page was in the background, so it may read low", s.shared && "all on one connection, so it may read low", s.mobile && "on mobile data"].filter(Boolean).join(", ");
</script>

<div bind:this={box} tabindex="-1">
  {#if !works}
    <p class="note">This needs the site's secure address, starting with https://.</p>
  {:else}
    <!-- First, so that a phone shows it above the picture and the steps. -->
    <p role="status" class={{ now: kept !== null }}>{#if kept}<i class={{ on: link === "connected" }}></i>{/if}<span><Words text={news} /></span></p>
  {/if}
  {#if works && !kept}
    <p class="note">For a call with someone whose internet is slow. They open your link and agree. Then you see their speed tests live and pick what they try next. You can't do anything on their device.</p>
    {#if typing}
      <form onsubmit={(e) => { e.preventDefault(); enter(); }}>
        <label>Code from the person who helps you <input bind:value={typed} placeholder="ABCD-EFGH-JKMN-PQRS" maxlength="300" aria-invalid={!!wrong} aria-describedby="help-wrong" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" /></label>
        <p id="help-wrong" class="wrong" role="alert"><Words text={wrong} /></p>
        <div class="row"><button class="main" type="submit">Go on</button><button class="quiet" type="button" onclick={() => { typing = false; wrong = ""; void focus(); }}>Cancel</button></div>
      </form>
    {:else}
      <div class="row">
        <button class="main" onclick={start}>Help someone now</button>
        <button class="quiet" onclick={() => { typing = true; message = wrong = ""; void focus(); }}>I got a code</button>
      </div>
    {/if}
  {:else if kept && !met}
    <div class="ways">
      <div>
        <h3>Send them the link</h3>
        <div class="row">
          {#if canShare}<button class="main" onclick={share}>Send link…</button>{/if}
          <button class={canShare ? "quiet" : "main"} onclick={copy}>Copy link</button>
          <button class="quiet" onclick={() => line?.stop()}>Cancel</button>
        </div>
        <p class="note" role="status"><Words text={message} /></p>
        {#if showLink}<input class="link" readonly value={address} aria-label="Link for the person you help" onfocus={(e) => e.currentTarget.select()} />{/if}
        <p class="note">Only to the person you talk to. You can leave this page to send it, then come back.</p>
        <h3>Or read them the code</h3>
        <p class="code">{showCode(kept.code)}</p>
        <p class="note">They open {location.host}, then Tools, then “Help someone”, then “I got a code”.</p>
      </div>
      {#if dots}<div>
        <h3>Or let them scan this</h3>
        <Qr {dots} label="QR code that opens this page with the code" />
      </div>{/if}
    </div>
    <p class="note">It works for one person, until {until}.</p>
  {:else if kept}
    <div class="row"><button class="quiet" onclick={() => line?.stop()}>Stop watching</button><span class="note">Until {until} at the latest.</span></div>
    {#if link === "away"}<p class="note">If they closed the page, this code won't let them back in. Then stop, and send them a new one.</p>{/if}
  {/if}
  {#if met || seen.length}
    <div class="cols">
      <div><Gauge {...ring} {...gauge} /></div>
      {#if met}<div>
        <h3 id="help-steps">Ask them to…</h3>
        <ul class="steps" aria-labelledby="help-steps">
          {#each STEP_NAMES as s (s)}
            <li><button class={["quiet", { next: next === s }]} aria-disabled={off(s)} aria-pressed={pending === s} aria-describedby={next === s ? "help-next" : undefined} onclick={() => { if (!off(s)) ask(s); }}>{stepOf(s).pick}</button>{#if next === s}<span id="help-next" class="note">A good next step</span>{/if}</li>
          {/each}
        </ul>
      </div>{/if}
    </div>
    <h3>Wi-Fi or provider?</h3>
    <!-- Always here, so that screen readers hear what appears in it. -->
    <div role="status">{#if found.verdict}
      <div class="verdict">
        <h3><Words text={found.verdict.headline} /></h3>
        {#each found.verdict.notes as n (n)}<p>{n}</p>{/each}
        <p class="note">Here, “you” is the person you help.</p>
      </div>
    {/if}</div>
    {#if !found.verdict}<p class="note"><Words text={found.need} /></p>{/if}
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
      <p><Words text={meaning.headline} /></p>
      <details class="more"><summary>More about it</summary><Diagnosis {...meaning} /></details>
    {/if}
  {/if}
</div>

<style>
  div:focus { outline: none; }
  p { max-width: 46rem; overflow-wrap: anywhere; }
  h3 { margin: 1.25rem 0 0.4rem; font-size: 1rem; font-weight: 600; }
  .note, label { font-size: 0.875rem; color: var(--ink-2); }
  .now { display: flex; gap: 0.6rem; min-height: 1.5em; margin-bottom: 0.75rem; font-weight: 600; }
  .now span { min-width: 0; }
  i { flex: none; width: 0.6rem; height: 0.6rem; margin-top: 0.45em; border: 2px solid var(--ink-2); border-radius: 50%; }
  i.on { background: var(--good); border-color: var(--good); }
  .wrong { margin-top: 0.4rem; font-size: 0.875rem; }
  .main {
    min-height: 2.75rem; padding: 0.5rem 1.25rem; border: 0; border-radius: 0.5rem; font: inherit; font-weight: 600; cursor: pointer;
    color: var(--accent-ink); background: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-edge);
  }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .ways { display: grid; gap: 0 3rem; margin-bottom: 0.75rem; }
  .ways > div { min-width: 0; }
  .ways h3 { margin-top: 0.75rem; }
  .code { margin-block: 0.25rem; font: 600 1.375rem ui-monospace, monospace; letter-spacing: 0.02em; }
  label { display: grid; gap: 0.4rem; max-width: 20rem; }
  input { min-width: 0; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: 1rem ui-monospace, monospace; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  [aria-invalid="true"] { border-color: var(--poor); }
  .link { width: 100%; max-width: 32rem; margin-bottom: 0.5rem; }
  .cols { display: grid; gap: 0.5rem 3rem; margin-top: 0.75rem; }
  .cols h3 { margin-top: 0; }
  ul, ol { margin: 0; padding: 0; list-style: none; }
  .steps { display: grid; gap: 0.5rem; max-width: 24rem; }
  .steps button { width: 100%; text-align: left; }
  .steps .next { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .steps .note { display: block; margin-top: 0.15rem; padding-left: 1rem; }
  .steps [aria-pressed="true"] { border-color: var(--ink); font-weight: 600; }
  .tests { max-width: 46rem; margin-bottom: 0.5rem; }
  .tests li { padding-block: 0.6rem; border-top: 1px solid var(--grid); }
  .numbers { display: block; font-variant-numeric: tabular-nums; }
  .more { margin-top: 0.5rem; }
  .more summary { cursor: pointer; padding-block: 0.4rem; font-size: 0.875rem; color: var(--ink-2); }
  @media (min-width: 40rem) { .ways { grid-template-columns: minmax(0, 1fr) auto; } }
  @media (min-width: 56rem) { .cols { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
</style>
