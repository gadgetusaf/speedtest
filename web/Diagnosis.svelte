<script lang="ts">
  import { GRADES, MANY_IDLE, type Diagnosis, type Level } from "./diagnose.ts";
  import { ms } from "./format.ts";
  import { LIMITED } from "./limit.ts";
  import Mark from "./Mark.svelte";
  import { site } from "./site.ts";
  import Words from "./Words.svelte";

  let { busy, ratings, advice }: Omit<Diagnosis, "headline"> = $props();

  const pinged = site.busyPing ? "busy ping" : "ping";
  const GRADE_LEVEL = { "A+": "Good", A: "Good", B: "Good", C: "Fair", D: "Poor", F: "Poor" } as const;
</script>

<div class={{ cols: true, graded: site.busyPing }}>
  {#if site.busyPing}<div class="grade">
    <h3>Busy-ping grade</h3>
    {#if busy}
      <p class="letter" translate="no">{busy.grade}</p>
      <p class="added">
        <Mark level={GRADE_LEVEL[busy.grade]} />
        <Words text={busy.added < 1 ? "No delay added" : `+${ms(busy.added)} ms ${busy.during === "busy" ? "when" : "while"} ${busy.during}`} />
      </p>
      <ol aria-hidden="true">
        {#each GRADES as [grade] (grade)}<li class={{ on: grade === busy.grade }}>{grade}</li>{/each}
      </ol>
      <p class="note">How much slower everything responds while the connection is working hard.</p>
    {:else}
      <p class="note">Not graded: ping couldn't be measured while the connection was busy.</p>
    {/if}
  </div>{/if}

  <div>
    <h3>Good enough for…</h3>
    <ul class="ratings">
      {#each ratings as r (r.name)}
        <li>
          <span class="name">{r.name}</span>
          <span class="level"><Mark level={r.level} /><Words text={r.level} /></span>
          <span class="note"><Words text={r.why} /></span>
        </li>
      {/each}
    </ul>
  </div>

  <div>
    <h3>What to try</h3>
    {#if advice.length > 0}
      <ol class="advice">
        {#each advice as a (a.title)}
          <li><b>{a.title}</b><span class="note"><Words text={a.detail} /></span></li>
        {/each}
      </ol>
    {:else}
      <!-- A slow download without any advice is one that this site's server held back. -->
      <p class="note">
        <Words text={ratings[0]?.level !== "Good" ? `This test found nothing to fix. ${LIMITED}`
          : busy ? "Nothing to fix. Your connection is fast, steady and holds up when busy."
          : "This test found nothing to fix. Your connection is fast and steady."} />
      </p>
    {/if}
  </div>
</div>

<details>
  <summary>How this is worked out</summary>
  <ul>
    {#if site.busyPing}<li>
      The grade is the ping added while downloading or uploading, whichever is worse:
      {GRADES.map(([grade, limit], i) => (limit === Infinity ? `${grade} from ${GRADES[i - 1]![1]} ms` : `${grade} under ${limit}`)).join(", ")}.
    </li>{:else}<li>Ping can't be measured fairly here while your connection is busy, so calls and games are rated on speed and idle ping alone.</li>{/if}
    <li>Streaming uses Netflix's recommended speeds: 5 Mbps for 1080p and 15 for 4K.</li>
    <li>Video calls look for 4 Mbps each way, and a {pinged} under 150 ms (fair up to 300).</li>
    <li>Games look for 3 Mbps down, 1 up, and a {pinged} under 50 ms (fair up to 150).</li>
    <li>A connection counts as unsteady when about 1 in 20 pings spikes far above the rest. Those before the download count as 20 at most, and are also judged alone: there it takes about 1 in 12, or 1 in 7 if there were fewer than {MANY_IDLE}.</li>
    <li>Ping is measured to this site's server. A game's or call's server may be nearer or farther away.</li>
  </ul>
</details>

<style>
  .cols { display: grid; gap: 1.75rem 3rem; }
  h3, p, ul, ol { margin: 0; padding: 0; }
  h3 { font-size: 0.875rem; font-weight: 400; color: var(--ink-2); margin-bottom: 0.5rem; }
  ul, ol { list-style: none; }
  .letter { font-size: 4.5rem; line-height: 1; font-weight: 600; letter-spacing: -0.03em; }
  .added, .level { display: flex; align-items: center; gap: 0.4rem; font-weight: 600; }
  .added { margin-block: 0.5rem; }
  .note { font-size: 0.875rem; color: var(--ink-2); }
  .grade ol { display: flex; gap: 0.25rem; margin-bottom: 0.6rem; font-size: 0.8125rem; color: var(--ink-2); }
  .grade li { flex: 1; max-width: 2.6rem; text-align: center; border-top: 3px solid var(--grid); padding-top: 0.2rem; }
  .grade li.on { border-color: var(--ink); color: var(--ink); font-weight: 600; }
  .ratings li { display: grid; grid-template-columns: 1fr auto; column-gap: 1rem; padding-block: 0.6rem; border-top: 1px solid var(--grid); }
  .ratings .note { grid-column: 1 / -1; }
  .advice { counter-reset: step; display: grid; gap: 0.9rem; }
  .advice li { counter-increment: step; position: relative; padding-left: 1.75rem; }
  .advice li::before { content: counter(step); position: absolute; left: 0; color: var(--ink-2); font-variant-numeric: tabular-nums; }
  .advice b { display: block; font-weight: 600; }
  details { margin-top: 1.25rem; font-size: 0.875rem; color: var(--ink-2); }
  summary { cursor: pointer; padding-block: 0.6rem; }
  details ul { list-style: disc; padding-left: 1.25rem; max-width: 46rem; }
  @media (min-width: 56rem) {
    .cols { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .graded { grid-template-columns: minmax(0, 4fr) minmax(0, 6fr) minmax(0, 6fr); }
  }
</style>
