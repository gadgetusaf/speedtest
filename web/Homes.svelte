<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { type Found, since } from "./finder.ts";
  import FinderView from "./FinderView.svelte";
  import { dateTime } from "./format.ts";
  import { canPush, isApple, OUTCOME, rename, renew, turnOff, turnOn } from "./homenews.ts";
  import { changeHomes, clock, deleteHome, finderText, getResults, type Home, HomeError, HOMES_KEY, homesNews, loadHomes, look, MAX_HOMES, moodNow, moodOf, nameOf, NO_NEWS, readKey, type Secrets, secrets, showKey, tidyHomeName, toLink, type Trouble, updateHome, type View } from "./homes.ts";
  import { qr } from "./qr.ts";
  import Qr from "./Qr.svelte";
  import type { State } from "./tools.ts";
  import Words from "./Words.svelte";

  interface Props {
    /** A home's key from the address; null if it was broken. */
    incoming: string | null | undefined;
    /** A speed test is running, and needs the connection. */
    testing: boolean;
    report: (s: State) => void;
    /** Opens this tool, as it needs an answer. */
    show: () => void;
  }
  let { incoming = $bindable(), testing, report, show }: Props = $props();

  /** What is known about a home since the page was opened. */
  interface Known {
    s: Secrets; view?: View; /** When the view came. */ asked?: number; trouble?: Trouble;
    found?: Found | null; version?: number; unread?: boolean; /** The results didn't get here. */ missed?: boolean;
  }
  type Step = { at: "list" } | { at: "typing" } | { at: "asking"; key: string; s: Secrets; view?: View; trouble?: Trouble };
  type Panel = "" | "name" | "share" | "remove" | "delete";

  const EVERY_MINUTE = 60_000;
  const UNSAVED = "This browser couldn't save that, so it is gone when you close the page.";
  const PERIODS = [{ days: 1, name: "Last day" }, { days: 7, name: "Last 7 days" }, { days: 30, name: "Last 30 days" }, { days: 0, name: "Everything" }];
  const works = typeof crypto.subtle === "object";
  const canShare = typeof navigator.share === "function";

  let homes = $state.raw(read());
  let known = $state.raw<Record<string, Known>>({});
  let step = $state.raw<Step>({ at: "list" });
  let openKey = $state("");
  let panel = $state<Panel>("");
  let days = $state(30);
  let now = $state(Date.now());
  let message = $state("");
  let typed = $state("");
  let naming = $state("");
  let busy = $state(false);
  let looking = false;
  let search = 0; // raised when someone gives up on one
  /** The last change couldn't be saved, so what is saved lacks it. */
  let behind = false;
  /** The message is new, so it stays in view: what it answers may be far up a long list. */
  let fresh = $state(false);
  const FRESH = 8000;
  let box = $state<HTMLDivElement>();
  /** Homes whose messages were checked since the page was opened. */
  const renewed = new Set<string>();
  /** Looks can overlap, so each has a number. Here is the last one that got an answer, by home. */
  const answered = new Map<string, number>();
  let looks = 0;

  function read(): Home[] {
    try {
      return loadHomes(localStorage);
    } catch {
      return [];
    }
  }
  /** False if it couldn't be saved. */
  function change(edit: (h: Home[]) => Home[]): boolean {
    try {
      homes = changeHomes(localStorage, edit, behind ? homes : undefined);
      behind = false;
      return true;
    } catch {
      homes = edit(homes);
      behind = true;
      return false;
    }
  }
  const learn = (key: string, more: Partial<Known>) => { if (known[key]) known = { ...known, [key]: { ...known[key], ...more } }; };
  const whyNot = (e: unknown): Trouble => (e instanceof HomeError ? e.why : "unreachable");
  const homeLink = (key: string) => toLink(location.origin + location.pathname, key);

  async function refresh(home: Home) {
    const { key } = home;
    const nth = ++looks;
    const late = () => nth < (answered.get(key) ?? 0); // a later look was faster, and knows more
    try {
      const s = known[key]?.s ?? (await secrets(key));
      if (!known[key]) known = { ...known, [key]: { s } };
      const had = known[key]!;
      const was = had.trouble ? null : had.view && moodOf(had.view, had.asked); // as it was then
      const view = await look(s, homes.find((h) => h.key === key)?.seen ?? home.seen);
      const mine = homes.find((h) => h.key === key);
      if (!mine || late()) return; // or removed meanwhile
      answered.set(key, nth);
      const given = view.name && !view.older.includes("name") ? view.name : mine.given;
      learn(key, { view, asked: Date.now(), trouble: undefined });
      change((all) => updateHome(all, key, { seen: view.seen, ...(given && { given }) }));
      const name = nameOf({ ...mine, given });
      if (mine.push && name !== nameOf(mine)) void rename(s.id, name).catch(() => {});
      const mood = moodOf(view);
      if (was && was.tone !== mood.tone) message = `${nameOf(mine)}: ${mood.text}.`;
      if (mine.push && !renewed.has(key)) {
        renewed.add(key);
        const push = await renew(mine, s, view).catch(() => mine.push!); // the next visit tries again
        if (push !== mine.push) change((all) => updateHome(all, key, { push: push ?? "" }));
        if (!push) message = `Messages about ${nameOf(mine)} have stopped. You can turn them on again.`;
      }
    } catch (e) {
      if (!late()) learn(key, { trouble: whyNot(e) });
    }
  }
  let asked = 0;
  async function refreshAll() {
    if (!works || testing || document.hidden) return;
    asked = now = Date.now();
    await Promise.all(homes.map(refresh));
    now = Date.now();
    if (openKey) void results(openKey);
  }
  const getting = new Set<string>();
  /** Only for the home on show, as they can be big. */
  async function results(key: string) {
    const k = known[key];
    const newest = k?.view?.results?.version;
    if (!k || testing || !newest || newest === k.version || getting.has(key)) return;
    getting.add(key); // a slow line can take longer than until the next look
    try {
      const got = await getResults(k.s, Math.max(newest, k.view?.state?.results ?? 0, homes.find((h) => h.key === key)?.seen.results ?? 0));
      if (!got) return;
      learn(key, { version: got.version, found: got.found ?? known[key]?.found, unread: !got.found, missed: false });
      if (got.found) change((all) => updateHome(all, key, { seen: { results: got.version } }));
    } catch (e) {
      learn(key, { missed: true });
      if (whyNot(e) === "busy") message = NO_NEWS.busy.text;
    } finally {
      getting.delete(key);
    }
  }

  // The button just pressed often disappears, so move focus rather than lose it.
  async function focusOn(what: string) {
    await tick();
    const el = box?.querySelector<HTMLElement>(what);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }
  function go(next: Step, say = "") {
    step = next;
    message = say;
    panel = ""; // it was about the home that was open
    if (next.at === "asking") show();
    void focusOn(next.at === "typing" ? ".new input" : next.at === "asking" ? ".ask" : ".add");
  }
  function openPanel(which: Panel, home: Home) {
    panel = panel === which ? "" : which;
    message = "";
    naming = home.name ?? "";
    void focusOn(panel ? `.panel` : ".more");
  }
  function closePanel(say = "") {
    panel = "";
    message = say;
    void focusOn(".more");
  }
  function toggle(home: Home) {
    openKey = openKey === home.key ? "" : home.key;
    panel = "";
    if (openKey) void results(openKey);
  }

  async function check(key: string | null) {
    if (!key) {
      message = "That isn't a whole link or code. A code has 26 letters and numbers.";
      return void focusOn(".new input");
    }
    if (homes.some((h) => h.key === key)) {
      typed = "";
      openKey = key;
      go({ at: "list" }, "This home is here already.");
      return void refreshAll();
    }
    if (homes.length >= MAX_HOMES) return void (message = `This page keeps up to ${MAX_HOMES} homes. Remove one first.`);
    message = "Looking for this home…";
    looking = true;
    const mine = ++search;
    const s = await secrets(key);
    typed = "";
    try {
      const view = await look(s, {});
      if (mine !== search) return;
      go({ at: "asking", key, s, view });
    } catch (e) {
      if (mine !== search) return;
      const trouble = whyNot(e);
      if (trouble === "gone") go({ at: "list" }, "This site has no such home. It was deleted, or the link is wrong.");
      else go({ at: "asking", key, s, trouble });
    }
    looking = false;
  }
  function giveUp() {
    search++;
    looking = false;
    typed = "";
    go({ at: "list" });
  }
  function add() {
    if (step.at !== "asking") return;
    const { key, s, view, trouble } = step;
    known = { ...known, [key]: { s, view, trouble, asked: Date.now() } };
    const kept = change((all) => (all.some((h) => h.key === key) ? all : [...all, { key, ...(view?.name && { given: view.name }), seen: view?.seen ?? {} }]));
    openKey = key;
    go({ at: "list" }, kept ? "Home added." : UNSAVED);
    void results(key);
  }

  const lastPush = (key: string) => !homes.some((h) => h.key !== key && h.push);
  function forget(home: Home, say: string) {
    const kept = change((all) => all.filter((h) => h.key !== home.key));
    const { [home.key]: _, ...rest } = known;
    known = rest;
    openKey = "";
    panel = "";
    message = kept ? say : `${say} ${UNSAVED}`;
    void focusOn(".add");
  }
  // These buttons are never off, only faded, so that the keyboard doesn't lose its place.
  async function remove(home: Home) {
    if (busy) return;
    busy = true;
    message = "Removing…"; // telling the site can take a while
    try {
      const s = known[home.key]?.s ?? (await secrets(home.key));
      const last = lastPush(home.key); // then none can come any more, even if the site can't be told
      if (home.push) await turnOff(home, s, last, last);
      forget(home, `${nameOf(home)} was removed from this browser. It is still there for others, and its link still works.`);
    } catch (e) {
      message = `${NO_NEWS[whyNot(e)].text}. The home was not removed, as messages about it would still come. Try again in a while.`;
    }
    busy = false;
  }
  async function removeForAll(home: Home) {
    if (busy) return;
    busy = true;
    message = "Deleting…";
    try {
      const s = known[home.key]?.s ?? (await secrets(home.key));
      await deleteHome(s);
      if (home.push) await turnOff(home, s, lastPush(home.key), true);
      forget(home, `${nameOf(home)} was deleted for everyone.`);
    } catch (e) {
      const why = whyNot(e);
      message = `${NO_NEWS[why].text}. The home was not deleted. Try again in a while.`;
    }
    busy = false;
  }
  function saveName(home: Home) {
    const name = tidyHomeName(naming);
    const kept = change((all) => updateHome(all, home.key, { name }));
    const s = known[home.key]?.s;
    if (s && home.push) void rename(s.id, name || home.given || "Home").catch(() => {});
    closePanel(kept ? "Name saved in this browser." : UNSAVED);
  }
  async function messages(home: Home) {
    const k = known[home.key];
    if (!k?.view || busy) return;
    busy = true;
    message = "";
    if (home.push) {
      try {
        await turnOff(home, k.s, lastPush(home.key), false);
        change((all) => updateHome(all, home.key, { push: "" }));
        message = `No more messages about ${nameOf(home)}.`;
      } catch (e) {
        message = `${NO_NEWS[whyNot(e)].text}. The messages are still on.`;
      }
    } else {
      const { how, endpoint } = await turnOn(home, k.s, k.view);
      if (endpoint) {
        renewed.add(home.key);
        change((all) => updateHome(all, home.key, { push: endpoint }));
      }
      message = OUTCOME[how];
    }
    busy = false;
  }
  async function share(url: string) {
    message = "";
    try {
      await navigator.share({ title: "A home on this site", url });
    } catch (e) {
      if ((e as Error).name !== "AbortError") message = "Sharing didn't work. Copy the link instead.";
    }
  }
  async function copy(text: string) {
    message = ""; // so that a second press shows too
    try {
      await navigator.clipboard.writeText(text);
      message = "Link copied.";
    } catch {
      message = "Copying didn't work. Select the link and copy it.";
    }
  }

  const moods = $derived(new Map(homes.map((h) => [h.key, moodNow(known[h.key], now)] as const)));
  $effect(() => {
    if (incoming === undefined) return;
    const key = incoming;
    incoming = undefined;
    show();
    untrack(() => {
      void tick().then(() => box?.scrollIntoView({ block: "center" }));
      if (!works) return;
      if (key) void check(key);
      else go({ at: "list" }, "That home's link is damaged. Open it again, or type its code.");
    });
  });
  $effect(() => {
    if (!message) return;
    fresh = true;
    const timer = setTimeout(() => (fresh = false), FRESH);
    return () => clearTimeout(timer);
  });
  // A test takes less than a minute; what was missed comes right after.
  $effect(() => { if (!testing) untrack(() => { if (asked && Date.now() - asked > EVERY_MINUTE) void refreshAll(); }); });
  $effect(() => report({ on: "", news: homesNews(homes.map((h) => ({ name: nameOf(h), mood: moods.get(h.key) ?? null }))), say: message }));
  onMount(() => {
    void refreshAll();
    const timer = setInterval(refreshAll, EVERY_MINUTE);
    return () => clearInterval(timer);
  });
