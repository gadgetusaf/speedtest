import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [svelte()],
  build: {
    outDir: "../server/static",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      // The engine is also built on its own, for /bench and for reuse.
      input: { index: "web/index.html", privacy: "web/privacy.html", engine: "engine/index.ts", sw: "web/sw.ts" },
      preserveEntrySignatures: "exports-only",
      output: { entryFileNames: "[name].js" },
    },
  },
  worker: { format: "es" },
  server: { proxy: { "/api": "http://127.0.0.1:8080", "^/privacy$": "http://127.0.0.1:8080" } },
});
