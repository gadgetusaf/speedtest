<script lang="ts">
  import { download, drawCard } from "./card.ts";
  import { fileStamp } from "./format.ts";
  import { type Entry, toHash } from "./record.ts";

  let { entry }: { entry: Entry } = $props();

  let message = $state("");
  let showLink = $state(false);
  const link = $derived(location.origin + location.pathname + toHash(entry));
  const canShare = typeof navigator.share === "function";

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      message = "Link copied.";
    } catch {
      // Browsers only allow copying on secure (https) pages.
      showLink = true;
      message = "Copy the link below.";
    }
  }
  async function saveImage() {
    try {
      download(await drawCard(entry), `speed-test-${fileStamp(entry.at)}.png`);
      message = "Image created. Check your downloads.";
    } catch (e) {
      message = `${(e as Error).message}.`;
    }
  }
  async function share() {
    try {
      await navigator.share({ title: "Speed test result", url: link });
      message = "";
    } catch (e) {
      if ((e as Error).name !== "AbortError") message = "Sharing didn't work. Try copying the link.";
    }
  }
</script>

<div class="actions">
  {#if canShare}<button class="quiet" onclick={share}>Share…</button>{/if}
  <button class="quiet" onclick={copy}>Copy link</button>
  <button class="quiet" onclick={saveImage}>Save image</button>
</div>
{#if showLink}
  <input readonly value={link} aria-label="Link to this result" onfocus={(e) => e.currentTarget.select()} />
{/if}
<p role="status">{message}</p>

<style>
  .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.5rem; margin-top: 1rem; }
  input { width: 100%; max-width: 26rem; margin-top: 0.75rem; padding: 0.5rem; font: inherit; font-size: 1rem; color: var(--ink); background: var(--surface); border: 1px solid var(--axis); border-radius: 0.375rem; }
  p { margin: 0.4rem 0 0; min-height: 1.5em; font-size: 0.875rem; color: var(--ink-2); }
</style>
