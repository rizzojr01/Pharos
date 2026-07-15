/**
 * Raw beacon placements for all 30 segments, long format (one row per
 * beacon/waypoint), for side-by-side comparison with Russ's expert points:
 *
 *   set = russ              his hand-placed waypoints (label = GPX name)
 *       | drift5_shortest   corner-first DP, drift 5 ft (app default)
 *       | drift5_smoothest
 *       | matchN_shortest   corner-first DP, capped at Russ's count
 *       | matchN_smoothest
 *
 * Pharos rows carry nearest_russ_idx / nearest_russ_ft (closest expert
 * waypoint, 1-based, and its distance) so each beacon is pre-linked to the
 * expert point it corresponds to. Russ rows leave those blank.
 *
 * Output: tools/analysis/beacon_placements.csv
 *
 * Usage:
 *   node --experimental-strip-types tools/analysis/collect_beacons.mts
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  placeBeaconsDP,
  tuneDP,
  EARTH_RADIUS_FT,
  type LonLat,
} from "../../app/src/lib/beacon.ts";

const DRIFT_FT = 5;
const STEP_FT = 20;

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

function csvField(s: string): string {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const russAll: Array<{
    name: string;
    park: string;
    waypoints: Array<{ lat: number; lon: number; name: string }>;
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
      "set",
      "point_index",
      "n_points",
      "lat",
      "lon",
      "is_endpoint",
      "label",
      "nearest_russ_idx",
      "nearest_russ_ft",
    ].join(","),
  ];

  for (const seg of russAll) {
    const out = JSON.parse(
      await readFile(
        join(toolsDir, "segments", `${seg.name}_app_output.json`),
        "utf8",
      ),
    );
    const routes: Record<string, LonLat[]> = {
      shortest: out.routeCoords,
      smoothest: out.smoothRouteCoords,
    };
    const russPts: LonLat[] = seg.waypoints.map(
      (w) => [w.lon, w.lat] as LonLat,
    );
    const n = russPts.length;

    const emit = (
      set: string,
      pts: LonLat[],
      labels: string[] | null,
      linkToRuss: boolean,
    ) => {
      pts.forEach((p, i) => {
        let nearestIdx = "";
        let nearestFt = "";
        if (linkToRuss) {
          let bi = 0;
          let bd = Infinity;
          russPts.forEach((r, j) => {
            const d = haversineFt(p, r);
            if (d < bd) {
              bd = d;
              bi = j;
            }
          });
          nearestIdx = String(bi + 1);
          nearestFt = bd.toFixed(1);
        }
        rows.push(
          [
            seg.name,
            seg.park,
            set,
            i + 1,
            pts.length,
            p[1].toFixed(6),
            p[0].toFixed(6),
            i === 0 || i === pts.length - 1 ? "1" : "0",
            csvField(labels?.[i] ?? ""),
            nearestIdx,
            nearestFt,
          ].join(","),
        );
      });
    };

    emit("russ", russPts, seg.waypoints.map((w) => w.name ?? ""), false);
    for (const [route, coords] of Object.entries(routes)) {
      const drift5 = tuneDP(coords, DRIFT_FT, { stepFt: STEP_FT }).result
        .beacons as LonLat[];
      const matchN = placeBeaconsDP(coords, { maxCount: n, stepFt: STEP_FT })
        .beacons as LonLat[];
      emit(`drift5_${route}`, drift5, null, true);
      emit(`matchN_${route}`, matchN, null, true);
    }
    process.stderr.write(`  ok ${seg.name}\n`);
  }

  await writeFile(join(here, "beacon_placements.csv"), rows.join("\n") + "\n");
  process.stderr.write(
    `Wrote tools/analysis/beacon_placements.csv (${rows.length - 1} points)\n`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
