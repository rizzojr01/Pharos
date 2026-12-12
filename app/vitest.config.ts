import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  // Same constant as vite.config.ts; the driver is never active in tests.
  define: {
    __SIMTEST__: "false",
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
