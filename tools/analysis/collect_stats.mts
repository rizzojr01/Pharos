/**
 * Collects the per-segment stats behind the compare page into a flat CSV for
 * statistical analysis (see analyze_stats.py).
 *
 * Placement is FULL APP PARITY: corner-first DP with the app's turn gain,
 * mandatory corner anchors (CORNER_ANCHOR_DEG), and the cached OSM walkway
 * fork + street crossing anchors (tools/segment_anchors.json) — exactly what
 * tuneDP receives in Plan.svelte.
 *
 * Conditions (all within-segment):
 *   - route: {shortest, smoothest}
 *   - drift: {5 ft (app default granularity), R ft} where R is chosen by
 *     grid search so the MEAN beacon count across segments approximates
 *     Russ's mean hand-placed count. This replaces the old match-Russ-N
 *     mode: it tests comparable beacon budgets WITHOUT constraining the
 *     algorithm to the expert's per-segment answer.
 *
 * Also: walking distance (our routes; Russ's own path length is carried
 * over as a cached reference measurement — his waypoints are never input
 * to the algorithm), beacon counts, and Russ-off-route sensitivity values.
 *
 * Inputs: tools/segments/<segment>_app_output.json (both routes),
 *         tools/segments_constrained/russ_waypoints.json,
 *         tools/segment_anchors.json (cached Overpass forks/crossings),
 *         previous segment_stats.csv (cached len_russ_path_ft; regenerate
 *         with OSRM via OSRM_FOOT_URL if the routes ever change).
 *
 * Output: tools/analysis/segment_stats.csv + collect_meta.json
 *
 * Usage:
 *   node --experimental-strip-types tools/analysis/collect_stats.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  polylineLengthFt,
  tuneDP,
  CORNER_ANCHOR_DEG,
  EARTH_RADIUS_FT,
  TURN_GAIN,
  type LonLat,
} from "../../app/src/lib/beacon.ts";

const DRIFT_APP_FT = 5;
const STEP_FT = 20;
/** Grid for the count-matched drift search. */
const DRIFT_GRID = Array.from({ length: 29 }, (_, i) => 10 + i * 5); // 10..150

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

type AnchorMap = Record<
  string,
  { forksAlongFt: number[]; crossingsAlongFt: number[] }
>;

