import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// The page that the problem finder shows at home. Run from the project's folder with
// `npm run build:home`; Go then puts the result into the finder.
export default defineConfig({
  root: "web/home",
  publicDir: "../public",
  plugins: [svelte()],
  build: {
    outDir: "../../server/cmd/finder/home",
    emptyOutDir: true,
    target: "es2022",
    // The finder's policy allows nothing inside the page itself.
    assetsInlineLimit: 0,
    rollupOptions: { output: { entryFileNames: "home.js", assetFileNames: "[name][extname]", chunkFileNames: "[name].js" } },
  },
  worker: { format: "es", rollupOptions: { output: { entryFileNames: "worker.js" } } },
});
