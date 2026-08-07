/**
 * Runs the Pharos app's EXACT in-app beacon placement for the 30 point-to-point
 * route segments in tools/segment_routes.json (Zipei's processed_routes_direct
 * package: 15 Central Park + 15 Prospect Park GPX segment start/ends).
 *
 * Pipeline mirrors app/src/Plan.svelte:plan(), identical to run_beacons.mts /
 * gen_prospect_beacons.mts:
 *   1. route   = fetchRoute(start, end, "pedestrian")   // OSRM-foot -> Valhalla fallback
 *   2. tune    = autotune(route.coords, driftFt=5, { stepFt: 20 })
 *   3. beacons = tune.result.beacons                     // [lon, lat] tuples
 *
 * It imports the app's ACTUAL modules (app/src/lib/beacon.ts + routing.ts), so
 * the placed beacons are byte-identical to what the app produces in-app.
 *
 * Output format matches tools/prospect/ (the previous deliverable):
 *
 *   tools/segments/<segment_id>_startstop.json    start/stop locations (app input)
 *   tools/segments/<segment_id>_app_output.json   routed path + placed beacons
 *
 * ...plus aggregates:
 *
 *   segment_routes_out.json        all 30 start-stops (drop-in routes.json shape)
 *   segment_beacons_output.json    full structured result per segment
 *   segment_beacons_output.csv     flat rows: route,beacon_index,lat,lon,is_endpoint
 *   segment_beacons_output.txt     human-readable per-segment list + summary
 *
 * Requires network egress to the OSM routing backends used by routing.ts:
 *   pharos-osrm.fly.dev        (self-hosted distance-true OSRM foot, primary;
 *                               override with OSRM_FOOT_URL for local Docker)
 *   routing.openstreetmap.de   (OSRM foot, fallback)
 *   valhalla1.openstreetmap.de (Valhalla pedestrian, fallback)
 *
 * Usage:
 *   node --experimental-strip-types tools/run_segment_beacons.mts
 *   node --experimental-strip-types tools/run_segment_beacons.mts \
 *     --routes tools/sheldon_routes.json --out tools/sheldon
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  autotune,
  haversineFt,
  polylineLengthFt,
  type LonLat,
  type TuneResult,
} from "../app/src/lib/beacon.ts";
import { fetchRoute, type RouteResult } from "../app/src/lib/routing.ts";

const DRIFT_FT = 5; // Plan.svelte default ("Maximum drift")
const STEP_FT = 20; // Plan.svelte default resample step

const here = dirname(fileURLToPath(import.meta.url));

function argValue(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const routesFile = argValue("--routes", join(here, "segment_routes.json"));
const outDir = argValue("--out", join(here, "segments"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Route {
  name: string;
  park: string;
  start: LonLat;
  end: LonLat;
}

interface Trip {
  name: string;
  park: string;
  start: LonLat;
  end: LonLat;
  route: RouteResult;
  /** Turn-penalized "smoothest" variant of the same trip (pedestrian-smooth
   *  profile), kept alongside for the comparison page. Null if unavailable. */
  smoothRoute: RouteResult | null;
  routeLenFt: number;
  straightFt: number;
  tune: TuneResult & { beaconCount: number };
  error?: string;
}

/** Re-attempt fetchRoute on transient public-server failures. Routing is
 *  deterministic, so retries return identical geometry. */
async function routeWithRetry(
  r: Route,
  profile: "pedestrian" | "pedestrian-smooth",
  attempts = 3,
) {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchRoute(r.start, r.end, profile);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(1000 * 2 ** i);
    }
  }
  throw lastErr;
}

// --- Output shapes (same as tools/prospect/) -------------------------------- //
function startStop(t: Trip) {
  // Same schema as tools/routes.json: coordinates are [lon, lat].
  return { name: t.name, start: t.start, end: t.end };
}

function appOutput(t: Trip) {
  return {
    name: t.name,
    backend: t.route.backend,
    routeLenFt: t.routeLenFt,
    straightLineFt: t.straightFt,
    osrmDistanceFt: t.route.distanceFt,
    beaconCount: t.tune.beaconCount,
    driftFt: t.tune.driftFt,
    angleDeg: t.tune.angleDeg,
    maxChordFt: t.tune.maxChordFt,
    minSpacingFt: t.tune.minSpacingFt,
    beacons: t.tune.result.beacons.map((b) => [b[0], b[1]] as LonLat), // [lon, lat]
    routeCoords: t.route.coords.map((c) => [c[0], c[1]] as LonLat), // routed polyline [lon, lat]
    smoothRouteCoords:
      t.smoothRoute?.coords.map((c) => [c[0], c[1]] as LonLat) ?? null,
    smoothRouteLenFt: t.smoothRoute
      ? polylineLengthFt(t.smoothRoute.coords)
      : null,
  };
}

