// A chart's reading follows the pointer. A finger has to lift to let you see it,
// so after a touch the reading stays until the next tap somewhere else. If the
// finger turns out to scroll the page, `onpointercancel` closes it.

/** For `onpointerleave`: closes the reading, unless a finger just lifted. */
export const leave = (close: () => void) => (e: PointerEvent) => {
  if (e.pointerType !== "touch") close();
};

/** How far the pointer is from the chart's left edge. Browsers disagree on `offsetX` over a line or bar inside it. */
export const across = (e: PointerEvent) => e.clientX - (e.currentTarget as Element).getBoundingClientRect().left;

/**
 * For `onkeydown`: where the reading goes, from 0 to `last`; null closes it. With
 * nothing read yet, an arrow starts at the end it comes from, or steps from `from`.
 */
export function steer(e: KeyboardEvent, at: number | null, last: number, step = 1, from: number | null = null): number | null {
  if (e.key === "Escape") return null;
  // Alt or Command with an arrow is the browser's Back.
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return at;
  e.preventDefault();
  if (e.key === "Home") return 0;
  if (e.key === "End") return last;
  const [start, by] = [at ?? from, e.key === "ArrowLeft" ? -step : step];
  if (start === null) return by < 0 ? last : 0;
  return Math.max(0, Math.min(last, start + by));
}

/** For `{@attach}`: a press outside the element closes the reading. */
export const outside = (close: () => void) => (node: Element) => {
  const press = (e: PointerEvent) => {
    if (!node.contains(e.target as Node)) close();
  };
  addEventListener("pointerdown", press);
  return () => removeEventListener("pointerdown", press);
};
