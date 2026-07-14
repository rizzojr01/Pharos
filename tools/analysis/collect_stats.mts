/**
 * Collects the per-segment stats behind the compare page into a flat CSV for
 * statistical analysis (see analyze_stats.py):
 *
 *   - nearest distance from each Russ waypoint to our beacons, per condition:
 *       {app drift-5, match-Russ-N} x {shortest, smoothest}   (mean + max)
 *   - walking distance: our shortest and smoothest routes, plus Russ's own
 *       path length (reconstructed by routing through his waypoints). The
 *       reconstruction DESCRIBES the path he suggested so we can measure it
 *       -- it is a reference value, never an input to or variant of the
 *       Pharos algorithm, which only ever sees start/end.
 *   - beacon counts: ours at drift 5 per route vs Russ's N
 *
 * Inputs: tools/segments/<segment>_app_output.json (both routes),
 *         tools/segments_constrained/russ_waypoints.json,
 *         OSRM foot-distance server to reconstruct Russ's path
 *         (OSRM_FOOT_URL, default http://localhost:5001/route/v1/foot).
 *
 * Output: tools/analysis/segment_stats.csv
 *
 * Usage:
 *   node --experimental-strip-types tools/analysis/collect_stats.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  placeBeaconsDP,
  polylineLengthFt,
  tuneDP,
  EARTH_RADIUS_FT,
  type LonLat,
} from "../../app/src/lib/beacon.ts";

const DRIFT_FT = 5;
const STEP_FT = 20;
const OSRM_FOOT =
  process.env.OSRM_FOOT_URL ?? "http://localhost:5001/route/v1/foot";

const here = dirname(fileURLToPath(import.meta.url));
const toolsDir = join(here, "..");

const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;
function haversineFt(a: LonLat, b: LonLat): number {
  const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  return Math.hypot(
    (b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0),
    (b[1] - a[1]) * DEG_TO_FT,
  );
}

function nn(russ: LonLat[], beacons: LonLat[]) {
  const d = russ.map((p) => Math.min(...beacons.map((b) => haversineFt(p, b))));
  return {
    mean: d.reduce((a, b) => a + b, 0) / d.length,
    max: Math.max(...d),
  };
}

/** Max distance from Russ's waypoints to the route polyline: large values
 *  mean he walked a different path, so beacon agreement is bounded by route
 *  choice, not placement. Used for the path-match sensitivity split. */
function offRouteMaxFt(russ: LonLat[], coords: LonLat[]): number {
  let worst = 0;
  for (const p of russ) {
    let best = Infinity;
    const lat0 = (p[1] * Math.PI) / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    for (let i = 0; i < coords.length - 1; i++) {
      const a = coords[i];
      const b = coords[i + 1];
      const ax = (a[0] - p[0]) * sx;
      const ay = (a[1] - p[1]) * sy;
      const bx = (b[0] - p[0]) * sx;
      const by = (b[1] - p[1]) * sy;
      const dx = bx - ax;
      const dy = by - ay;
      const t =
        dx * dx + dy * dy === 0
          ? 0
          : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

function beaconsAtDrift(coords: LonLat[]): LonLat[] {
  return tuneDP(coords, DRIFT_FT, { stepFt: STEP_FT }).result.beacons.map(
    (b) => [b[0], b[1]] as LonLat,
  );
}

function beaconsAtN(coords: LonLat[], n: number): LonLat[] {
  return placeBeaconsDP(coords, { maxCount: n, stepFt: STEP_FT }).beacons.map(
    (b) => [b[0], b[1]] as LonLat,
  );
}

/** Length of Russ's suggested path, reconstructed by snapping the walk
 *  through his waypoints to the footpath network. Reference measurement of
 *  HIS route -- not a Pharos routing mode. */
async function russPathLenFt(points: LonLat[]): Promise<number> {
  const coordStr = points.map((p) => `${p[0]},${p[1]}`).join(";");
  const url = `${OSRM_FOOT}/${coordStr}?overview=full&geometries=geojson&continue_straight=false`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`OSRM HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.code !== "Ok" || !data.routes?.length) {
    throw new Error(`OSRM error: ${data.message ?? data.code}`);
  }
  const coords = (data.routes[0].geometry.coordinates as number[][]).map(
    (c) => [c[0], c[1]] as LonLat,
  );
  return polylineLengthFt(coords);
}

async function main() {
  const russAll: Array<{
    name: string;
    park: string;
    waypoints: Array<{ lat: number; lon: number }>;
  }> = JSON.parse(
    await readFile(
      join(toolsDir, "segments_constrained", "russ_waypoints.json"),
      "utf8",
    ),
  );

  const rows: string[] = [
    [
      "segment",
      "park",
      "russ_n",
      "len_shortest_ft",
      "len_smoothest_ft",
      "len_russ_path_ft",
      "count_drift5_shortest",
      "count_drift5_smoothest",
      "nn_mean_drift5_shortest",
      "nn_max_drift5_shortest",
      "nn_mean_drift5_smoothest",
      "nn_max_drift5_smoothest",
      "nn_mean_matchN_shortest",
      "nn_max_matchN_shortest",
      "nn_mean_matchN_smoothest",
      "nn_max_matchN_smoothest",
      "russ_offroute_shortest_ft",
      "russ_offroute_smoothest_ft",
    ].join(","),
  ];

  for (const seg of russAll) {
    const out = JSON.parse(
      await readFile(
        join(toolsDir, "segments", `${seg.name}_app_output.json`),
        "utf8",
      ),
    );
    const shortest: LonLat[] = out.routeCoords;
    const smooth: LonLat[] = out.smoothRouteCoords;
    const russPts: LonLat[] = seg.waypoints.map(
      (w) => [w.lon, w.lat] as LonLat,
    );
    const n = russPts.length;

    const d5short = beaconsAtDrift(shortest);
    const d5smooth = beaconsAtDrift(smooth);
    const nShort = beaconsAtN(shortest, n);
    const nSmooth = beaconsAtN(smooth, n);

    const nn1 = nn(russPts, d5short);
    const nn2 = nn(russPts, d5smooth);
    const nn3 = nn(russPts, nShort);
    const nn4 = nn(russPts, nSmooth);

    rows.push(
      [
        seg.name,
        seg.park,
        n,
        polylineLengthFt(shortest).toFixed(1),
        polylineLengthFt(smooth).toFixed(1),
        (await russPathLenFt(russPts)).toFixed(1),
        d5short.length,
        d5smooth.length,
        nn1.mean.toFixed(1),
        nn1.max.toFixed(1),
        nn2.mean.toFixed(1),
        nn2.max.toFixed(1),
        nn3.mean.toFixed(1),
        nn3.max.toFixed(1),
        nn4.mean.toFixed(1),
        nn4.max.toFixed(1),
        offRouteMaxFt(russPts, shortest).toFixed(1),
        offRouteMaxFt(russPts, smooth).toFixed(1),
      ].join(","),
    );
    process.stderr.write(`  ok ${seg.name}\n`);
  }

  await mkdir(here, { recursive: true });
  await writeFile(join(here, "segment_stats.csv"), rows.join("\n") + "\n");
  process.stderr.write(`Wrote tools/analysis/segment_stats.csv (${rows.length - 1} segments)\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
