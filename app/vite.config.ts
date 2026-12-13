import { execSync } from "node:child_process";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// Test mode (src/lib/testLog.ts) stamps every session's meta record with the
// commit the bundle was built from ("+dirty" when the tree had changes).
function gitSha(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString().trim();
    const dirty = execSync("git status --porcelain", { stdio: ["ignore", "pipe", "ignore"] })
      .toString().trim() !== "";
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return "unknown";
  }
}

export default defineConfig({
  plugins: [svelte()],
  // Simulator driver (src/lib/simTest.ts): a build-time constant, true only
  // for `VITE_SIMTEST=1 npm run build`, so normal bundles drop the driver.
  define: {
    __SIMTEST__: JSON.stringify(process.env.VITE_SIMTEST === "1"),
    __GIT_SHA__: JSON.stringify(gitSha()),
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
