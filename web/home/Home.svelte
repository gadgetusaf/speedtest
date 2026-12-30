<script lang="ts">
  import { LoadError, RefusedError, runSpeedTest, type Phase } from "../../engine/index.ts";
  import Gauge from "../Gauge.svelte";
  import { ms, speed } from "../format.ts";
  import { toHash } from "./back.ts";
  import { about, HomeError, keyFrom, phoneRefusal, testLine, type About } from "./finder.ts";
  import { addRoom, freshLine, loadVisit, saveVisit, type Room, type Visit } from "./rooms.ts";
  import { howText, judge, numbers, SHORT, tooSlow, verdict, type Seen } from "./verdict.ts";

  const KEY = "speedtest.home-key";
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
  const closes = $derived(info?.left ? new Date(Date.now() + info.left * 1000).toLocaleTimeString(undefined, { timeStyle: "short" }) : "");
  let problem = $state("");
  let step = $state<Phase | "start" | "wait" | "line" | null>(null);
  let live = $state({ ping: 0, download: 0, upload: 0 });
  let place = $state("");
  let abort: AbortController | null = null;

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
  const most = $derived(last ? Math.max(last.phone.download, last.phone.upload, visit.line?.download ?? 0, visit.line?.upload ?? 0) : 1);

  const status = $derived(
    step === "start" ? "Asking the finder…"
    : step === "ping" ? "Phone to home: measuring ping…"
    : step === "download" ? "Phone to home: testing download…"
    : step === "upload" ? "Phone to home: testing upload…"
    : step === "wait" ? "Waiting for another test at home to finish…"
    : step === "line" ? "Home to internet: the finder is testing its line. That takes about 25 seconds."
    : answer ? answer.headline
    : last && info?.same ? "This is the finder's own computer, so nothing went over your Wi-Fi."
    : last ? `This device gets ${speed(last.phone.download)} Mbps from the finder's computer.`
    : key && !problem ? "Takes about a minute. Stay in one place while it runs." : "",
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

  async function look() {
    if (!key) return;
    problem = "";
    try {
      info = await about(base);
    } catch (e) {
      problem = say(e);
    }
  }
  void look();

  function onhashchange() {
    if (step) return;
    key = takeKey();
    void look();
  }

  function keep(v: Visit) {
    visit = v;
    kept(() => saveVisit(sessionStorage, v), undefined);
  }

  async function run() {
    if (step) return abort?.abort();
    const mine = (abort = new AbortController());
    const { signal } = mine;
    problem = "";
    step = "start";
    live = { ping: 0, download: 0, upload: 0 };
    try {
      info = await about(base, signal);
      const { pace, site } = info;
      const result = await runSpeedTest({
        server: base, signal,
        log: true, // so that the finder hears at once when this stops; it keeps nothing
        onProgress: ({ phase, value }) => { step = phase; live[phase] = value; },
      });
      const phone = { download: result.download, upload: result.upload };
      keep(addRoom(visit, { at: Date.now(), name: place, phone, slow: tooSlow(phone, pace) }));
      place = "";
      if (!site || freshLine(visit, Date.now())) return;
      if (visit.line) keep({ ...visit, line: null }); // too old to compare with
      step = "line";
      const line = await testLine(base, signal, (waiting) => (step = waiting ? "wait" : "line"));
      keep({ ...visit, line: { ...line, at: Date.now() } });
    } catch (e) {
      problem = signal.aborted ? "Stopped." : say(e);
    } finally {
      step = null;
      abort = null;
    }
  }
</script>

<svelte:window {onhashchange} />

{#snippet bar(name: string, value: number, kind: "download" | "upload")}
  <div class="bar"><span>{name}</span><span class="track"><i class={kind} style:width="{Math.max(1, (value / most) * 100)}%"></i></span><b>{speed(value)} <small>Mbps</small></b></div>
{/snippet}

<main>
  <h1>Test at home</h1>
  <p class="lead">Finds out if your Wi-Fi or your internet line is the limit. First this device tests to the finder's computer, then that computer tests its internet line.</p>

  {#if !key}
    <p class="problem" role="alert">This page needs the finder's link. Run “finder home” on its computer, then scan the code it shows.</p>
  {:else}
    {#if step === "ping" || step === "download" || step === "upload"}<Gauge download={live.download} upload={live.upload} {...gauge} />{/if}
    <p class={["status", { answer }]} role="status">{status}</p>
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}

    {#if last && !step}
      <section aria-labelledby="latest">
        <h2 id="latest">{last.name}</h2>
        <h3>Phone to home</h3>
        {@render bar("Down", last.phone.download, "download")}
        {@render bar("Up", last.phone.upload, "upload")}
        {#if visit.line}
          <h3>Home to internet</h3>
          {@render bar("Down", visit.line.download, "download")}
          {@render bar("Up", visit.line.upload, "upload")}
        {/if}
        {#if answer}<ul class="notes">{#each answer.notes as n (n)}<li>{n}</li>{/each}</ul>{/if}
        {#if back}<p><a href={back} rel="noreferrer">Take both speeds to {new URL(info!.site).host}</a></p>{/if}
      </section>
    {/if}

    {#if !step}
      <label>Where are you? <span>(if you like)</span>
        <input bind:value={place} maxlength="30" placeholder="Kitchen" autocomplete="off" />
      </label>
    {/if}
    <button class="go" onclick={run}>{step ? "Stop" : last ? "Test again in another room" : "Test phone to home"}</button>

    {#if visit.rooms.length > 1 && info}
      <section aria-labelledby="rooms">
        <h2 id="rooms">Tested in this visit</h2>
        <ol>
          {#each visit.rooms as r (r.at)}
            <li><b>{r.name}</b> {numbers({ phone: r.phone, line: null })[0]!.replace("Phone to home: ", "")}{#if visit.line && !info.same}<span class="kind"> For download: {SHORT[judge(seen(r, info), "download")]}.</span>{/if}</li>
          {/each}
        </ol>
        <p>This list is only in this tab. The finder doesn't keep it.</p>
      </section>
    {/if}

    {#if info}
      <section class="facts" aria-label="About the finder">
        <p>{howText(info.how, info.port)}{info.vpn ? " It uses a VPN, which can slow its line's test." : ""}</p>
        {#if !info.pace}<p>It isn't known how much that computer can send. If it is an old or small one, it can be the limit itself.</p>{/if}
        {#if info.same}<p>This page is open on that computer. Open the link on a phone to test your Wi-Fi.</p>{/if}
        {#if !info.site}<p>The finder has no speed test site, so it can't test your internet line. Start it with the site's address: <code>finder home -site=https://…</code></p>{/if}
        {#if closes}<p>The finder answers until {closes}.</p>{/if}
      </section>
    {/if}
  {/if}
</main>

<style>
  main { max-width: 34rem; margin: 0 auto; padding: 1.25rem 1.25rem 3rem; font-size: 1.125rem; overflow-wrap: anywhere; }
  h1 { font-size: 1.75rem; line-height: 1.2; }
  h2 { margin-top: 1.5rem; font-size: 1.25rem; }
  h3 { margin: 1rem 0 0.25rem; font-size: 1rem; font-weight: 600; color: var(--ink-2); }
  .lead { margin-top: 0.5rem; color: var(--ink-2); }
  .status { min-height: 3.4rem; margin-top: 1.25rem; }
  .status.answer { min-height: 0; font-size: 1.5rem; font-weight: 600; line-height: 1.25; }
  .problem { margin-top: 0.75rem; padding: 0.75rem 1rem; border: 2px solid var(--poor); border-radius: 0.5rem; background: var(--surface); }
  .bar { display: grid; grid-template-columns: 3.25rem 1fr; align-items: center; column-gap: 0.75rem; margin-block: 0.4rem; }
  .bar b { grid-column: 2; font-variant-numeric: tabular-nums; }
  .bar small { font-size: 1rem; font-weight: 400; }
  .track { height: 0.9rem; border-radius: 0.45rem; background: var(--grid); }
  .track i { display: block; height: 100%; border-radius: inherit; }
  .download { background: var(--download); }
  .upload { background: var(--upload); }
  .notes { margin: 1rem 0; padding-left: 1.25rem; }
  .notes li + li { margin-top: 0.5rem; }
  label { display: block; margin-top: 1.5rem; }
  label span { color: var(--ink-2); }
  input { display: block; width: 100%; min-height: 3rem; margin-top: 0.25rem; padding: 0.5rem 0.75rem; font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--ink-2); border-radius: 0.5rem; }
  .go { width: 100%; min-height: 3.5rem; margin-top: 1rem; padding: 0.75rem 1rem; font: inherit; font-size: 1.25rem; font-weight: 600; color: var(--accent-ink); background: var(--accent); border: 1px solid var(--accent-edge); border-radius: 0.75rem; cursor: pointer; }
  ol { margin: 0.5rem 0; padding-left: 1.5rem; }
  li { padding-block: 0.25rem; }
  ol + p, .facts { font-size: 1rem; color: var(--ink-2); }
  .facts { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid var(--grid); }
  .facts p + p { margin-top: 0.5rem; }
  @media (min-width: 30rem) { .bar { grid-template-columns: 3.25rem 1fr 8rem; } .bar b { grid-column: 3; } }
</style>
