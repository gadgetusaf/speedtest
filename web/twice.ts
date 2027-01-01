/** Leaves out the second click of a double one. The first may have changed what is under the
 * finger: another row to delete, or a button that takes it all back. */
export const once = (act: () => unknown) => (e: MouseEvent) => {
  if (e.detail < 2) act();
};
