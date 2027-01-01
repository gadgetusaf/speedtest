/** Leaves out the second click of a double one. The first may have changed what is under the
 * finger: another row to delete, or a button that takes it all back. */
export const once = (act: () => unknown) => (e: MouseEvent) => {
  if (e.detail < 2) act();
};
/** Holding Enter presses a button again and again, which would stop what the first press started. */
export const held = (e: KeyboardEvent) => { if (e.repeat && e.key === "Enter") e.preventDefault(); };
