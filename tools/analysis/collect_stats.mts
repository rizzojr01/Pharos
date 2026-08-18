/**
 * Collects the per-segment stats behind the compare page into a flat CSV for
 * statistical analysis (see analyze_stats.py).
 *
 * Placement is FULL APP PARITY: corner-first DP with the app's turn gain,
 * mandatory corner anchors (CORNER_ANCHOR_DEG), and the cached OSM walkway
 * fork + street crossing anchors (tools/segment_anchors.json) — exactly what
 * tuneDP receives in Plan.svelte.
 *
 * Two expert sets, analyzed separately (see analyze_stats.py):
 *   Russ     30 segments (15 Central Park + 15 Prospect Park), tools/segments/
 *   Sheldon  16 Central Park V2 test routes, tools/sheldon/
 *
 * Conditions (all within-segment):
 *   - route: {shortest, smoothest}
 *   - drift: {5 ft (app default granularity), R ft} where R is chosen PER
 *     EXPERT SET by grid search so the MEAN beacon count across that set's
 *     segments approximates the expert's mean hand-placed count. This
 *     replaces the old match-N mode: it tests comparable beacon budgets
 *     WITHOUT constraining the algorithm to the expert's per-segment answer.
 *
 * Also: walking distance (our routes; the expert's own path length is the
 * OSRM pedestrian route THROUGH their waypoints — a reference measurement,
 * never an algorithm input), beacon counts, and off-route sensitivity values.
 * Expert path lengths are cached in the previous segment_stats.csv; segments
 * missing from the cache are routed live (network to the OSRM backends).
 *
 * Inputs: tools/segments/<segment>_app_output.json + tools/sheldon/...,
 *         tools/segments_constrained/russ_waypoints.json,
 *         tools/sheldon_waypoints.json,
 *         tools/segment_anchors.json (cached Overpass forks/crossings),
 *         previous segment_stats.csv (cached len_expert_path_ft).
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
import { fetchRoute } from "../../app/src/lib/routing.ts";

const DRIFT_APP_FT = 5;
const STEP_FT = 20;
/** Grid for the count-matched drift search. */
const DRIFT_GRID = Array.from({ length: 29 }, (_, i) => 10 + i * 5); // 10..150

