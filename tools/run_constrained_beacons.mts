/**
 * Count-constrained re-run of the Pharos beacon placement for the 30
 * processed_routes_direct segments, targeting the SAME number of beacons that
 * Russ hand-placed for each segment (his GPX waypoints, from Zipei's package).
 *
 * The question this answers: if we force the pharos algorithm to place exactly
 * N beacons (N = Russ's waypoint count for that segment), does it put them in
 * roughly the same places Russ did?
 *
 * Two count-constrained methods are compared (both from app/src/lib/beacon.ts):
 *   dp     placeBeaconsDP with maxCount=N -- corner-first Douglas-Peucker,
 *          adds beacons at the worst-deviation samples (turn apexes) first.
 *          Also available in-app via the Plan screen's "Corner-first" toggle.
 *   greedy the app's placeBeacons -> enforceMinSpacing walk, with the
 *          (angle x min-spacing) grid swept finely and the combo picked whose
 *          beacon count matches Russ's exactly (smallest drift as tie-break).
 * Endpoints stay pinned in both, matching Russ's start/stop waypoints.
 *
 * No network needed: routed polylines are reused from the previous run's
 * tools/segments/<segment>_app_output.json (see run_segment_beacons.mts).
 *
 * Inputs:
 *   tools/segment_routes.json                          segment start/ends
 *   tools/segments/<segment>_app_output.json           routeCoords + old beacons
 *   $RUSS_DIR/<park>/csv/<segment>.csv                 Russ's waypoints
 *     (default RUSS_DIR: ~/Downloads/processed_routes_direct)
 *
 * Outputs (tools/segments_constrained/):
 *   <segment>_constrained.json      params, beacons, metrics vs Russ
 *   russ_waypoints.json             Russ's waypoints extracted into the repo
 *   constrained_beacons_output.json full structured result per segment
 *   constrained_beacons_output.csv  flat rows: route,beacon_index,lat,lon,is_endpoint
 *   constrained_beacons_output.txt  human-readable per-segment comparison
 *
 * (The public compare_beacons.html page is generated separately by
 *  gen_compare_page.mts and shows only app-parity options.)
 *
 * Usage:
 *   node --experimental-strip-types tools/run_constrained_beacons.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  chordDriftFt,
  enforceMinSpacing,
  haversineFt,
  placeBeacons,
  placeBeaconsDP,
  polylineLengthFt,
  EARTH_RADIUS_FT,
  type BeaconResult,
  type LonLat,
} from "../app/src/lib/beacon.ts";

const STEP_FT = 20; // Plan.svelte default resample step (same as prior runs)
/** Corner bias for the turn-weighted DP variant: 1.5 is the smallest gain
 *  that marks the 81 St gatehouse corner within Russ's 5-beacon budget. */
const TURN_GAIN = 1.5;

const here = dirname(fileURLToPath(import.meta.url));
const segmentsDir = join(here, "segments");
const outDir = join(here, "segments_constrained");
const RUSS_DIR =
  process.env.RUSS_DIR ?? join(homedir(), "Downloads", "processed_routes_direct");

// --- Types ------------------------------------------------------------------ //
interface Route {
  name: string;
  park: string;
  start: LonLat;
  end: LonLat;
}

interface RussWaypoint {
  lat: number;
  lon: number;
  name: string;
  description: string;
}

interface ConstrainedPick {
  angleDeg: number;
  minSpacingFt: number | null;
  driftFt: number;
  beaconCount: number;
  result: BeaconResult;
}

