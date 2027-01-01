import { svelte } from "@sveltejs/vite-plugin-svelte";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";

/** Puts a smaller copy beside each script and stylesheet, which server/assets.go sends in its
 * place. Go itself has no Brotli. */
const brotli: Plugin = {
  name: "brotli",
  apply: "build",
  writeBundle({ dir }) {
    for (const name of readdirSync(dir!, { recursive: true, encoding: "utf8" })) {
      if (!/\.(js|css)$/.test(name)) continue;
      const plain = readFileSync(join(dir!, name));
      const small = brotliCompressSync(plain);
      if (small.length < plain.length) writeFileSync(join(dir!, `${name}.br`), small);
    }
  },
};

export default defineConfig({
  root: "web",
  plugins: [svelte(), brotli],
  build: {
    outDir: "../server/static",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      // The engine is also built on its own, for /bench and for reuse.
      input: { index: "web/index.html", privacy: "web/privacy.html", engine: "engine/index.ts", sw: "web/sw.ts" },
      preserveEntrySignatures: "exports-only",
      // Other programs ask for the engine by name, and browsers for the worker. The page's own script has
      // its content in its name, so that a browser that has it needn't ask whether it changed.
      output: { entryFileNames: ({ name }) => (name === "engine" || name === "sw" ? "[name].js" : "assets/[name]-[hash].js") },
    },
  },
  worker: { format: "es" },
  server: { proxy: { "/api": "http://127.0.0.1:8080", "^/privacy$": "http://127.0.0.1:8080" } },
});