const here = dirname(fileURLToPath(import.meta.url));
const toolsDir = join(here, "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;
function haversineFt(a: LonLat, b: LonLat): number {
  const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  return Math.hypot(
    (b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0),
    (b[1] - a[1]) * DEG_TO_FT,
  );
}

function nn(expert: LonLat[], beacons: LonLat[]) {
  const d = expert.map((p) => Math.min(...beacons.map((b) => haversineFt(p, b))));
  return {
    mean: d.reduce((a, b) => a + b, 0) / d.length,
    max: Math.max(...d),
  };
}

/** Max distance from the expert's waypoints to the route polyline: large
 *  values mean they walked a different path, so beacon agreement is bounded
 *  by route choice, not placement. Used for the path-match sensitivity split. */
function offRouteMaxFt(expert: LonLat[], coords: LonLat[]): number {
  let worst = 0;
  for (const p of expert) {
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

/** Expert's own path: OSRM pedestrian route through their waypoints, summed
 *  leg by leg — same measurement the original Russ collection used. */
async function expertPathLenFt(waypoints: LonLat[]): Promise<number> {
  let total = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const route = await fetchRoute(waypoints[i], waypoints[i + 1], "pedestrian");
    total += polylineLengthFt(route.coords);
    await sleep(200);
  }
  return total;
}

interface ExpertSegment {
  name: string;
  park: string;
  waypoints: Array<{ lat: number; lon: number }>;
  expert: string;
  dir: string;
}

async function main() {
  const russAll: ExpertSegment[] = (
    JSON.parse(
      await readFile(
        join(toolsDir, "segments_constrained", "russ_waypoints.json"),
        "utf8",
      ),
    ) as Array<{ name: string; park: string; waypoints: Array<{ lat: number; lon: number }> }>
  ).map((s) => ({ ...s, expert: "Russ", dir: "segments" }));
  const sheldonAll: ExpertSegment[] = (
    JSON.parse(
      await readFile(join(toolsDir, "sheldon_waypoints.json"), "utf8"),
    ) as Array<{ name: string; park: string; waypoints: Array<{ lat: number; lon: number }> }>
  ).map((s) => ({ ...s, expert: "Sheldon", dir: "sheldon" }));
  const russRobbieAll: ExpertSegment[] = (
    JSON.parse(
      await readFile(join(toolsDir, "russ_robbie_waypoints.json"), "utf8"),
    ) as Array<{ name: string; park: string; waypoints: Array<{ lat: number; lon: number }> }>
  ).map((s) => ({ ...s, expert: "Russ/Robbie", dir: "russ_robbie" }));
  const expertAll = [...russAll, ...sheldonAll, ...russRobbieAll];

  const anchorMap: AnchorMap = JSON.parse(
    await readFile(join(toolsDir, "segment_anchors.json"), "utf8"),
  );

  // Cached expert path lengths (route through their waypoints, via OSRM at
  // collection time; routes and waypoints are unchanged). The pre-Sheldon CSV
  // used the column name len_russ_path_ft.
  const lenBySeg = new Map<string, string>();
  try {
    const prev = await readFile(join(here, "segment_stats.csv"), "utf8");
    const prevRows = prev.trim().split("\n");
    const prevHeader = prevRows[0].split(",");
    const segIdx = prevHeader.indexOf("segment");
    let lenIdx = prevHeader.indexOf("len_expert_path_ft");
    if (lenIdx === -1) lenIdx = prevHeader.indexOf("len_russ_path_ft");
    for (const r of prevRows.slice(1)) {
      const f = r.split(",");
      lenBySeg.set(f[segIdx], f[lenIdx]);
    }
  } catch {
    /* cold cache: all lengths routed live */
  }

  // Load all segments once.
  const segs = [];
  for (const seg of expertAll) {
    const out = JSON.parse(
      await readFile(
        join(toolsDir, seg.dir, `${seg.name}_app_output.json`),
        "utf8",
      ),
    );
    segs.push({
      name: seg.name,
      park: seg.park,
      expert: seg.expert,
      shortest: out.routeCoords as LonLat[],
      smoothest: out.smoothRouteCoords as LonLat[],
      expertPts: seg.waypoints.map((w) => [w.lon, w.lat] as LonLat),
      aShort: anchorMap[`${seg.name}/shortest`],
      aSmooth: anchorMap[`${seg.name}/smoothest`],
    });
  }

  // ---- Per-expert grid search for the count-matched drift R ---------------
  const experts = [...new Set(segs.map((s) => s.expert))];
  const metaByExpert: Record<
    string,
    { driftRFt: number; meanExpertN: number; meanCountAtR: number }
  > = {};
  const rByExpert = new Map<string, number>();
  for (const expert of experts) {
    const es = segs.filter((s) => s.expert === expert);
    const meanN = es.reduce((a, s) => a + s.expertPts.length, 0) / es.length;
    let bestR = DRIFT_GRID[0];
    let bestGap = Infinity;
    let bestMean = 0;
    for (const r of DRIFT_GRID) {
      let total = 0;
      for (const s of es) {
        total += placeApp(s.shortest, r, s.aShort).length;
        total += placeApp(s.smoothest, r, s.aSmooth).length;
      }
      const meanCount = total / (es.length * 2);
      const gap = Math.abs(meanCount - meanN);
      if (gap < bestGap) {
        bestGap = gap;
        bestR = r;
        bestMean = meanCount;
      }
    }
    rByExpert.set(expert, bestR);
    metaByExpert[expert] = {
      driftRFt: bestR,
      meanExpertN: Number(meanN.toFixed(2)),
      meanCountAtR: Number(bestMean.toFixed(2)),
    };
    process.stderr.write(
      `${expert}: count-matched drift R = ${bestR} ft ` +
        `(mean count ${bestMean.toFixed(1)} vs expert ${meanN.toFixed(1)})\n`,
    );
  }

  const rows: string[] = [
    [
      "segment",
      "expert",
      "park",
      "expert_n",
      "len_shortest_ft",
      "len_smoothest_ft",
      "len_expert_path_ft",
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
      "expert_offroute_shortest_ft",
      "expert_offroute_smoothest_ft",
    ].join(","),
  ];

  for (const s of segs) {
    const R = rByExpert.get(s.expert)!;
    const d5short = placeApp(s.shortest, DRIFT_APP_FT, s.aShort);
    const d5smooth = placeApp(s.smoothest, DRIFT_APP_FT, s.aSmooth);
    const dRshort = placeApp(s.shortest, R, s.aShort);
    const dRsmooth = placeApp(s.smoothest, R, s.aSmooth);

    const nn1 = nn(s.expertPts, d5short);
    const nn2 = nn(s.expertPts, d5smooth);
    const nn3 = nn(s.expertPts, dRshort);
    const nn4 = nn(s.expertPts, dRsmooth);
    let expertLen = lenBySeg.get(s.name);
    if (!expertLen) {
      process.stderr.write(`  routing ${s.expert}'s path for ${s.name}...\n`);
      expertLen = (await expertPathLenFt(s.expertPts)).toFixed(1);
      lenBySeg.set(s.name, expertLen);
    }

    rows.push(
      [
        s.name,
        s.expert,
        s.park,
        s.expertPts.length,
        polylineLengthFt(s.shortest).toFixed(1),
        polylineLengthFt(s.smoothest).toFixed(1),
        expertLen,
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
        offRouteMaxFt(s.expertPts, s.shortest).toFixed(1),
        offRouteMaxFt(s.expertPts, s.smoothest).toFixed(1),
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
        experts: metaByExpert,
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
