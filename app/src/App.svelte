<script lang="ts">
  import Plan from "./Plan.svelte";
  import Navigate from "./Navigate.svelte";
  import TestLogs from "./TestLogs.svelte";
  import { liveAnnouncement } from "./lib/a11y";
  import { clearCurrentTrip, loadCurrentTrip, saveCurrentTrip, type Trip } from "./lib/storage";
  import { setNetCapture } from "./lib/netLog";
  import { testModeStore } from "./lib/testMode";

  type Screen = "plan" | "navigate" | "logs";

  let screen = $state<Screen>("plan");
  let trip = $state<Trip | null>(null);
  let live = $state("");
  // Set when the user explicitly chose aware mode (no route). Guards the
  // cold-boot rehydrate below so a slow storage read can't resurrect an
  // old trip mid-aware-session and auto-start navigation.
  let awareChosen = false;

  liveAnnouncement.subscribe((m) => (live = m));

  // Test mode (T1.9): while the flag is on, every server exchange is also
  // saved on the device (lib/netLog.ts). Off = the original fetch.
  testModeStore.subscribe((on) => {
    setNetCapture(on);
    // The Test logs tab exists only in test mode (T3.3).
    if (!on && screen === "logs") screen = "plan";
  });

  // Cold-boot: rehydrate the last cached trip so users returning to the app
  // see it on the Navigate tab.
  void loadCurrentTrip().then((t) => {
    if (t && !trip && !awareChosen) trip = t;
  });

  // Simulator driver (VITE_SIMTEST=1 builds only; see lib/simTest.ts):
  // `load-trip` does what a successful plan does -- store the trip and open
  // Navigate, which then auto-starts.
  if (__SIMTEST__) {
    void import("./lib/simTest").then((m) => m.registerSimHooks({
      loadTrip: async (t) => {
        awareChosen = false;
        await saveCurrentTrip(t);
        trip = t;
        screen = "navigate";
      },
      appState: () => ({ screen, hasTrip: trip != null }),
      openLogs: () => {
        if (!$testModeStore) return false;
        screen = "logs";
        return true;
      },
    }));
  }
</script>

<main>
  <nav class="topbar" aria-label="Primary">
    <button type="button" class:active={screen === "plan"}
            onclick={() => (screen = "plan")}>Plan</button>
    <button type="button" class:active={screen === "navigate"}
            onclick={() => (screen = "navigate")}>Navigate</button>
    {#if $testModeStore}
      <button type="button" class:active={screen === "logs"}
              onclick={() => (screen = "logs")}>Test logs</button>
    {/if}
  </nav>

  {#if screen === "plan"}
    <Plan
      onPlanned={(t) => { awareChosen = false; trip = t; screen = "navigate"; }}
      onPlanFailed={() => {
        // A failed plan replaces nothing -- and must not leave the previous
        // route loaded as if it were the new one. Drop it (memory + cache)
        // so the Navigate tab says "no route" instead of silently
        // auto-starting last time's walk.
        trip = null;
        void clearCurrentTrip();
      }}
      onAware={() => { awareChosen = true; trip = null; screen = "navigate"; }}
    />
  {:else if screen === "logs" && $testModeStore}
    <TestLogs />
  {:else}
    <Navigate bind:trip onExit={() => (screen = "plan")} />
  {/if}

  <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {live}
  </div>
</main>

<style>
  main {
    min-height: 100vh;
    padding-bottom: max(env(safe-area-inset-bottom), 0.5rem);
    padding-left: env(safe-area-inset-left);
    padding-right: env(safe-area-inset-right);
  }
  /* Sticky top switcher: carries the safe-area top inset itself so it
     stays under the Dynamic Island with its own (translucent) background
     when the page scrolls. */
  .topbar {
    display: flex;
    gap: 4px;
    padding: calc(0.5rem + env(safe-area-inset-top)) 0.75rem 0.5rem;
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    background: color-mix(in srgb, var(--bg) 86%, transparent);
    -webkit-backdrop-filter: saturate(180%) blur(14px);
    backdrop-filter: saturate(180%) blur(14px);
    z-index: 1100; /* above Leaflet panes/controls (Leaflet uses up to ~1000) */
  }
  .topbar button {
    flex: 1;
    min-height: 2.75rem;
    border: none;
    background: var(--surface-2);
    color: var(--text);
    border-radius: var(--radius-s);
    font-family: inherit;
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .topbar button:active {
    background: var(--border);
  }
  .topbar button.active {
    background: var(--accent);
    color: var(--on-accent);
  }
  .topbar button.active:active {
    background: var(--accent-press);
  }
  .sr-only {
    position: absolute;
    width: 1px; height: 1px;
    padding: 0; margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
</style>
