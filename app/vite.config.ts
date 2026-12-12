import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  // Simulator driver (src/lib/simTest.ts): a build-time constant, true only
  // for `VITE_SIMTEST=1 npm run build`, so normal bundles drop the driver.
  define: {
    __SIMTEST__: JSON.stringify(process.env.VITE_SIMTEST === "1"),
  },
  server: {
    host: true,
    port: 5173,
  },
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: true,
    assetsInlineLimit: 0,
  },
});
