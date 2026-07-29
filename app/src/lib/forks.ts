/**
 * OSM-sourced walkway forks (decision points) along the planned route.
 *
 * A blind walker at a junction where another walkable path diverges can
 * take the wrong branch without noticing -- the route polyline itself
 * carries no hint that a choice existed. This module queries Overpass for
 * walkable ways near the route, finds junction nodes (>= 3 incident way
 * edges) the route passes through, and keeps those where at least one
 * branch genuinely diverges from the route's own direction of travel.
 * The resulting along-route positions feed placeBeaconsDP as mandatory
 * beacon anchors (see DpOptions.anchorsAlongFt).
 *
 * Best-effort contract (same as crossings.ts): any failure returns [],
 * planning proceeds with corner anchors only.
 */

import {
  angleDiffDeg,
  bearingDeg,
  EARTH_RADIUS_FT,
  type LonLat,
} from "./beacon.ts";
import { cumulativePolylineLengthsFt } from "./crossings.ts";

export interface ForkWaypoint {
  /** Junction snapped onto the route polyline. */
  pos: LonLat;
  distanceAlongRouteFt: number;
  offRouteFt: number;
  nodeId: number;
  /** Walkable branches diverging from the route here (>= 1). */
  branchCount: number;
}

interface OverpassWay {
  type: string;
  id: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

const FT_PER_DEG = (Math.PI / 180) * EARTH_RADIUS_FT;
const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MATCH_BUFFER_M = 6;
/** A branch within this of the route's forward/backward bearing IS the
 *  route (or indistinguishable from it) -- not a decision point. Y-forks
 *  shallower than this are invisible; deliberate trade against false
 *  positives from OSM geometry jitter. */
const ROUTE_BEARING_TOLERANCE_DEG = 30;
/** Same physical junction modelled by several nearby nodes. */
const DEDUPE_ALONG_FT = 26;
/** Forks this close to the route endpoints don't need anchors -- the
 *  endpoints are always beacons. */
const ENDPOINT_TRIM_FT = 40;
/** Two projections of one node further apart than this along the route
 *  are distinct passes (out-and-back spine crossed twice). */
const PASS_CLUSTER_GAP_FT = 100;

export interface FetchForksOptions {
  overpassUrl?: string;
  timeoutMs?: number;
  matchBufferM?: number;
}

/** Corridor radius for the around-polyline filter. OSRM geometry uses the
 *  same OSM nodes as the ways we query, so junctions sit exactly on the
 *  polyline; 10 m only absorbs rounding. */
const CORRIDOR_M = 10;

/** Walkable-branch tag set: the ways a pedestrian could mistakenly follow.
 *  footway=crossing branches are excluded (announced by the crossings
 *  pipeline; a crossing stub at a corner is not a navigation choice).
 *  A corridor (around:polyline) query, NOT a bbox: a park-wide bbox with
 *  this tag scan measured 7 s / 360 KB on the public server, the corridor
 *  2 s / 40 KB -- and planning awaits this fetch. */
function buildQuery(routeCoords: readonly LonLat[]): string {
  const pts = routeCoords
    .map(([lon, lat]) => `${lat.toFixed(5)},${lon.toFixed(5)}`)
    .join(",");
  return `[out:json][timeout:15];
(
  way["highway"~"^(footway|path|pedestrian|steps|cycleway|track|living_street)$"]["footway"!="crossing"]["access"!="private"]["foot"!="no"](around:${CORRIDOR_M},${pts});
);
out body geom;`;
}

export async function fetchForks(
  routeCoords: readonly LonLat[],
  opts: FetchForksOptions = {},
): Promise<ForkWaypoint[]> {
  if (routeCoords.length < 2) return [];
  const url = opts.overpassUrl ?? DEFAULT_OVERPASS_URL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const matchBufferM = opts.matchBufferM ?? DEFAULT_MATCH_BUFFER_M;
  const query = buildQuery(routeCoords);

  let ways: OverpassWay[];
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: query,
        signal: ac.signal,
      });
      if (!res.ok) {
        console.warn(`[forks] Overpass returned HTTP ${res.status}`, { url });
        return [];
      }
      ways = ((await res.json()) as { elements?: OverpassWay[] }).elements ?? [];
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    console.warn(`[forks] Overpass request failed: ${(e as Error).message}`);
    return [];
  }

  const forks = forksFromWays(ways, routeCoords, matchBufferM * 3.28084);
  console.info(`[forks] ${forks.length} decision points on route`);
  return forks;
}