function toCsv(trips: Trip[]): string {
  const lines = ["route,beacon_index,lat,lon,is_endpoint"];
  for (const t of trips) {
    const bs = t.tune.result.beacons;
    bs.forEach((b, i) => {
      const endpoint = i === 0 || i === bs.length - 1 ? "1" : "0";
      // b is [lon, lat]; emit lat,lon to match the source sheet's column order.
      lines.push(`"${t.name}",${i},${b[1]},${b[0]},${endpoint}`);
    });
  }
  return lines.join("\n") + "\n";
}

function toTxt(trips: Trip[], failed: Route[]): string {
  const out: string[] = [];
  out.push("Pharos in-app beacon placement -- 30 processed route segments (15 Central Park + 15 Prospect Park)");
  out.push(`(pedestrian route -> autotune, ${DRIFT_FT} ft drift, ${STEP_FT} ft step)`);
  out.push("Start/stop and beacons listed as lat, lon (same order as the source sheet).");
  out.push("=".repeat(78));
  for (const t of trips) {
    const b = t.tune;
    out.push("");
    out.push(`### ${t.name}`);
    out.push(
      `  start ${t.start[1].toFixed(6)}, ${t.start[0].toFixed(6)}  ->  ` +
        `end ${t.end[1].toFixed(6)}, ${t.end[0].toFixed(6)}  ` +
        `(straight ${Math.round(t.straightFt)} ft)`,
    );
    out.push(
      `  route ${Math.round(t.routeLenFt)} ft via ${t.route.backend} | ` +
        `${b.beaconCount} beacons | worst drift ${b.driftFt.toFixed(1)} ft | ` +
        `angle ${b.angleDeg}°, cap ${b.maxChordFt ?? "none"}, ` +
        `min-spacing ${b.minSpacingFt ?? "none"}`,
    );
    b.result.beacons.forEach((bc, i) => {
      out.push(`  ${String(i + 1).padStart(2)}. ${bc[1].toFixed(6)}, ${bc[0].toFixed(6)}`);
    });
  }
  for (const r of failed) {
    out.push("");
    out.push(`### ${r.name}`);
    out.push("  ERROR: routing failed");
  }
  out.push("");
  out.push("=".repeat(78));
  const total = trips.reduce((s, t) => s + t.tune.beaconCount, 0);
  out.push(
    `Summary: ${trips.length}/${trips.length + failed.length} routed; ` +
      `${total} beacons total; mean ${(total / Math.max(trips.length, 1)).toFixed(1)} per segment.`,
  );
  return out.join("\n") + "\n";
}

async function main() {
  const routes: Route[] = JSON.parse(await readFile(routesFile, "utf8"));
  process.stderr.write(
    `Routing + placing beacons for ${routes.length} segments ` +
      `(drift=${DRIFT_FT}ft, step=${STEP_FT}ft)...\n`,
  );

  const trips: Trip[] = [];
  const failed: Route[] = [];
  for (const r of routes) {
    try {
      const route = await routeWithRetry(r, "pedestrian");
      // Best-effort: the smooth overlay is informative, not load-bearing.
      const smoothRoute = await routeWithRetry(r, "pedestrian-smooth").catch(
        () => null,
      );
      const tune = autotune(route.coords, DRIFT_FT, { stepFt: STEP_FT });
      trips.push({
        ...r,
        route,
        smoothRoute,
        routeLenFt: polylineLengthFt(route.coords),
        straightFt: haversineFt(r.start, r.end),
        tune,
      });
      process.stderr.write(
        `  ok  ${r.name}: ${tune.beaconCount} beacons, ` +
          `drift ${tune.driftFt.toFixed(1)}ft (${route.backend})\n`,
      );
    } catch (err) {
      failed.push(r);
      process.stderr.write(`  ERR ${r.name}: ${(err as Error).message}\n`);
    }
    await sleep(300); // be polite to the public OSM servers
  }

  await mkdir(outDir, { recursive: true });

  // Per-segment: the two files, same as tools/prospect/trip_NN_*.
  for (const t of trips) {
    await writeFile(
      join(outDir, `${t.name}_startstop.json`),
      JSON.stringify(startStop(t), null, 2) + "\n",
    );
    await writeFile(
      join(outDir, `${t.name}_app_output.json`),
      JSON.stringify(appOutput(t), null, 2) + "\n",
    );
  }

  // Aggregates (mirror tools/prospect/ so they're directly comparable).
  await writeFile(
    join(outDir, "segment_routes_out.json"),
    JSON.stringify(trips.map(startStop), null, 2) + "\n",
  );
  await writeFile(
    join(outDir, "segment_beacons_output.json"),
    JSON.stringify(trips.map(appOutput), null, 2) + "\n",
  );
  await writeFile(join(outDir, "segment_beacons_output.csv"), toCsv(trips));
  const txt = toTxt(trips, failed);
  await writeFile(join(outDir, "segment_beacons_output.txt"), txt);

  process.stderr.write(
    `\nWrote ${trips.length * 2} per-segment files + 4 aggregates to tools/segments/\n\n`,
  );
  process.stdout.write(txt);
}

await main();