function placeApp(
  coords: LonLat[],
  driftFt: number,
  anchors: { forksAlongFt: number[]; crossingsAlongFt: number[] } | undefined,
): LonLat[] {
  const anchorsAlongFt = anchors
    ? [...anchors.forksAlongFt, ...anchors.crossingsAlongFt]
    : [];
  return tuneDP(coords, driftFt, {
    stepFt: STEP_FT,
    turnGain: TURN_GAIN,
    cornerThresholdDeg: CORNER_ANCHOR_DEG,
    anchorsAlongFt,
  }).result.beacons.map((b) => [b[0], b[1]] as LonLat);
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
  const anchorMap: AnchorMap = JSON.parse(
    await readFile(join(toolsDir, "segment_anchors.json"), "utf8"),
  );
  // Cached Russ path lengths (route through his waypoints, via OSRM at the
  // original collection time; routes and waypoints are unchanged).
  const prev = await readFile(join(here, "segment_stats.csv"), "utf8");
  const prevRows = prev.trim().split("\n");
  const prevHeader = prevRows[0].split(",");
  const prevIdx = {
    seg: prevHeader.indexOf("segment"),
    russLen: prevHeader.indexOf("len_russ_path_ft"),
  };
  const russLenBySeg = new Map<string, string>(
    prevRows.slice(1).map((r) => {
      const f = r.split(",");
      return [f[prevIdx.seg], f[prevIdx.russLen]];
    }),
  );

  // Load all segments once.
  const segs = [];
  for (const seg of russAll) {
    const out = JSON.parse(
      await readFile(
        join(toolsDir, "segments", `${seg.name}_app_output.json`),
        "utf8",
      ),
    );
    segs.push({
      name: seg.name,
      park: seg.park,
      shortest: out.routeCoords as LonLat[],
      smoothest: out.smoothRouteCoords as LonLat[],
      russ: seg.waypoints.map((w) => [w.lon, w.lat] as LonLat),
      aShort: anchorMap[`${seg.name}/shortest`],
      aSmooth: anchorMap[`${seg.name}/smoothest`],
    });
  }

  // ---- Grid search for the count-matched drift R -------------------------
  const meanRussN =
    segs.reduce((a, s) => a + s.russ.length, 0) / segs.length;
  let bestR = DRIFT_GRID[0];
  let bestGap = Infinity;
  let bestMean = 0;
  for (const r of DRIFT_GRID) {
    let total = 0;
    for (const s of segs) {
      total += placeApp(s.shortest, r, s.aShort).length;
      total += placeApp(s.smoothest, r, s.aSmooth).length;
    }
    const meanCount = total / (segs.length * 2);
    const gap = Math.abs(meanCount - meanRussN);
    if (gap < bestGap) {
      bestGap = gap;
      bestR = r;
      bestMean = meanCount;
    }
  }
  process.stderr.write(
    `count-matched drift R = ${bestR} ft (mean count ${bestMean.toFixed(1)} vs Russ ${meanRussN.toFixed(1)})\n`,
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
      "count_driftR_shortest",
      "count_driftR_smoothest",
      "nn_mean_drift5_shortest",
      "nn_max_drift5_shortest",
      "nn_mean_drift5_smoothest",
      "nn_max_drift5_smoothest",
      "nn_mean_driftR_shortest",
      "nn_max_driftR_shortest",
      "nn_mean_driftR_smoothest",
      "nn_max_driftR_smoothest",
      "russ_offroute_shortest_ft",
      "russ_offroute_smoothest_ft",
    ].join(","),
  ];

  for (const s of segs) {
    const d5short = placeApp(s.shortest, DRIFT_APP_FT, s.aShort);
    const d5smooth = placeApp(s.smoothest, DRIFT_APP_FT, s.aSmooth);
    const dRshort = placeApp(s.shortest, bestR, s.aShort);
    const dRsmooth = placeApp(s.smoothest, bestR, s.aSmooth);

    const nn1 = nn(s.russ, d5short);
    const nn2 = nn(s.russ, d5smooth);
    const nn3 = nn(s.russ, dRshort);
    const nn4 = nn(s.russ, dRsmooth);
    const russLen = russLenBySeg.get(s.name);
    if (!russLen) throw new Error(`no cached Russ path length for ${s.name}`);

    rows.push(
      [
        s.name,
        s.park,
        s.russ.length,
        polylineLengthFt(s.shortest).toFixed(1),
        polylineLengthFt(s.smoothest).toFixed(1),
        russLen,
        d5short.length,
        d5smooth.length,
        dRshort.length,
        dRsmooth.length,
        nn1.mean.toFixed(1),
        nn1.max.toFixed(1),
        nn2.mean.toFixed(1),
        nn2.max.toFixed(1),
        nn3.mean.toFixed(1),
        nn3.max.toFixed(1),
        nn4.mean.toFixed(1),
        nn4.max.toFixed(1),
        offRouteMaxFt(s.russ, s.shortest).toFixed(1),
        offRouteMaxFt(s.russ, s.smoothest).toFixed(1),
      ].join(","),
    );
    process.stderr.write(`  ok ${s.name}\n`);
  }

  await mkdir(here, { recursive: true });
  await writeFile(join(here, "segment_stats.csv"), rows.join("\n") + "\n");
  await writeFile(
    join(here, "collect_meta.json"),
    JSON.stringify(
      {
        driftRFt: bestR,
        meanRussN: Number(meanRussN.toFixed(2)),
        meanCountAtR: Number(bestMean.toFixed(2)),
        stepFt: STEP_FT,
        turnGain: TURN_GAIN,
        cornerThresholdDeg: CORNER_ANCHOR_DEG,
      },
      null,
      2,
    ) + "\n",
  );
  process.stderr.write(
    `Wrote tools/analysis/segment_stats.csv (${rows.length - 1} segments) + collect_meta.json\n`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