interface SegmentReport {
  name: string;
  park: string;
  routeLenFt: number;
  routeCoords: LonLat[];
  /** Turn-penalized "smoothest" route for the same start/end (overlay only;
   *  beacons are placed on the shortest route). Null if the smooth profile
   *  wasn't available when run_segment_beacons.mts last ran. */
  smoothRouteCoords: LonLat[] | null;
  smoothRouteLenFt: number | null;
  russ: RussWaypoint[];
  /** Corner-first Douglas-Peucker, constrained to exactly Russ's count. */
  dp: { beacons: LonLat[]; driftFt: number; beaconCount: number };
  /** DP with turn-angle bias (deviation x turn factor) at the same count:
   *  spends the budget on sharp corners over gentle arcs. */
  dpTurn: { beacons: LonLat[]; driftFt: number; beaconCount: number };
  /** Corner-first DP at the same count, placed on the SMOOTHEST route --
   *  what the app produces when the user picks "Smoothest". Null when no
   *  smooth route was captured. */
  dpSmooth: { beacons: LonLat[]; driftFt: number; beaconCount: number } | null;
  /** Greedy walk with params swept to hit Russ's count. */
  constrained: ConstrainedPick;
  old: { beaconCount: number; beacons: LonLat[]; driftFt: number };
  metrics: {
    targetCount: number;
    exactMatch: boolean;
    /** i-th DP beacon vs i-th Russ waypoint */
    dpOrderedMeanFt: number;
    dpOrderedMaxFt: number;
    /** each Russ waypoint -> nearest DP beacon */
    nnRussToDpMeanFt: number;
    nnRussToDpMaxFt: number;
    /** i-th turn-weighted DP beacon vs i-th Russ waypoint */
    dpTurnOrderedMeanFt: number;
    dpTurnOrderedMaxFt: number;
    /** each Russ waypoint -> nearest turn-weighted DP beacon */
    nnRussToDpTurnMeanFt: number;
    nnRussToDpTurnMaxFt: number;
    /** each Russ waypoint -> nearest smooth-route DP beacon (null without a
     *  smooth route) */
    nnRussToDpSmoothMeanFt: number | null;
    nnRussToDpSmoothMaxFt: number | null;
    /** i-th greedy-constrained beacon vs i-th Russ waypoint (counts match) */
    orderedMeanFt: number | null;
    orderedMaxFt: number | null;
    /** each Russ waypoint -> nearest greedy-constrained beacon */
    nnRussToNewMeanFt: number;
    nnRussToNewMaxFt: number;
    /** each Russ waypoint -> nearest old (unconstrained) beacon */
    nnRussToOldMeanFt: number;
    nnRussToOldMaxFt: number;
    /** how far Russ's waypoints stray from OUR routed polyline -- large values
     *  mean OSRM took a different path than Russ walked, so beacon placement
     *  can't possibly agree there */
    russOffRouteMaxFt: number;
  };
}

// --- Russ waypoint CSV parsing ----------------------------------------------- //
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

async function loadRussWaypoints(r: Route): Promise<RussWaypoint[]> {
  const path = join(RUSS_DIR, r.park, "csv", `${r.name}.csv`);
  const text = await readFile(path, "utf8");
  const lines = text.trim().split("\n");
  const header = parseCsvLine(lines[0]);
  const iLat = header.indexOf("lat");
  const iLon = header.indexOf("lon");
  const iName = header.indexOf("name");
  const iDesc = header.indexOf("description");
  return lines.slice(1).map((line) => {
    const f = parseCsvLine(line);
    return {
      lat: Number(f[iLat]),
      lon: Number(f[iLon]),
      name: f[iName] ?? "",
      description: f[iDesc] ?? "",
    };
  });
}

// --- Count-constrained parameter search --------------------------------------- //
/**
 * Sweep angle x min-spacing; return the result whose beacon count is closest
 * to targetN (exact when reachable), tie-broken by smaller drift.
 */
function constrainedPlace(
  coords: readonly LonLat[],
  targetN: number,
  stepFt = STEP_FT,
): ConstrainedPick {
  const spacings: (number | null)[] = [null];
  for (let s = 10; s <= 1200; s += 10) spacings.push(s);

  let best: ConstrainedPick | null = null;
  for (let ang = 0.5; ang <= 90; ang += 0.5) {
    const base = placeBeacons(coords, ang, stepFt, null);
    for (const ms of spacings) {
      const r = ms == null ? base : enforceMinSpacing(base, ms);
      const cand: ConstrainedPick = {
        angleDeg: ang,
        minSpacingFt: ms,
        driftFt: chordDriftFt(r.samples, r.indices),
        beaconCount: r.beacons.length,
        result: r,
      };
      if (better(cand, best, targetN)) best = cand;
      // min-spacing only ever removes beacons; once we're below target,
      // larger spacings can't help.
      if (r.beacons.length < targetN) break;
    }
  }
  return best!;
}

function better(
  a: ConstrainedPick,
  b: ConstrainedPick | null,
  targetN: number,
): boolean {
  if (!b) return true;
  const da = Math.abs(a.beaconCount - targetN);
  const db = Math.abs(b.beaconCount - targetN);
  if (da !== db) return da < db;
  return a.driftFt < b.driftFt;
}

// --- Metrics ------------------------------------------------------------------ //
const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;