</script>

<svelte:window ononline={() => void refreshAll()} onstorage={(e) => {
  if (e.key !== HOMES_KEY && e.key !== null) return;
  const had = new Set(homes.map((h) => h.key));
  homes = read();
  behind = false;
  if (homes.some((h) => !had.has(h.key))) void refreshAll();
}} />
<svelte:document onvisibilitychange={() => { if (Date.now() - asked > 10_000) void refreshAll(); }} />

<div bind:this={box}>
  {#if !homes.length}
    <p>See from anywhere how a home's internet is doing.</p>
    <ol>
      <li>Run the <a href="https://github.com/gadgetusaf/speedtest#problem-finder">problem finder</a> on a computer in that home.</li>
      <li>Pair it with this site. That makes a link.</li>
      <li>Add the home here with its link.</li>
    </ol>
  {/if}
  {#if !works}
    <p class="note">This needs the site's secure address, starting with https://.</p>
  {:else}
    {#if homes.length}
      <ul>
        {#each homes as home (home.key)}
          {const mood = $derived(moods.get(home.key))}
          {const k = $derived(known[home.key])}
          {const isOpen = $derived(openKey === home.key)}
          <li>
            <div class="head">
              <div>
                <h3>{nameOf(home)}</h3>
                <p class="mood">{@render sign(mood?.tone ?? "unknown")}<span><Words text={mood?.text ?? "Looking…"} /></span></p>
                {#if mood?.note}<p class="note"><Words text={mood.note} /></p>{:else if k?.view}<p class="note"><Words text={`Last news: ${clock(k.view.heard, now)}`} /></p>{/if}
              </div>
              <button class={["quiet", { more: isOpen || !openKey }]} aria-expanded={isOpen} onclick={() => toggle(home)}><Words text={isOpen ? "Close" : "Details"} /><span class="sr">{" "}of {nameOf(home)}</span></button>
            </div>
            {#if isOpen}{@render details(home, k)}{/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if step.at === "list"}
      <button class={homes.length ? "quiet add" : "main add"} onclick={() => go({ at: "typing" })}>Add a home</button>
    {:else if step.at === "typing"}
      <form class="new" onsubmit={(e) => { e.preventDefault(); if (!looking) void check(readKey(typed)); }}>
        <label>The home's link or code <input bind:value={typed} aria-describedby="homes-says" maxlength="300" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" /></label>
        <div class="row"><button class="main" type="submit">Find the home</button><button class="quiet" type="button" onclick={giveUp}>Cancel</button></div>
      </form>
    {:else}
      {const mood = $derived(step.view ? moodOf(step.view, now) : NO_NEWS[step.trouble ?? "unreachable"])}
      <div class="ask" tabindex="-1" role="group" aria-label="Add this home?">
        <p>Add <b>{step.view?.name || "this home"}</b> to this browser? {mood.text}.</p>
        <p class="note">Its link is then kept here, so everyone who uses this browser can see the home.</p>
        <div class="row"><button class="main" onclick={add}>Add this home</button><button class="quiet" onclick={() => go({ at: "list" }, "Nothing was added.")}>Don't add</button></div>
      </div>
    {/if}
    {#if homes.length}<p class="note">To see a home on another device, open its link there. Backups and "Move to another device" leave homes out, as whoever has the link can delete the home.</p>{/if}
  {/if}
  <p role="status" id="homes-says" class={{ fresh: fresh && message !== "" }}><Words text={message} /></p>
</div>

{#snippet sign(tone: "fine" | "trouble" | "unknown")}
  <svg viewBox="0 0 16 16" aria-hidden="true" class={tone}>
    {#if tone === "fine"}<circle cx="8" cy="8" r="6" /><path d="M5 8.2l2.1 2.1L11 6.2" />{:else if tone === "trouble"}<path class="fill" d="M8 1.5l7 12.5H1z" /><path d="M8 6v4M8 12v.2" />{:else}<circle class="hollow" cx="8" cy="8" r="6" /><path class="ask-mark" d="M6.2 6.4a1.8 1.8 0 1 1 2.6 1.7c-.6.3-.8.6-.8 1.2M8 11.4v.1" />{/if}
  </svg>
{/snippet}

{#snippet details(home: Home, k: Known | undefined)}
  <div class="details">
    {#if k?.view?.away && k.view.silent !== true}<p class="line">Its last silence was from {dateTime(k.view.away[0])} to {dateTime(k.view.away[1])}.</p>{/if}
    {#if k?.view?.older.includes("results")}<p class="line">This site sent older results than it had before, so the latest are missing.</p>{/if}
    {#if k?.view?.damaged.includes("name")}<p class="line">The home's name can't be read.</p>{/if}
    {#if k?.unread}<p class="line">Its latest results can't be read, or this site sent older ones. The finder there may be newer than this page, so reload the page.</p>{/if}
    {#if k?.missed}<p class="line">Its latest results didn't get here. This page tries again within a minute.</p>{/if}
    {#if k?.found}
      <label class="period">Period <select bind:value={days}>{#each PERIODS as p (p.days)}<option value={p.days}>{p.name}</option>{/each}</select></label>
      <FinderView found={k.found} {days} />
      {#if !since(k.found, days, k.found.made).hours.length}<p class="note">There is nothing from this period.</p>{/if}
    {:else if !k?.unread && !k?.missed}
      <p class="note">{k?.view?.results ? "Getting its results…" : k?.view ? "No results yet. The first come after about an hour." : ""}</p>
    {/if}
    {#if k?.view?.state}<p class="note">{finderText(k.view.state)} <a href="https://github.com/gadgetusaf/speedtest#installing-it">Where to get the newest</a></p>{/if}
    {#if k?.view?.push && canPush()}
      <div class="row"><button class="quiet" aria-disabled={busy} aria-pressed={!!home.push} onclick={() => messages(home)}><Words text={`Messages when this home goes silent${home.push ? ": on" : ""}`} /></button></div>
    {/if}
    <div class="row">
      <button class="quiet" aria-expanded={panel === "name"} onclick={() => openPanel("name", home)}>Rename</button>
      <button class="quiet" aria-expanded={panel === "share"} onclick={() => openPanel("share", home)}>Share this home</button>
    </div>
    <!-- Apart from the rest, so that no thumb gets here by mistake. -->
    <div class="row end">
      <button class="quiet" aria-expanded={panel === "remove"} onclick={() => openPanel("remove", home)}>Remove from this browser</button>
      <button class="quiet" aria-expanded={panel === "delete"} onclick={() => openPanel("delete", home)}>Delete this home for everyone</button>
    </div>
    {#if k?.view && !k.view.push}
      <p class="note">This site can't send messages about homes. Its owner hasn't set that up.</p>
    {:else if k?.view && !canPush()}
      <p class="note">{isApple() ? "On an iPhone or iPad, messages only work in the app: open the share menu, choose Add to Home Screen, open the page from there, and add this home again with its link." : "This browser can't get messages from websites."}</p>
    {/if}
    {#if panel}
      <div class="panel" tabindex="-1" role="group" aria-label={{ name: "Rename", share: "Share this home", remove: "Remove from this browser", delete: "Delete this home for everyone" }[panel]}>
        {#if panel === "name"}
          <form onsubmit={(e) => { e.preventDefault(); saveName(home); }}>
            <label>Name in this browser only <input bind:value={naming} maxlength="80" placeholder={home.given ?? "Home"} autocomplete="off" /></label>
            <div class="row"><button class="main" type="submit">Save name</button><button class="quiet" type="button" onclick={() => closePanel()}>Cancel</button></div>
          </form>
        {:else if panel === "share"}
          {const dots = $derived(qr(homeLink(home.key)))}
          <p>Everyone who has this link can see everything about this home, and can delete it. You can't take the link back, except by deleting the home.</p>
          <p class="link">{homeLink(home.key)}</p>
          <p class="note">To type it: {showKey(home.key)}</p>
          {#if dots}<Qr {dots} label="QR code of this home's link" />{/if}
          <div class="row">{#if canShare}<button class="main" onclick={() => share(homeLink(home.key))}>Send link…</button>{/if}<button class={canShare ? "quiet" : "main"} onclick={() => copy(homeLink(home.key))}>Copy link</button><button class="quiet" onclick={() => closePanel()}>Done</button></div>
        {:else if panel === "remove"}
          <p>This browser forgets the link. You need the link to add the home again{home.push ? ", and messages about it stop here" : ""}.</p>
          <div class="row"><button class="quiet" aria-disabled={busy} onclick={() => remove(home)}>Remove</button><button class="quiet" onclick={() => closePanel()}>Keep it</button></div>
        {:else}
          <p>This deletes everything that this site has about {nameOf(home)}, for everyone who looks after it. It can't be undone. The finder there keeps its own results, but has to be paired again.</p>
          <div class="row"><button class="quiet danger" aria-disabled={busy} onclick={() => removeForAll(home)}>Delete for everyone</button><button class="quiet" onclick={() => closePanel()}>Keep it</button></div>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<style>
  .panel:focus, .ask:focus { outline: none; }
  p { max-width: 46rem; }
  .note, label, [role="status"] { font-size: 0.875rem; color: var(--ink-2); }
  [role="status"] { min-height: 1.5em; margin-top: 0.5rem; }
  .fresh {
    position: sticky; bottom: 0.5rem; z-index: 1; width: fit-content; padding: 0.5rem 0.875rem; color: var(--ink);
    background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; overflow-wrap: anywhere;
  }
  ol { margin: 0.5rem 0 1rem; padding-left: 1.25rem; }
  ol li { padding: 0.15rem 0; border: 0; }
  .main {
    min-height: 2.75rem; padding: 0.5rem 1.25rem; border: 0; border-radius: 0.5rem; font: inherit; font-weight: 600; cursor: pointer;
    color: var(--accent-ink); background: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-edge);
  }
  ul { margin: 0.75rem 0; padding: 0; list-style: none; }
  li { padding-block: 0.75rem; border-top: 1px solid var(--grid); }
  .head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: 0.5rem 1rem; }
  .head > div { flex: 1 1 14rem; min-width: 0; }
  h3 { margin: 0; font-size: 1rem; font-weight: 600; overflow-wrap: anywhere; }
  b { overflow-wrap: anywhere; }
  .mood { display: flex; align-items: start; gap: 0.5rem; }
  .mood svg { flex: none; width: 1.125rem; height: 1.125rem; margin-top: 0.2rem; fill: none; stroke: #fff; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .fine circle { fill: var(--good); stroke: none; }
  .trouble .fill { fill: var(--poor); stroke: none; }
  /* As in Mark.svelte. */
  @media (prefers-contrast: more) { .trouble path:not(.fill) { stroke: light-dark(#ffffff, #0b0b0b); } }
  .unknown .hollow, .unknown .ask-mark { stroke: var(--ink-2); stroke-width: 1.5; }
  .details { margin-top: 0.75rem; min-width: 0; }
  .line { margin-block: 0.4rem; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-block: 0.75rem; }
  .end { padding-top: 0.75rem; border-top: 1px solid var(--grid); }
  .danger { border: 2px solid var(--poor); font-weight: 600; }
  [aria-pressed="true"] { border-color: var(--ink); font-weight: 600; }
  .panel, .ask { margin-block: 0.75rem; padding: 0.75rem 1rem; border: 1px solid var(--axis); border-radius: 0.5rem; }
  .link { margin-block: 0.5rem; font: 0.9375rem ui-monospace, monospace; overflow-wrap: anywhere; user-select: all; }
  label { display: grid; gap: 0.4rem; max-width: 28rem; }
  .period { display: inline-flex; align-items: center; gap: 0.6rem; margin-bottom: 0.5rem; }
  input, select { min-width: 0; min-height: 2.5rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
