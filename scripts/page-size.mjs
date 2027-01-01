// Fails if the script that must arrive before the Start button shows has grown too big.
// Run it after `npm run build`.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

/** In bytes with gzip. On a slow line of 0.5 Mbps, each 6000 take a tenth of a second. */
const LIMIT = 82_000;

const site = new URL("../server/static/", import.meta.url);
const page = readFileSync(new URL("index.html", site), "utf8");
// Vite names the script and all it can't start without. The tools aren't among them: web/load.ts gets those later.
const scripts = [...page.matchAll(/(?:src|href)="\/([^"]+\.js)"/g)].map((m) => m[1]);
if (!scripts.length) throw new Error("server/static/index.html names no script");
const sizes = scripts.map((name) => ({ name, size: gzipSync(readFileSync(new URL(name, site)), { level: 9 }).length }));
const total = sizes.reduce((sum, s) => sum + s.size, 0);
for (const { name, size } of sizes) console.log(`${String(size).padStart(7)}  ${name}`);
console.log(`${String(total).padStart(7)}  before the Start button, of at most ${LIMIT}`);
if (total > LIMIT) {
  console.error(`
The page's first script is ${total - LIMIT} bytes too big. People on slow lines wait for all of it before they can start a test.
- Is something only for the tools? Import it from web/Tools.svelte or what that uses, not from web/App.svelte.
  A single import of a tool's file from App.svelte brings in that whole file.
- Is it needed before a test? Then raise LIMIT in scripts/page-size.mjs, and say why in the commit.`);
  process.exit(1);
}
