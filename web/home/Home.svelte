<script lang="ts">
  import { LoadError, RefusedError, runSpeedTest, type Phase } from "../../engine/index.ts";
  import Gauge from "../Gauge.svelte";
  import { ms, speed } from "../format.ts";
  import { toHash } from "./back.ts";
  import { about, HomeError, keyFrom, phoneRefusal, testLine, type About } from "./finder.ts";
  import { addRoom, freshLine, loadVisit, oldLine, saveVisit, type Room, type Visit } from "./rooms.ts";
  import { held, once } from "../twice.ts";
  import Words from "../Words.svelte";
  import { howText, judge, short, tooSlow, unsure, verdict, type Seen } from "./verdict.ts";

  const KEY = "speedtest.home-key";
  const DIRECTIONS = ["download", "upload"] as const;
  const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" });
  const kept = <T,>(from: () => T, or: T): T => { try { return from(); } catch { return or; } };

  /** Out of the address at once, so that it isn't in screenshots or the history. The tab
   * keeps it, as phones often load a page again. */
  function takeKey(): string {
    const key = keyFrom(location.hash);
    if (location.hash) history.replaceState(null, "", location.pathname);
    if (key) kept(() => sessionStorage.setItem(KEY, key), undefined);
    return key ?? keyFrom(`#${kept(() => sessionStorage.getItem(KEY), null)}`) ?? "";
  }

  let key = $state(takeKey());
  let visit = $state.raw<Visit>(kept(() => loadVisit(sessionStorage), { rooms: [], line: null }));
  let info = $state.raw<About | null>(null);
  /** Such as "14:20", or "" if it stays open. */
  let closes = $state("");
  let problem = $state("");
  /** Not a problem, as it was asked for. */
  let stopped = $state("");
  let step = $state<Phase | "start" | "wait" | "line" | null>(null);
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let place = $state("");
  let go = $state<HTMLButtonElement>();
  let abort: AbortController | null = null;
  /** The test was stopped because the page went out of sight. */
  let away = false;
  /** Only the latest question to the finder counts: an old one can fail during a test. */
  let looks = 0;

  const base = $derived(`${location.origin}/${key}`);
  const last = $derived(visit.rooms.at(-1));
  const seen = (r: Room, a: About): Seen => ({
    phone: r.phone, line: visit.line, how: a.how, port: a.port, vpn: a.vpn, slow: r.slow,
    crowded: visit.line?.crowded === true, busy: visit.line?.busy === true,
  });
  const now = $derived(last && info ? seen(last, info) : null);
  // On the finder's own computer nothing went over the Wi-Fi.
  const answer = $derived(now && !info?.same ? verdict(now) : null);
  const back = $derived(info?.site && last && visit.line && now && !info.same ? `${info.site}/${toHash({ ...now, line: visit.line, at: last.at })}` : "");
  const fastest = $derived(Math.max(...visit.rooms.map((r) => r.phone.download)));
  /** The best place, if it is ahead by more than two tests in one place can differ. */
  const best = $derived.by(() => {
    const near = visit.rooms.filter((r) => r.phone.download * 1.1 > fastest);
    return visit.rooms.length > 1 && near.length === 1 ? near[0] : undefined;
  });

  /** How far each part of the way is, for the drawing. The status line says it in words. */
  type Leg = "next" | "now" | "done" | "limit" | "none";
  const legs = $derived.by((): { wifi: Leg; line: Leg } => {
    const open: Leg = info && !info.site ? "none" : "next";
    if (step === "line") return { wifi: "done", line: "now" };
    if (step === "wait") return { wifi: "done", line: "next" };
    if (step) return { wifi: "now", line: info?.site && freshLine(visit, Date.now()) ? "done" : open };
    if (!last) return { wifi: "next", line: open };
    return { wifi: answer?.download === "wifi" ? "limit" : "done", line: !visit.line ? open : answer?.download === "line" ? "limit" : "done" };
  });
  const said = (leg: Leg) => ({
    next: "", now: "testing", done: "tested", none: "not tested",
    limit: now && answer && unsure(answer.download, now) ? "likely limit" : "the limit",
  })[leg];

  const status = $derived(
    step === "start" ? "Asking the finder…"
    : step === "ping" ? "Phone to home: measuring ping…"
    : step === "download" ? "Phone to home: testing download…"
    : step === "upload" ? "Phone to home: testing upload…"
    : step === "wait" ? "Waiting for another test at home to finish…"
    : step === "line" ? "Home to internet: the finder is testing its line. That takes up to 30 seconds."
    : stopped ? stopped
    : answer ? answer.headline
    : last && info?.same ? "This is the finder's own computer, so nothing went over your Wi-Fi."
    : last ? `This device gets ${speed(last.phone.download)} Mbps from the finder's computer.`
    : key && !problem ? `Takes about ${info && !info.site ? "half a minute" : "a minute"}. Stay in one place and keep this page open while it runs.` : "",
  );
  const gauge = $derived(
    step === "ping" ? { label: "Ping", value: live.ping ? ms(live.ping) : "–", unit: "ms" }
    : step === "upload" ? { label: "Upload", value: speed(live.upload), unit: "Mbps" }
    : { label: "Download", value: speed(live.download), unit: "Mbps" },
  );

  const say = (e: unknown): string => {
    if (e instanceof RefusedError) return phoneRefusal(e.refusal);
    if (e instanceof HomeError) return e.message;
    if (e instanceof LoadError) return "A part of this page didn't load. Open the finder's link again.";
    return "The test broke off. Stay near the router and try again.";
  };

  /** The time it closes is worked out now, as `left` counts from the answer. */
  function learn(a: About) {
    info = a;
    closes = a.left ? clock(Date.now() + a.left * 1000) : "";
  }

  async function look() {
    if (!key) return;
    const nth = ++looks;
    problem = "";
    try {
      const a = await about(base);
      if (nth === looks) learn(a);
    } catch (e) {
      if (nth === looks) problem = say(e);
    }
  }
  void look();

  /** Takes the key out of the address even during a test, which goes on with the old one. */
  function onhashchange() {
    key = takeKey();
    if (!step) void look();
  }

  /** Browsers slow down or stop a page that isn't on the screen, which would look like slow
   * Wi-Fi. The finder's test of its line goes on without the phone. */
  function onvisibilitychange() {
    if (!document.hidden || !step || step === "wait" || step === "line") return;
    away = true;
    abort?.abort();
  }

  function keep(v: Visit) {
    visit = v;
    kept(() => saveVisit(sessionStorage, v), undefined);
  }

  async function run() {
    if (step) return abort?.abort();
    const mine = (abort = new AbortController());
    const { signal } = mine;
    // The key can change meanwhile.
    const at = base;
    const before = last;
    problem = stopped = "";
    away = false;
    looks++;
    step = "start";
    go?.focus(); // the field for the place goes away
    live = { ping: 0, download: 0, upload: 0 };
    try {
      const a = await about(at, signal);
      learn(a);
      const { pace, site } = a;
      const result = await runSpeedTest({
        server: at, signal,
        leave: true, // so that the finder hears at once when this stops
        onProgress: ({ phase, value }) => { step = phase; live[phase] = value; },
      });
      const phone = { download: result.download, upload: result.upload };
      keep(addRoom(visit, { at: Date.now(), name: place, phone, slow: tooSlow(phone, pace) }));
      place = "";
      if (!site || freshLine(visit, Date.now())) return;
      // A newer one that others slowed still tells something, in case there is no other.
      if (oldLine(visit, Date.now())) keep({ ...visit, line: null });
      step = "line";
      const line = await testLine(at, signal, (waiting) => (step = waiting ? "wait" : "line"));
      keep({ ...visit, line: { ...line, at: Date.now() } });
    } catch (e) {
      if (away) problem = "The test stopped because this page wasn't on the screen any more. Keep it open and the screen on, then try again.";
      else if (!signal.aborted) problem = say(e);
      else stopped = last === before ? "Stopped." : "Stopped. Only the way from this device to the finder was tested.";
    } finally {
      step = null;
      abort = null;
      if (base !== at) void look();
    }
  }
  /** What fills a whole bar. */
  const most = (way: "download" | "upload") => Math.max(last?.phone[way] ?? 0, visit.line?.[way] ?? 0);
