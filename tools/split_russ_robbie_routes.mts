/**
 * Split analysis for the Russ/Robbie Prospect Park comparison routes — the same
 * procedure used for Sheldon's Central Park V2 set (commit a6a4df49):
 *
 * A start/end-only OSRM route sometimes refuses the path the expert walked;
 * any route whose expert waypoints stray > MAX_OFFROUTE_FT from the routed
 * polyline is CUT at the interior waypoint that minimizes the worse of the
 * two halves' off-route max (exhaustive search), recursively until every
 * span path-matches or no cut helps. Span names follow the Russ convention:
 * russ_robbie__Route_NN__pAA-pBB (1-indexed waypoint positions, cut waypoint
 * belongs to both halves).
 *
 * Reads  tools/russ_robbie_waypoints.json   (full routes, one entry per GPX)
 * Writes tools/russ_robbie_routes.json      (final spans: name/park/start/end)
 *        tools/russ_robbie_waypoints.json   (REWRITTEN per final span)
 *
 * Usage: node --experimental-strip-types tools/split_tas_routes.mts
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { haversineFt, type LonLat } from "../app/src/lib/beacon.ts";
import { fetchRoute } from "../app/src/lib/routing.ts";

const MAX_OFFROUTE_FT = 150;
const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Wp { lat: number; lon: number; name: string; description: string }
interface FullRoute { name: string; park: string; waypoints: Wp[] }

/** Min distance (ft) from a point to a polyline, via local equirectangular
 *  projection (fine at path scale). */
function pointToPolylineFt(p: LonLat, line: LonLat[]): number {
  const ftPerDegLat = 364000; // ~ at NYC latitude
  const ftPerDegLon = ftPerDegLat * Math.cos((p[1] * Math.PI) / 180);
  const px = p[0] * ftPerDegLon, py = p[1] * ftPerDegLat;
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const ax = line[i][0] * ftPerDegLon, ay = line[i][1] * ftPerDegLat;
    const bx = line[i + 1][0] * ftPerDegLon, by = line[i + 1][1] * ftPerDegLat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const qx = ax + t * dx, qy = ay + t * dy;
    best = Math.min(best, Math.hypot(px - qx, py - qy));
  }
  return best;
}

/** Route a waypoint span start->end and return the expert's max off-route ft. */
async function spanOffrouteFt(wps: Wp[]): Promise<number> {
  const start: LonLat = [wps[0].lon, wps[0].lat];
  const end: LonLat = [wps[wps.length - 1].lon, wps[wps.length - 1].lat];
  const route = await fetchRoute(start, end, "pedestrian");
  await sleep(350); // be kind to the public fallbacks
  let worst = 0;
  for (const w of wps) {
    worst = Math.max(worst, pointToPolylineFt([w.lon, w.lat], route.coords));
  }
  return worst;
}

interface Span { name: string; park: string; lo: number; hi: number; wps: Wp[]; offFt: number }

async function splitSpan(base: FullRoute, lo: number, hi: number, depth: number): Promise<Span[]> {
  const wps = base.waypoints.slice(lo, hi + 1);
  const offFt = await spanOffrouteFt(wps);
  const spanName = lo === 0 && hi === base.waypoints.length - 1
    ? base.name
    : `${base.name}__p${String(lo + 1).padStart(2, "0")}-p${String(hi + 1).padStart(2, "0")}`;
  if (offFt <= MAX_OFFROUTE_FT || hi - lo < 2 || depth >= 2) {
    return [{ name: spanName, park: base.park, lo, hi, wps, offFt }];
  }
  console.log(`  ${spanName}: off-route ${offFt.toFixed(0)} ft > ${MAX_OFFROUTE_FT} — searching cut...`);
  // Exhaustive single-cut search over interior waypoints.
  let best: { cut: number; worse: number; a: number; b: number } | null = null;
  for (let cut = lo + 1; cut < hi; cut++) {
    const a = await spanOffrouteFt(base.waypoints.slice(lo, cut + 1));
    const b = await spanOffrouteFt(base.waypoints.slice(cut, hi + 1));
    const worse = Math.max(a, b);
    console.log(`    cut p${cut + 1}: halves ${a.toFixed(0)} / ${b.toFixed(0)} ft`);
    if (!best || worse < best.worse) best = { cut, worse, a, b };
  }
  if (!best || best.worse >= offFt) {
    console.log(`  no cut improves; keeping whole span (${offFt.toFixed(0)} ft)`);
    return [{ name: spanName, park: base.park, lo, hi, wps, offFt }];
  }
  const left = await splitSpan(base, lo, best.cut, depth + 1);
  const right = await splitSpan(base, best.cut, hi, depth + 1);
  return [...left, ...right];
}

const full = JSON.parse(
  await readFile(join(here, "russ_robbie_waypoints.json"), "utf8"),
) as FullRoute[];

const spans: Span[] = [];
for (const r of full) {
  console.log(`${r.name} (${r.waypoints.length} wpts)`);
  const s = await splitSpan(r, 0, r.waypoints.length - 1, 0);
  for (const sp of s) console.log(`  -> ${sp.name}: off-route ${sp.offFt.toFixed(0)} ft`);
  spans.push(...s);
}

await writeFile(
  join(here, "russ_robbie_routes.json"),
  JSON.stringify(spans.map((s) => ({
    name: s.name, park: s.park,
    start: [s.wps[0].lon, s.wps[0].lat],
    end: [s.wps[s.wps.length - 1].lon, s.wps[s.wps.length - 1].lat],
  })), null, 1),
);
await writeFile(
  join(here, "russ_robbie_waypoints.json"),
  JSON.stringify(spans.map((s) => ({
    name: s.name, park: s.park, waypoints: s.wps,
  })), null, 1),
);
console.log(`\n${spans.length} final spans from ${full.length} routes; ` +
  `${spans.filter((s) => s.offFt > MAX_OFFROUTE_FT).length} still over ${MAX_OFFROUTE_FT} ft`);
