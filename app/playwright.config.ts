import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests for behaviour unit tests cannot see (focus, screen flow).
 * WebKit only: it is the engine inside the iOS app's WKWebView.
 *
 * Network calls (Claude proxy, OSRM, Overpass, Nominatim) are replayed
 * from HAR files in e2e/fixtures, so runs are offline, free and
 * deterministic. `npm run test:e2e:record` re-records them against the
 * live services. First run on a new machine: `npx playwright install webkit`.
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    // 5173 = `npm run dev`; the NL proxy only allows CORS from this origin.
    baseURL: "http://localhost:5173",
    ...devices["iPhone 15 Pro"],
    // Central Park, where the HAR fixtures were recorded.
    geolocation: { latitude: 40.7812, longitude: -73.9665 },
    permissions: ["geolocation"],
  },
  projects: [{ name: "webkit", use: { browserName: "webkit" } }],
  webServer: {
    command: "npx vite --port 5173 --strictPort",
    url: "http://localhost:5173",
    reuseExistingServer: true,
  },
});
