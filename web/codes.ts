// The codes that links carry after the #, which is never sent to the server. Apart from the tools
// they are for, as the page looks for them before it has loaded those.

/** No I, L, O or U, which are easily misread. */
export const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const MOVE = "#move=";
export const HELP = "#help=";
export const HOME = "#home=";
const tidy = (typed: string) => typed.toUpperCase().replace(/[\s\-–—]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

/** 16 letters and numbers, for moving tests and for help. Null if it isn't one. */
export function readCode(typed: string): string | null {
  const code = tidy(typed);
  return code.length === 16 && [...code].every((c) => LETTERS.includes(c)) ? code : null;
}
/** A home's key as it is kept: 26 letters and numbers. Null if it isn't one. */
export function readKey(typed: string): string | null {
  const from = typed.lastIndexOf(HOME); // people paste the whole link too
  const key = tidy(from < 0 ? typed : typed.slice(from + HOME.length));
  return key.length === 26 && [...key].every((c) => LETTERS.includes(c)) && key[0]! <= "7" ? key : null;
}

// Undefined if the address has no such code; null if it has a broken one.
export const moveFrom = (hash: string) => (hash.startsWith(MOVE) ? readCode(hash.slice(MOVE.length)) : undefined);
export const helpFrom = (hash: string) => (hash.startsWith(HELP) ? readCode(hash.slice(HELP.length)) : undefined);
export const homeFrom = (hash: string) => (hash.startsWith(HOME) ? readKey(hash) : undefined);

/** Where tools keep what only they read. */
export const HOMES_KEY = "speedtest.homes";
export const WALK_KEY = "speedtest.walk";
