<script lang="ts">
  import { onMount } from "svelte";
  import { once } from "./twice.ts";
  import { download, drawCard } from "./card.ts";
  import { dateTime, fileStamp } from "./format.ts";
  import { deleteLink, dropGone, linkFor, LINKS_KEY, makeLink } from "./links.ts";
  import { type Entry, toHash } from "./record.ts";
  import { site } from "./site.ts";
  import Words from "./Words.svelte";

  let { entry }: { entry: Entry } = $props();

  let showLink = $state(false);
  /** Storage may be off limits, as in some private windows. */
  const store = { getItem: (k: string) => localStorage.getItem(k), setItem: (k: string, v: string) => localStorage.setItem(k, v) };
  // This is made anew for each result.
  // svelte-ignore state_referenced_locally
  let short = $state.raw(site.linkDays ? linkFor(store, entry) : undefined);
  // svelte-ignore state_referenced_locally
  let message = $state(short ? `Your short link works until ${dateTime(short.until)}.` : "");
  let busy = $state(false);
  const link = $derived(short ? `${location.origin}/r/${short.code}` : location.origin + location.pathname + toHash(entry));
  const canShare = typeof navigator.share === "function";
  // Only iPhones and iPads have this. A download there goes to Files, while their share sheet can save to Photos.
  const toPhotos = canShare && "standalone" in navigator && matchMedia("(pointer: coarse)").matches;

  /** One drawing for each button, on a 24 by 24 grid. */
  const ICONS = {
    share: "M12 15V3.5M8 7l4-4 4 4M7 11H5.5v9.5h13V11H17",
    link: "M10 14a4 4 0 0 0 5.7 0l3.5-3.5a4 4 0 0 0-5.7-5.7L12 6.3M14 10a4 4 0 0 0-5.7 0l-3.5 3.5a4 4 0 0 0 5.7 5.7l1.5-1.5",
    image: "M12 4v11M8 11l4 4 4-4M5 20h14",
    short: "M5 9h14M5 15h14M10 4 8 20M16 4l-2 16",
    drop: "M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13",
  };

  /** Another tab made or deleted this result's short link. One that couldn't be saved is only known here, so it stays. */
  function hear(e: StorageEvent) {
    if (e.key !== LINKS_KEY || !site.linkDays || busy) return;
    const now = linkFor(store, entry);
    if (now?.code === short?.code || (!now && !e.oldValue?.includes(short!.code))) return;
    short = now;
    if (!now) showLink = false;
    message = now ? `Your short link works until ${dateTime(now.until)}.` : "The short link was deleted in another tab.";
  }
  /** A page may stay open for longer than its short link works. */
  function dropOld() {
    if (short && short.until <= Date.now()) short = undefined;
  }

  // Asked now, as Safari only copies and shares right after the tap.
  onMount(async () => {
    const kept = short;
    if (!kept || !(await dropGone(store, kept)) || short?.code !== kept.code) return;
    short = undefined;
    showLink = false;
    if (!busy) message = "This site has deleted your short link, so the long link is used again. You can make a new short one.";
  });

  async function copy() {
    dropOld();
    try {
      await navigator.clipboard.writeText(link);
      message = "Link copied.";
    } catch {
      // Browsers only allow copying on secure (https) pages.
      showLink = true;
      message = "Copy the link below.";
    }
  }
  async function shorten() {
    busy = true;
    message = "Making a short link…";
    try {
      short = await makeLink(store, entry);
      showLink = true;
      const kept = `This site keeps the result until ${dateTime(short.until)}. Anyone with the link can open it.`;
      message = kept;
      // Some browsers refuse this so long after the click. The link is shown in any case.
      void navigator.clipboard?.writeText(link).then(() => { if (message === kept) message = `Short link copied. ${kept}`; }, () => {});
    } catch (e) {
      message = (e as Error).message;
    }
    busy = false;
  }
  async function drop() {
    busy = true;
    message = "Deleting the short link…";
    try {
      await deleteLink(store, short!);
      short = undefined;
      showLink = false;
      message = "Short link deleted.";
    } catch (e) {
      message = (e as Error).message;
    }
    busy = false;
  }
  async function saveImage() {
    try {
      const [image, name] = [await drawCard(entry), `speed-test-${fileStamp(entry.at)}.png`];
      const files = [new File([image], name, { type: "image/png" })];
      if (toPhotos && navigator.canShare?.({ files })) {
        try {
          await navigator.share({ files });
          message = "";
          return;
        } catch (e) {
          if ((e as Error).name === "AbortError") return void (message = "");
          if ((e as Error).name === "InvalidStateError") return; // a second tap, with the sheet already on its way
          // Otherwise as a download, below.
        }
      }
      download(image, name);
      message = "Image created. Check your downloads.";
    } catch (e) {
      message = `${(e as Error).message}.`;
    }
  }
  async function share() {
    dropOld();
    try {
      await navigator.share({ title: "Speed test result", url: link });
      message = "";
    } catch (e) {
      // The last is a second tap, with the sheet already on its way.
      if (!["AbortError", "InvalidStateError"].includes((e as Error).name)) message = "Sharing didn't work. Try copying the link.";
    }
  }
</script>

<svelte:window onstorage={hear} />

{#snippet icon(d: string)}<svg viewBox="0 0 24 24" aria-hidden="true"><path {d} /></svg>{/snippet}

<div class="actions" role="group" aria-label="Share this result">
  {#if canShare}<button class="quiet" onclick={share}>{@render icon(ICONS.share)}Share…</button>{/if}
  <button class="quiet" onclick={copy}>{@render icon(ICONS.link)}Copy link</button>
  <button class="quiet" onclick={saveImage}>{@render icon(ICONS.image)}Save image</button>
  <!-- One button that is never off, so that the keyboard doesn't lose its place. -->
  {#if short || site.linkDays}
    <button class="quiet" aria-disabled={busy} onclick={once(() => { if (!busy) void (short ? drop() : shorten()); })}>{@render icon(short ? ICONS.drop : ICONS.short)}<Words text={short ? "Delete short link" : "Make a short link"} /></button>
  {/if}
</div>
{#if showLink}
  <input readonly value={link} aria-label="Link to this result" onfocus={(e) => e.currentTarget.select()} />
{/if}
<p role="status"><Words text={message} /></p>

<style>
  .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.5rem; margin-top: 1rem; }
  .actions button { display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem; }
  .actions button[aria-disabled="true"] { opacity: 0.5; cursor: default; }
  svg { flex: none; width: 1.125rem; height: 1.125rem; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  /* Two in a row on a phone, all as easy to hit. */
  @media (max-width: 30rem) { .actions button { flex: 1 1 8.5rem; padding-inline: 0.5rem; } }
  input { width: 100%; max-width: 26rem; min-height: 2.5rem; margin-top: 0.75rem; padding: 0.4rem 0.6rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.5rem; }
  p { margin: 0.4rem 0 0; min-height: 1.5em; font-size: 0.875rem; color: var(--ink-2); }
</style>
