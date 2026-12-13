import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  // Same constant as vite.config.ts; the driver is never active in tests.
  define: {
    __SIMTEST__: "false",
    __GIT_SHA__: JSON.stringify("test"),
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
