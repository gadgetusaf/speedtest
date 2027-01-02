<script lang="ts">
  /** Text that changes while it is on the page. A browser that translates the page puts its own
   * text in place of ours, and what we write later would never be seen. So each change brings a
   * new element, which the browser translates like the first. */
  let { text }: { text: string } = $props();
</script>

{#key text}<span>{text}</span>{/key}

<style>
  /* If the text is made anew between pressing and letting go, there would be no click. */
  :global(:is(button, summary, a)) span { pointer-events: none; }
</style>