/** Pure core, exported for tests: junction extraction + route matching. */
export function forksFromWays(
  ways: readonly OverpassWay[],
  routeCoords: readonly LonLat[],
  matchBufferFt: number,
): ForkWaypoint[] {
  // Node id -> position + incident neighbor positions across all ways.
  // Edge degree: interior way vertex contributes 2, way endpoint 1; a way
  // merely continuing through a node (or two ways meeting end-to-end) is
  // degree 2 and never a junction.
  const nodes = new Map<number, { pos: LonLat; edges: LonLat[] }>();
  for (const w of ways) {
    if (w.type !== "way" || !w.nodes || !w.geometry) continue;
    const n = Math.min(w.nodes.length, w.geometry.length);
    for (let v = 0; v < n; v++) {
      const id = w.nodes[v];
      const g = w.geometry[v];
      let entry = nodes.get(id);
      if (!entry) {
        entry = { pos: [g.lon, g.lat], edges: [] };
        nodes.set(id, entry);
      }
      if (v > 0) {
        const p = w.geometry[v - 1];
        entry.edges.push([p.lon, p.lat]);
      }
      if (v < n - 1) {
        const p = w.geometry[v + 1];
        entry.edges.push([p.lon, p.lat]);
      }
    }
  }

  const cumulative = cumulativePolylineLengthsFt(routeCoords);
  const totalFt = cumulative[cumulative.length - 1];
  const out: ForkWaypoint[] = [];

  for (const [nodeId, node] of nodes) {
    if (node.edges.length < 3) continue;

    // Every pass of the route near this node (out-and-back spines pass a
    // junction twice and need an anchor each time).
    for (const proj of projectionsWithinFt(
      node.pos,
      routeCoords,
      cumulative,
      matchBufferFt,
    )) {
      if (
        proj.distanceAlongRouteFt < ENDPOINT_TRIM_FT ||
        proj.distanceAlongRouteFt > totalFt - ENDPOINT_TRIM_FT
      ) {
        continue;
      }
      // Route direction at this pass: bearing of the matched segment.
      const fwd = bearingDeg(
        routeCoords[proj.segmentIdx],
        routeCoords[proj.segmentIdx + 1],
      );
      const back = (fwd + 180) % 360;
      // Branches that are neither the route's continuation nor its
      // approach are genuine alternatives.
      let branches = 0;
      for (const nb of node.edges) {
        const b = bearingDeg(node.pos, nb);
        if (
          angleDiffDeg(b, fwd) > ROUTE_BEARING_TOLERANCE_DEG &&
          angleDiffDeg(b, back) > ROUTE_BEARING_TOLERANCE_DEG
        ) {
          branches++;
        }
      }
      if (branches < 1) continue;

      const dup = out.find(
        (f) =>
          Math.abs(f.distanceAlongRouteFt - proj.distanceAlongRouteFt) <
          DEDUPE_ALONG_FT,
      );
      if (dup) {
        dup.branchCount = Math.max(dup.branchCount, branches);
        continue;
      }
      out.push({
        pos: proj.foot,
        distanceAlongRouteFt: proj.distanceAlongRouteFt,
        offRouteFt: proj.offRouteFt,
        nodeId,
        branchCount: branches,
      });
    }
  }

  out.sort((a, b) => a.distanceAlongRouteFt - b.distanceAlongRouteFt);
  return out;
}

/**
 * ALL projections of a point onto the polyline within `bufferFt` -- one
 * per route pass. Unlike projectPointOntoPolylineFt (single best match),
 * this keeps every segment-level match and clusters them by along-route
 * position, so a junction on an out-and-back spine yields two hits.
 */
function projectionsWithinFt(
  point: LonLat,
  coords: readonly LonLat[],
  cumulative: readonly number[],
  bufferFt: number,
): Array<{
  foot: LonLat;
  distanceAlongRouteFt: number;
  offRouteFt: number;
  segmentIdx: number;
}> {
  const hits: Array<{
    foot: LonLat;
    distanceAlongRouteFt: number;
    offRouteFt: number;
    segmentIdx: number;
  }> = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const segLen = cumulative[i + 1] - cumulative[i];
    if (segLen === 0) continue;
    const lat0 = (a[1] * Math.PI) / 180;
    const ftPerDegLon = FT_PER_DEG * Math.cos(lat0);
    const bx = (b[0] - a[0]) * ftPerDegLon;
    const by = (b[1] - a[1]) * FT_PER_DEG;
    const px = (point[0] - a[0]) * ftPerDegLon;
    const py = (point[1] - a[1]) * FT_PER_DEG;
    const lenSq = bx * bx + by * by;
    let t = lenSq > 0 ? (px * bx + py * by) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const off = Math.hypot(px - bx * t, py - by * t);
    if (off > bufferFt) continue;
    hits.push({
      foot: [a[0] + (bx * t) / ftPerDegLon, a[1] + (by * t) / FT_PER_DEG],
      distanceAlongRouteFt: cumulative[i] + segLen * t,
      offRouteFt: off,
      segmentIdx: i,
    });
  }
  // Cluster by along-route gap; keep the best (smallest offset) per pass.
  hits.sort((a, b) => a.distanceAlongRouteFt - b.distanceAlongRouteFt);
  const passes: typeof hits = [];
  for (const h of hits) {
    const last = passes[passes.length - 1];
    if (
      last &&
      h.distanceAlongRouteFt - last.distanceAlongRouteFt < PASS_CLUSTER_GAP_FT
    ) {
      if (h.offRouteFt < last.offRouteFt) passes[passes.length - 1] = h;
    } else {
      passes.push(h);
    }
  }
  return passes;
}