</script>

<svelte:window {onhashchange} />
<svelte:document {onvisibilitychange} />

{#snippet bar(name: string, value: number, most: number, kind: "download" | "upload")}
  <div class="bar"><span>{name}</span><b>{speed(value)} <small>Mbps</small></b><span class="track"><i class={kind} style:width="{Math.max(1, (value / most) * 100)}%"></i></span></div>
{/snippet}

{#snippet stop(name: string, d: string)}
  <span class="stop"><svg viewBox="0 0 24 24"><path {d} /></svg>{name}</span>
{/snippet}

{#snippet leg(name: string, state: Leg)}
  <span class={["leg", state]}><span>{name}</span><i></i><span class="said"><Words text={said(state)} /></span></span>
{/snippet}

<!-- What changes how much a test here can tell, so it comes before the first one. -->
{#snippet limits(a: About)}
  {#if a.same}<p>This page is open on the finder's own computer. Open the link on a phone to test your Wi-Fi.</p>{/if}
  {#if !a.site}<p>The finder has no speed test site, so it can't test your internet line. Add the site's address where you start or install it: <code>-site=https://…</code></p>{/if}
  {#if a.how === "wifi"}<p>{howText(a.how, a.port)}</p>{/if}
  {#if a.vpn}<p>The finder's computer uses a VPN, which can slow the test of its line.</p>{/if}
{/snippet}

<main>
  <h1>Test at home</h1>
  <p class="lead">Is your Wi-Fi the limit, or your internet line? This tests both and compares them.</p>

  {#if !key}
    <p class="problem" role="alert">This page needs the finder's link. Run “finder home” on its computer, then scan the code it shows.</p>
  {:else}
    {#if !info?.same}
      <div class="way" aria-hidden="true">
        {@render stop("This device", "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1M11 18h2")}
        {@render leg("Wi-Fi", legs.wifi)}
        {@render stop("Finder", "M4 5h16v11H4zM9 20h6M12 16v4")}
        {@render leg("Line", legs.line)}
        {@render stop("Internet", "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18")}
      </div>
    {/if}
    {#if step === "ping" || step === "download" || step === "upload"}<Gauge download={live.download} upload={live.upload} {...gauge} />{/if}
    <p class={["status", { answer: answer && !step && !stopped }]} role="status"><Words text={status} /></p>
    {#if step === "line"}<div class="passing" aria-hidden="true"><i></i></div>{/if}
    {#if problem}<p class="problem" role="alert"><Words text={problem} /></p>{/if}

    {#if last && !step}
      <section class="card" aria-labelledby="latest">
        <h2 id="latest">{last.name}</h2>
        {#each DIRECTIONS as way (way)}
          <h3>{way === "download" ? "Download" : "Upload"}{#if answer && now}<span class="kind">{short(answer[way], now)}</span>{/if}</h3>
          {@render bar(info?.same ? "This computer to itself" : "Phone to home", last.phone[way], most(way), way)}
          {#if visit.line}{@render bar("Home to internet", visit.line[way], most(way), way)}{/if}
        {/each}
        {#if visit.line && last.at > visit.line.at}<p class="small">The internet line was tested at {clock(visit.line.at)}. As each test uses data, that result is used for half an hour.</p>{/if}
        {#if answer}<ul class="notes">{#each answer.notes as n (n)}<li>{n}</li>{/each}</ul>{/if}
        {#if back}<a class="back" href={back} rel="noreferrer">Take both speeds to {new URL(info!.site).host}</a>{/if}
      </section>
    {/if}

    {#if !step}
      {#if info && !last && (info.same || !info.site || info.how === "wifi" || info.vpn)}<div class="card small">{@render limits(info)}</div>{/if}
      <label>Where are you? <span>(if you like)</span>
        <input bind:value={place} maxlength="30" placeholder="Kitchen" autocomplete="off" enterkeyhint="go"
          onkeydown={(e) => { if (e.key === "Enter" && !e.isComposing && !e.repeat) { e.preventDefault(); void run(); } }} />
      </label>
    {/if}
    <button class={["go", { halt: step }]} bind:this={go} onclick={once(run)} onkeydown={held}><Words text={step ? "Stop" : last ? "Test again in another room" : "Start the test"} /></button>

    {#if visit.rooms.length > 1 && info && !step}
      <section class="card" aria-labelledby="rooms">
        <h2 id="rooms">Tested in this visit</h2>
        <ol>
          {#each visit.rooms as r (r.at)}
            <li>
              <span class="room"><b>{r.name}</b>{#if r === best}<span class="kind">fastest download</span>{/if}</span>
              <span class="track"><i class="download" style:width="{Math.max(1, (r.phone.download / fastest) * 100)}%"></i></span>
              <span class="small">{speed(r.phone.download)} Mbps down, {speed(r.phone.upload)} Mbps up.{#if visit.line && !info.same} For download: {short(judge(seen(r, info), "download"), seen(r, info))}.{/if}</span>
            </li>
          {/each}
        </ol>
        <p class="small">This list is only in this tab. The finder doesn't keep it.</p>
      </section>
    {/if}

    {#if info && !step}
      <section class="facts" aria-label="About the finder">
        {#if last}{@render limits(info)}{/if}
        {#if info.how !== "wifi"}<p>{howText(info.how, info.port)}</p>{/if}
        {#if !info.pace}<p>It isn't known how much that computer can send. If it is an old or small one, it can be the limit itself.</p>{/if}
        {#if info.site}<p>Testing the internet line uses internet data. The test between this device and the finder stays at home and uses none.</p>{/if}
        {#if closes}<p>The finder answers until {closes}.</p>{/if}
      </section>
    {/if}
  {/if}
</main>

<style>
  main { max-width: 34rem; margin: 0 auto; padding: 1.25rem 1.25rem 3rem; font-size: 1.125rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.75rem; line-height: 1.2; }
  h2 { font-size: 1.25rem; }
  h3 { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.6rem; margin: 1rem 0 0.4rem; font-size: 1rem; font-weight: 600; }
  .lead { margin-top: 0.5rem; color: var(--ink-2); }
  .way { display: flex; align-items: flex-start; margin-top: 1.5rem; font-size: 0.8125rem; line-height: 1.25; text-align: center; overflow-wrap: normal; }
  .stop { flex: none; width: 3.75rem; }
  .stop svg { display: block; width: 2.25rem; height: 2.25rem; margin: 0 auto 0.25rem; fill: none; stroke: var(--ink); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .leg { flex: 1; min-width: 0; color: var(--ink-2); }
  .leg > span { display: block; min-height: 1rem; }
  .leg i { position: relative; display: block; height: 0.25rem; margin-block: 0.15rem; border-radius: 0.125rem; background: var(--axis); overflow: hidden; }
  .leg.next i { background: var(--grid); }
  .leg.none i { height: 0; margin-block: 0.27rem; border-top: 2px dashed var(--axis); border-radius: 0; background: none; }
  .leg.done i { background: var(--ink-2); }
  .leg.limit i { background: var(--poor); }
  .leg.limit .said { font-weight: 600; color: var(--ink); }
  .leg.now i::after { content: ""; position: absolute; inset: 0; border-radius: inherit; background: var(--accent); animation: pass 1.4s ease-in-out infinite; }
  @keyframes pass { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
  .status { min-height: 3.4rem; margin-top: 1.25rem; }
  .status.answer { min-height: 0; font-size: 1.5rem; font-weight: 600; line-height: 1.25; }
  /* About as long as the finder takes. It never looks finished before it is. */
  .passing { height: 0.5rem; margin-top: 0.5rem; border-radius: 0.25rem; background: var(--grid); overflow: hidden; }
  .passing i { display: block; height: 100%; border-radius: inherit; background: var(--accent); transform-origin: left; animation: fill 31s linear both; }
  @keyframes fill { from { transform: scaleX(0.02); } to { transform: scaleX(0.95); } }
  .problem { margin-top: 0.75rem; padding: 0.75rem 1rem; border: 2px solid var(--poor); border-radius: 0.5rem; background: var(--surface); }
  .card { margin-top: 1.25rem; padding: 1rem; border: 1px solid var(--grid); border-radius: 0.875rem; background: var(--surface); }
  .bar { display: grid; grid-template-columns: 1fr auto; align-items: baseline; gap: 0.2rem 0.75rem; margin-block: 0.5rem; }
  .bar b { font-variant-numeric: tabular-nums; }
  .bar small { font-size: 1rem; font-weight: 400; }
  .bar .track { grid-column: 1 / -1; }
  .track { display: block; height: 0.75rem; border-radius: 0.375rem; background: var(--grid); }
  .track i { display: block; height: 100%; border-radius: inherit; }
  .download { background: var(--download); }
  .upload { background: var(--upload); }
  .kind { display: inline-block; padding: 0.1rem 0.6rem; border: 1px solid var(--axis); border-radius: 1rem; font-size: 0.875rem; font-weight: 400; }
  .kind::first-letter { text-transform: uppercase; }
  .notes { margin: 1rem 0 0; padding-left: 1.25rem; }
  .notes li + li { margin-top: 0.5rem; }
  .back { display: flex; align-items: center; justify-content: center; min-height: 3rem; margin-top: 1rem; padding: 0.5rem 1rem; border: 1px solid var(--axis); border-radius: 0.75rem; text-align: center; }
  label { display: block; margin-top: 1.5rem; }
  label span { color: var(--ink-2); }
  input { display: block; width: 100%; min-height: 3rem; margin-top: 0.25rem; padding: 0.5rem 0.75rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--ink-2); border-radius: 0.5rem; }
  .go { width: 100%; min-height: 3.5rem; margin-top: 1rem; padding: 0.75rem 1rem; font: inherit; font-size: 1.25rem; font-weight: 600; color: var(--accent-ink); background: var(--accent); border: 1px solid var(--accent-edge); border-radius: 0.75rem; cursor: pointer; }
  .go.halt { color: var(--ink); background: var(--surface); border-color: var(--ink-2); }
  ol { margin: 0.75rem 0; padding: 0; list-style: none; }
  ol li + li { margin-top: 0.9rem; }
  ol .track { height: 0.5rem; margin-block: 0.3rem; }
  .room { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.6rem; }
  .small, .facts { font-size: 1rem; color: var(--ink-2); }
  .facts { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid var(--grid); }
  .small :global(p + p), .facts :global(p + p) { margin-top: 0.5rem; }
  @media (prefers-reduced-motion: reduce) {
    .leg.now i::after { animation: none; }
    .passing i { animation-timing-function: steps(9); }
  }
</style>