function nnStats(from: readonly LonLat[], to: readonly LonLat[]) {
  let sum = 0;
  let max = 0;
  for (const p of from) {
    let best = Infinity;
    for (const q of to) best = Math.min(best, haversineFt(p, q));
    sum += best;
    max = Math.max(max, best);
  }
  return { meanFt: sum / from.length, maxFt: max };
}

/** Min distance from point to polyline, ft (equirectangular local projection). */
function distToPolylineFt(p: LonLat, coords: readonly LonLat[]): number {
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
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// --- Output ------------------------------------------------------------------- //
function toCsv(reports: SegmentReport[]): string {
  const lines = ["route,method,beacon_index,lat,lon,is_endpoint"];
  for (const t of reports) {
    const sets: [string, readonly LonLat[]][] = [
      ["dp", t.dp.beacons],
      ["greedy", t.constrained.result.beacons],
    ];
    for (const [method, bs] of sets) {
      bs.forEach((b, i) => {
        const endpoint = i === 0 || i === bs.length - 1 ? "1" : "0";
        lines.push(`"${t.name}",${method},${i},${b[1]},${b[0]},${endpoint}`);
      });
    }
  }
  return lines.join("\n") + "\n";
}

function toTxt(reports: SegmentReport[]): string {
  const out: string[] = [];
  out.push(
    "Pharos beacon placement CONSTRAINED to Russ's per-segment waypoint count",
  );
  out.push(
    "Two methods: corner-first Douglas-Peucker (dp, new) and the app's greedy",
  );
  out.push(
    "walk with params swept to hit N (greedy). Beacons listed as lat, lon.",
  );
  out.push("=".repeat(78));
  for (const t of reports) {
    const m = t.metrics;
    const c = t.constrained;
    out.push("");
    out.push(`### ${t.name}`);
    out.push(
      `  route ${Math.round(t.routeLenFt)} ft | Russ ${m.targetCount} waypoints | ` +
        `dp ${t.dp.beaconCount} | greedy ${c.beaconCount}` +
        `${m.exactMatch ? "" : " (INEXACT)"} | old autotune ${t.old.beaconCount}`,
    );
    out.push(
      `  drift: dp ${t.dp.driftFt.toFixed(1)} ft | greedy ${c.driftFt.toFixed(1)} ft ` +
        `(angle ${c.angleDeg}°, min-spacing ${c.minSpacingFt ?? "none"} ft) | ` +
        `old run ${t.old.driftFt.toFixed(1)} ft`,
    );
    out.push(
      `  vs Russ (ordered 1:1): dp mean ${m.dpOrderedMeanFt.toFixed(0)} / max ${m.dpOrderedMaxFt.toFixed(0)} ft` +
        (m.orderedMeanFt != null
          ? ` | greedy mean ${m.orderedMeanFt.toFixed(0)} / max ${m.orderedMaxFt!.toFixed(0)} ft`
          : ""),
    );
    out.push(
      `  vs Russ (nearest):     dp mean ${m.nnRussToDpMeanFt.toFixed(0)} / max ${m.nnRussToDpMaxFt.toFixed(0)} ft | ` +
        `greedy mean ${m.nnRussToNewMeanFt.toFixed(0)} / max ${m.nnRussToNewMaxFt.toFixed(0)} ft | ` +
        `old mean ${m.nnRussToOldMeanFt.toFixed(0)} / max ${m.nnRussToOldMaxFt.toFixed(0)} ft`,
    );
    if (m.russOffRouteMaxFt > 100) {
      out.push(
        `  NOTE: Russ's waypoints stray up to ${m.russOffRouteMaxFt.toFixed(0)} ft ` +
          `from our OSRM route -- paths differ, placement can't agree there.`,
      );
    }
    out.push("  dp beacons:");
    t.dp.beacons.forEach((bc, i) => {
      out.push(`  ${String(i + 1).padStart(2)}. ${bc[1].toFixed(6)}, ${bc[0].toFixed(6)}`);
    });
  }
  out.push("");
  out.push("=".repeat(78));
  const exact = reports.filter((t) => t.metrics.exactMatch).length;
  const mean = (f: (t: SegmentReport) => number) =>
    reports.reduce((s, t) => s + f(t), 0) / reports.length;
  const greedyOrdered = reports.filter((t) => t.metrics.orderedMeanFt != null);
  const meanOrdered =
    greedyOrdered.reduce((s, t) => s + t.metrics.orderedMeanFt!, 0) /
    Math.max(1, greedyOrdered.length);
  out.push(
    `Summary: ${reports.length} segments; greedy exact count on ${exact}/${reports.length}; dp exact on ${reports.length}/${reports.length}.`,
  );
  out.push(
    `  ordered offset vs Russ:  dp mean ${mean((t) => t.metrics.dpOrderedMeanFt).toFixed(0)} ft | greedy mean ${meanOrdered.toFixed(0)} ft`,
  );
  out.push(
    `  nearest offset vs Russ:  dp ${mean((t) => t.metrics.nnRussToDpMeanFt).toFixed(0)} ft | ` +
      `greedy ${mean((t) => t.metrics.nnRussToNewMeanFt).toFixed(0)} ft | ` +
      `old ${mean((t) => t.metrics.nnRussToOldMeanFt).toFixed(0)} ft`,
  );
  out.push(
    `  turn-weighted dp (gain ${TURN_GAIN}): ordered mean ` +
      `${mean((t) => t.metrics.dpTurnOrderedMeanFt).toFixed(0)} ft | nearest ` +
      `${mean((t) => t.metrics.nnRussToDpTurnMeanFt).toFixed(0)} ft ` +
      `(marks turn apexes first; not expected to beat plain dp vs Russ)`,
  );
  return out.join("\n") + "\n";
}

// --- Main --------------------------------------------------------------------- //
async function main() {
  const routes: Route[] = JSON.parse(
    await readFile(join(here, "segment_routes.json"), "utf8"),
  );
  process.stderr.write(
    `Constrained placement for ${routes.length} segments (Russ data: ${RUSS_DIR})\n`,
  );

  const reports: SegmentReport[] = [];
  for (const r of routes) {
    const old = JSON.parse(
      await readFile(join(segmentsDir, `${r.name}_app_output.json`), "utf8"),
    );
    const coords: LonLat[] = old.routeCoords;
    const russ = await loadRussWaypoints(r);
    const targetN = russ.length;

    const pick = constrainedPlace(coords, targetN);
    const dpRes = placeBeaconsDP(coords, { maxCount: targetN, stepFt: STEP_FT });
    const dpDrift = chordDriftFt(dpRes.samples, dpRes.indices);
    const dpTurnRes = placeBeaconsDP(coords, {
      maxCount: targetN,
      stepFt: STEP_FT,
      turnGain: TURN_GAIN,
    });
    const dpTurnDrift = chordDriftFt(dpTurnRes.samples, dpTurnRes.indices);
    const smoothCoords: LonLat[] | null = old.smoothRouteCoords ?? null;
    const dpSmoothRes = smoothCoords
      ? placeBeaconsDP(smoothCoords, { maxCount: targetN, stepFt: STEP_FT })
      : null;
    const russPts: LonLat[] = russ.map((w) => [w.lon, w.lat] as LonLat);
    const newPts = pick.result.beacons;
    const dpPts = dpRes.beacons;
    const dpTurnPts = dpTurnRes.beacons;
    const oldPts: LonLat[] = old.beacons;

    const exact = pick.beaconCount === targetN;
    const ordered = exact
      ? russPts.map((p, i) => haversineFt(p, newPts[i]))
      : null;
    const dpOrdered = russPts.map((p, i) => haversineFt(p, dpPts[i]));
    const dpTurnOrdered = russPts.map((p, i) => haversineFt(p, dpTurnPts[i]));
    const nnDp = nnStats(russPts, dpPts);
    const nnDpTurn = nnStats(russPts, dpTurnPts);
    const nnDpSmooth = dpSmoothRes ? nnStats(russPts, dpSmoothRes.beacons) : null;
    const nnNew = nnStats(russPts, newPts);
    const nnOld = nnStats(russPts, oldPts);
    const offRoute = Math.max(...russPts.map((p) => distToPolylineFt(p, coords)));

    reports.push({
      name: r.name,
      park: r.park,
      routeLenFt: polylineLengthFt(coords),
      routeCoords: coords,
      smoothRouteCoords: old.smoothRouteCoords ?? null,
      smoothRouteLenFt: old.smoothRouteLenFt ?? null,
      russ,
      dp: { beacons: dpPts, driftFt: dpDrift, beaconCount: dpPts.length },
      dpTurn: {
        beacons: dpTurnPts,
        driftFt: dpTurnDrift,
        beaconCount: dpTurnPts.length,
      },
      dpSmooth: dpSmoothRes
        ? {
            beacons: dpSmoothRes.beacons,
            driftFt: chordDriftFt(dpSmoothRes.samples, dpSmoothRes.indices),
            beaconCount: dpSmoothRes.beacons.length,
          }
        : null,
      constrained: pick,
      old: { beaconCount: old.beaconCount, beacons: oldPts, driftFt: old.driftFt },
      metrics: {
        targetCount: targetN,
        exactMatch: exact,
        dpOrderedMeanFt: dpOrdered.reduce((a, b) => a + b, 0) / dpOrdered.length,
        dpOrderedMaxFt: Math.max(...dpOrdered),
        nnRussToDpMeanFt: nnDp.meanFt,
        nnRussToDpMaxFt: nnDp.maxFt,
        dpTurnOrderedMeanFt:
          dpTurnOrdered.reduce((a, b) => a + b, 0) / dpTurnOrdered.length,
        dpTurnOrderedMaxFt: Math.max(...dpTurnOrdered),
        nnRussToDpTurnMeanFt: nnDpTurn.meanFt,
        nnRussToDpTurnMaxFt: nnDpTurn.maxFt,
        nnRussToDpSmoothMeanFt: nnDpSmooth?.meanFt ?? null,
        nnRussToDpSmoothMaxFt: nnDpSmooth?.maxFt ?? null,
        orderedMeanFt: ordered
          ? ordered.reduce((a, b) => a + b, 0) / ordered.length
          : null,
        orderedMaxFt: ordered ? Math.max(...ordered) : null,
        nnRussToNewMeanFt: nnNew.meanFt,
        nnRussToNewMaxFt: nnNew.maxFt,
        nnRussToOldMeanFt: nnOld.meanFt,
        nnRussToOldMaxFt: nnOld.maxFt,
        russOffRouteMaxFt: offRoute,
      },
    });
    process.stderr.write(
      `  ${exact ? "ok " : "~~ "} ${r.name}: target ${targetN} -> ` +
        `dp ${dpPts.length} (drift ${dpDrift.toFixed(1)}ft), ` +
        `greedy ${pick.beaconCount} (drift ${pick.driftFt.toFixed(1)}ft)\n`,
    );
  }

  await mkdir(outDir, { recursive: true });

  for (const t of reports) {
    await writeFile(
      join(outDir, `${t.name}_constrained.json`),
      JSON.stringify(
        {
          name: t.name,
          park: t.park,
          targetCount: t.metrics.targetCount,
          dp: {
            beaconCount: t.dp.beaconCount,
            driftFt: t.dp.driftFt,
            beacons: t.dp.beacons,
          },
          dpTurn: {
            turnGain: TURN_GAIN,
            beaconCount: t.dpTurn.beaconCount,
            driftFt: t.dpTurn.driftFt,
            beacons: t.dpTurn.beacons,
          },
          greedy: {
            beaconCount: t.constrained.beaconCount,
            angleDeg: t.constrained.angleDeg,
            minSpacingFt: t.constrained.minSpacingFt,
            driftFt: t.constrained.driftFt,
            beacons: t.constrained.result.beacons,
          },
          metrics: t.metrics,
          russWaypoints: t.russ,
        },
        null,
        2,
      ) + "\n",
    );
  }

  await writeFile(
    join(outDir, "russ_waypoints.json"),
    JSON.stringify(
      reports.map((t) => ({ name: t.name, park: t.park, waypoints: t.russ })),
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    join(outDir, "constrained_beacons_output.json"),
    JSON.stringify(
      reports.map((t) => ({
        name: t.name,
        park: t.park,
        targetCount: t.metrics.targetCount,
        dp: {
          beaconCount: t.dp.beaconCount,
          driftFt: t.dp.driftFt,
          beacons: t.dp.beacons,
        },
        greedy: {
          beaconCount: t.constrained.beaconCount,
          angleDeg: t.constrained.angleDeg,
          minSpacingFt: t.constrained.minSpacingFt,
          driftFt: t.constrained.driftFt,
          beacons: t.constrained.result.beacons,
        },
        metrics: t.metrics,
      })),
      null,
      2,
    ) + "\n",
  );
  await writeFile(join(outDir, "constrained_beacons_output.csv"), toCsv(reports));
  const txt = toTxt(reports);
  await writeFile(join(outDir, "constrained_beacons_output.txt"), txt);

  process.stderr.write(
    `\nWrote per-segment files + aggregates to tools/segments_constrained/\n\n`,
  );
  process.stdout.write(txt);
}

await main();
