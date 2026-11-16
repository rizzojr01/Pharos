/**
 * OSM-sourced street-crossing waypoints for the planned route.
 *
 * Routers (OSRM, Valhalla) only return the polyline; they don't surface
 * `highway=crossing` metadata. So after planning, we run a separate
 * Overpass API query for crossings near the route, project each onto the
 * polyline, and produce a sorted list of `CrossingWaypoint`s consumable
 * by the navigation engine for safety announcements.
 *
 * Caveats:
 *   - Public Overpass instances are rate-limited (~10k slots/day, ~2
 *     concurrent). Cache results by trip; never poll continuously.
 *   - OSM coverage for `tactile_paving` and `audible_signal` is sparse;
 *     we only surface those tags when explicitly tagged. `null` means
 *     "unknown", not "absent".
 *   - We dedupe by spatial proximity because a single real crossing is
 *     often modelled twice (a node + a way). 8 m radius is empirical.
 */

import { EARTH_RADIUS_FT, haversineFt, type LonLat } from "./beacon.ts";
import { overpassElements } from "./overpass.ts";

export type CrossingKind = "marked" | "unmarked" | "signals" | "unknown";

export interface CrossingWaypoint {
  pos: LonLat;
  /** Cumulative distance from route start to the closest point on the polyline. */
  distanceAlongRouteFt: number;
  /** Perpendicular distance from the OSM feature to the route polyline (debug). */
  offRouteFt: number;
  kind: CrossingKind;
  /** true / false when explicitly tagged; null when the tag is missing. */
  tactile: boolean | null;
  audibleSignal: boolean | null;
  refugeIsland: boolean;
  rawTags: Record<string, string>;
}

interface OverpassElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

const FT_PER_DEG = (Math.PI / 180) * EARTH_RADIUS_FT; // ~365,221 ft/deg latitude
const DEFAULT_TIMEOUT_MS = 8000;
// Match buffer was 15 m, which kept "ghost" perpendicular crossings at
// corners where the route turns but doesn't actually cross. 6 m only
// admits crossings the route physically walks through (or close enough
// to be the same crosswalk in OSM with slight geometry drift). Stops
// the user being warned about a leg of an intersection they're not
// going to cross while they're mid-road on the leg they are crossing.
const DEFAULT_MATCH_BUFFER_M = 6;
const DEFAULT_DEDUPE_RADIUS_FT = 26; // ~8 m
const DEG_PAD_PER_M = 1 / 111_320;   // bbox padding in degrees per metre

export interface FetchCrossingsOptions {
  overpassUrl?: string;
  timeoutMs?: number;
  /** Discard crossings farther than this from the polyline (metres). */
  matchBufferM?: number;
  /** Discard crossings within this radius of an already-kept one (feet). */
  dedupeRadiusFt?: number;
}

/**
 * Query Overpass for crossings near `routeCoords` and project them onto
 * the polyline. Returns waypoints sorted by `distanceAlongRouteFt`.
 *
 * Errors (network, timeout, parse) are swallowed and returns []; safety
 * features should never block route planning.
 */
export async function fetchCrossings(
  routeCoords: readonly LonLat[],
  opts: FetchCrossingsOptions = {},
): Promise<CrossingWaypoint[]> {
  if (routeCoords.length < 2) return [];

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const matchBufferM = opts.matchBufferM ?? DEFAULT_MATCH_BUFFER_M;
  const dedupeRadiusFt = opts.dedupeRadiusFt ?? DEFAULT_DEDUPE_RADIUS_FT;

  const bbox = boundingBox(routeCoords, matchBufferM * 2);
  const query = buildQuery(bbox);

  const fetched = await overpassElements<OverpassElement>(query, "crossings", {
    overpassUrl: opts.overpassUrl,
    timeoutMs,
  });
  if (fetched == null) return []; // every endpoint failed; planning proceeds
  const elements = fetched;
  console.info(
    `[crossings] Overpass returned ${elements.length} raw elements`,
    { bbox, routeCoordCount: routeCoords.length },
  );

  const matchBufferFt = matchBufferM * 3.28084;
  const cumulative = cumulativePolylineLengthsFt(routeCoords);
  const seen: CrossingWaypoint[] = [];

  for (const el of elements) {
    const pos = elementCenter(el);
    if (!pos) continue;
    const proj = projectPointOntoPolylineFt(pos, routeCoords, cumulative);
    if (proj.offRouteFt > matchBufferFt) continue;

    const tags = el.tags ?? {};
    const cw: CrossingWaypoint = {
      pos: proj.foot,                  // snap to the route, not the OSM point
      distanceAlongRouteFt: proj.distanceAlongRouteFt,
      offRouteFt: proj.offRouteFt,
      kind: parseKind(tags),
      tactile: parseBoolTag(tags["tactile_paving"]),
      audibleSignal:
        parseBoolTag(tags["audible_signal"]) ??
        parseBoolTag(tags["traffic_signals:sound"]),
      refugeIsland: parseBoolTag(tags["crossing:island"]) === true,
      rawTags: tags,
    };

    // Spatial dedupe: same real-world crossing may appear as both a node
    // and a way in OSM. Keep the first match per ~8 m cluster.
    const dup = seen.find(
      (s) =>
        Math.abs(s.distanceAlongRouteFt - cw.distanceAlongRouteFt) <
        dedupeRadiusFt,
    );
    if (dup) {
      // Merge: prefer the more informative tag set.
      if (dup.kind === "unknown" && cw.kind !== "unknown") dup.kind = cw.kind;
      if (dup.tactile == null && cw.tactile != null) dup.tactile = cw.tactile;
      if (dup.audibleSignal == null && cw.audibleSignal != null) {
        dup.audibleSignal = cw.audibleSignal;
      }
      if (cw.refugeIsland) dup.refugeIsland = true;
      continue;
    }

    seen.push(cw);
  }

  seen.sort((a, b) => a.distanceAlongRouteFt - b.distanceAlongRouteFt);
  console.info(
    `[crossings] Kept ${seen.length} crossings after off-route filter` +
    ` (${matchBufferM} m) and dedupe (${dedupeRadiusFt} ft).`,
  );
  return seen;
}

// --------------------------------------------------------------------------- //
// Geometry helpers
// --------------------------------------------------------------------------- //

interface BBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

function boundingBox(coords: readonly LonLat[], padM: number): BBox {
  let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
  for (const [lon, lat] of coords) {
    if (lat < south) south = lat;
    if (lat > north) north = lat;
    if (lon < west) west = lon;
    if (lon > east) east = lon;
  }
  const padDeg = padM * DEG_PAD_PER_M;
  return {
    south: south - padDeg,
    west: west - padDeg,
    north: north + padDeg,
    east: east + padDeg,
  };
}

export function cumulativePolylineLengthsFt(
  coords: readonly LonLat[],
): number[] {
  const out = new Array<number>(coords.length);
  out[0] = 0;
  for (let i = 1; i < coords.length; i++) {
    out[i] = out[i - 1] + haversineFt(coords[i - 1], coords[i]);
  }
  return out;
}

/** Beacons may sit this far "behind" the previous one along the route
 *  (corner anchoring and crossing beacons nudge positions by a few feet). */
const BEACON_ORDER_SLACK_FT = 5;
/** Feet of offset traded per foot of jump ahead of the previous beacon. Small:
 *  only breaks ties between copies of the same pavement, where the offsets
 *  are equal, in favour of the nearer one ahead. */
const BEACON_FORWARD_WEIGHT = 0.05;

/**
 * Each beacon's distance along the route, in walking order.
 *
 * Beacons are placed walking the route start to end, so their along-route
 * positions never decrease. Projecting each beacon on its own ignored that:
 * on an out-and-back spur a beacon on the way BACK took the position of the
 * same spot on the way OUT, and a loop's final beacon (back at the start)
 * took position 0. Navigate's arrival test, the arrival fast-forward and the
 * missed-beacon heal compare the walker's along-route position to these
 * values, so return-leg beacons were confirmed or skipped while the walker
 * was still walking out (up to ~170 ft early; "Make a U-turn now" ~95 ft
 * before the turnaround).
 *
 * Here each beacon takes the route position that minimises
 * offset + BEACON_FORWARD_WEIGHT x (jump ahead of the previous beacon),
 * never more than BEACON_ORDER_SLACK_FT behind it.
 */
export function beaconAlongsFt(
  beacons: readonly LonLat[],
  coords: readonly LonLat[],
  cumFt: readonly number[],
): number[] {
  const out: number[] = [];
  let prev = 0;
  for (const p of beacons) {
    let bestCost = Infinity;
    let bestAlong = prev;
    for (let i = 0; i < coords.length - 1; i++) {
      const segLen = cumFt[i + 1] - cumFt[i];
      if (segLen === 0 || cumFt[i + 1] < prev - BEACON_ORDER_SLACK_FT) continue;
      const a = coords[i];
      const b = coords[i + 1];
      // Local equirectangular feet, origin at `a` (as in the projection).
      const ftPerDegLon = FT_PER_DEG * Math.cos((a[1] * Math.PI) / 180);
      const bx = (b[0] - a[0]) * ftPerDegLon;
      const by = (b[1] - a[1]) * FT_PER_DEG;
      const px = (p[0] - a[0]) * ftPerDegLon;
      const py = (p[1] - a[1]) * FT_PER_DEG;
      const segLenSq = bx * bx + by * by;
      // Clamp to the part of the segment not behind the previous beacon.
      const tMin = Math.max(0, (prev - BEACON_ORDER_SLACK_FT - cumFt[i]) / segLen);
      let t = segLenSq > 0 ? (px * bx + py * by) / segLenSq : 0;
      t = Math.max(tMin, Math.min(1, t));
      const off = Math.hypot(px - bx * t, py - by * t);
      const along = cumFt[i] + segLen * t;
      const cost = off + BEACON_FORWARD_WEIGHT * Math.max(0, along - prev);
      if (cost < bestCost) {
        bestCost = cost;
        bestAlong = along;
      }
    }
    out.push(bestAlong);
    prev = bestAlong;
  }
  return out;
}

/** Inverse of the projection: the coordinate `alongFt` feet along the
 *  polyline (clamped to its ends). Used by the steps fallback to turn a
 *  dead-reckoned route-along distance back into a map position. */
export function pointAtAlongFt(
  coords: readonly LonLat[],
  cumFt: readonly number[],
  alongFt: number,
): LonLat {
  if (coords.length === 0) return [0, 0];
  if (coords.length === 1 || alongFt <= 0) return coords[0];
  const total = cumFt[cumFt.length - 1];
  if (alongFt >= total) return coords[coords.length - 1];
  // Binary search for the segment containing alongFt.
  let lo = 0;
  let hi = cumFt.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumFt[mid] <= alongFt) lo = mid;
    else hi = mid;
  }
  const segLen = cumFt[hi] - cumFt[lo];
  const t = segLen > 0 ? (alongFt - cumFt[lo]) / segLen : 0;
  return [
    coords[lo][0] + (coords[hi][0] - coords[lo][0]) * t,
    coords[lo][1] + (coords[hi][1] - coords[lo][1]) * t,
  ];
}

interface ProjectionResult {
  foot: LonLat;
  distanceAlongRouteFt: number;
  offRouteFt: number;
  segmentIdx: number;
}

/** Segments whose offset is within this of the true minimum are candidates
 *  for the continuity ranking below; anything farther is never picked. Wide
 *  enough that ~4-6 m of GPS noise pushing a fix toward a nearby parallel
 *  stretch cannot exclude the pavement the walker is actually on (at 25 ft
 *  it could, and the projection then latched onto the wrong copy for good).
 *  The offset still counts inside the window, via the cost below. */
const CONTINUITY_TOLERANCE_FT = 50;

/**
 * Project a point onto a polyline using a local equirectangular
 * approximation (accurate to <1% over distances of a few km, plenty for
 * pedestrian-scale routes).
 *
 * `preferAlongFt` (the caller's last known along-route position) breaks
 * ties on routes that traverse the same pavement twice — out-and-back
 * legs, the shared spine of a multi-stop roundtrip. There the outbound
 * and return copies of a point have identical perpendicular offsets, and
 * without a prior the first (outbound) copy always won: a user walking
 * the return leg appeared to move *backwards* through the outbound leg,
 * which misfired backtrack detection, muted return-leg crossing warnings,
 * and fought the missed-beacon heal.
 *
 * Among segments whose offset is within CONTINUITY_TOLERANCE_FT of the
 * minimum, the pick minimises
 *
 *     offset + CONTINUITY_WEIGHT * displacement from the prior
 *
 * with backward displacement penalized 4x. Position continuity alone
 * cannot resolve the turnaround of a fold — "walking the return copy" and
 * "backtracking the outbound copy" are the same motion — but routes expect
 * forward progress: right past the apex the return copy is a few feet
 * *forward* while the outbound copy is a few feet backward, so the penalty
 * latches the projection onto the return leg within a fix or two. A
 * genuine mid-route backtrack still resolves to the outbound copy, because
 * there the return copy is hundreds of feet forward.
 *
 * The offset term matters (field bug N1). Ranking by displacement alone
 * let the clamped END of the segment just walked win every fix — it sits
 * exactly at the prior — so on OSM's 10-20 ft segments the projection
 * stuck at each vertex until the walker was a full tolerance past it and
 * crept ~20 ft behind. At an out-and-back spur that lag put the outbound
 * copy inside the window, the projection slid backwards down it, and
 * Navigate announced "Returning to beacon 41... 38... 36" and then
 * "Passed beacon 26, continuing to 60". With the offset in the cost, the
 * segment the walker is actually on (offset ~0, displacement = one step)
 * beats a stale vertex (offset = one step, displacement 0) by a factor of
 * 1 / CONTINUITY_WEIGHT, while two copies of the same pavement (equal
 * offsets) are still decided purely by continuity.
 */
const BACKWARD_DELTA_PENALTY = 4;
/** Feet of offset traded per foot of along-route displacement. Below 1 so a
 *  nearer segment beats a stale vertex; above 0 so equal-offset copies of
 *  the same pavement are decided by continuity. 0.25 tracked best in the
 *  N1 walk replays (test/projection.test.ts) with and without GPS noise. */
const CONTINUITY_WEIGHT = 0.25;

export function projectPointOntoPolylineFt(
  point: LonLat,
  coords: readonly LonLat[],
  cumulative: readonly number[],
  preferAlongFt: number | null = null,
): ProjectionResult {
  let bestOff = Infinity;
  let bestAlong = 0;
  let bestFoot: LonLat = coords[0];
  let bestSeg = 0;
  // Best among the candidates within tolerance, ranked by offset plus
  // weighted (backward-penalized) displacement from preferAlongFt.
  let prefCost = Infinity;
  let prefAlong = 0;
  let prefFoot: LonLat = coords[0];
  let prefSeg = 0;
  let prefOff = Infinity;

  const passes = preferAlongFt == null ? 1 : 2;
  for (let pass = 0; pass < passes; pass++) {
    // Pass 0 finds the true minimum offset; pass 1 re-walks the segments
    // and picks, among those within tolerance of it, the cheapest by
    // offset + continuity cost against the caller's prior.
    const cutoff = pass === 0 ? Infinity : bestOff + CONTINUITY_TOLERANCE_FT;
    for (let i = 0; i < coords.length - 1; i++) {
      const a = coords[i];
      const b = coords[i + 1];
      const segLen = cumulative[i + 1] - cumulative[i];
      if (segLen === 0) continue;

      // Local equirectangular feet, origin at `a`.
      const lat0 = (a[1] * Math.PI) / 180;
      const cos0 = Math.cos(lat0);
      const ftPerDegLon = FT_PER_DEG * cos0;

      const bx = (b[0] - a[0]) * ftPerDegLon;
      const by = (b[1] - a[1]) * FT_PER_DEG;
      const px = (point[0] - a[0]) * ftPerDegLon;
      const py = (point[1] - a[1]) * FT_PER_DEG;

      const segLenSq = bx * bx + by * by;
      let t = segLenSq > 0 ? (px * bx + py * by) / segLenSq : 0;
      t = Math.max(0, Math.min(1, t));

      const fx = bx * t;
      const fy = by * t;
      const off = Math.hypot(px - fx, py - fy);

      if (pass === 0) {
        if (off < bestOff) {
          bestOff = off;
          bestAlong = cumulative[i] + segLen * t;
          bestFoot = [a[0] + fx / ftPerDegLon, a[1] + fy / FT_PER_DEG];
          bestSeg = i;
        }
      } else if (off <= cutoff) {
        const along = cumulative[i] + segLen * t;
        const d = along - (preferAlongFt as number);
        const delta = d >= 0 ? d : -d * BACKWARD_DELTA_PENALTY;
        const cost = off + CONTINUITY_WEIGHT * delta;
        if (cost < prefCost) {
          prefCost = cost;
          prefAlong = along;
          prefFoot = [a[0] + fx / ftPerDegLon, a[1] + fy / FT_PER_DEG];
          prefSeg = i;
          prefOff = off;
        }
      }
    }
  }

  if (preferAlongFt != null && prefCost < Infinity) {
    return {
      foot: prefFoot,
      distanceAlongRouteFt: prefAlong,
      offRouteFt: prefOff,
      segmentIdx: prefSeg,
    };
  }
  return {
    foot: bestFoot,
    distanceAlongRouteFt: bestAlong,
    offRouteFt: bestOff,
    segmentIdx: bestSeg,
  };
}

function elementCenter(el: OverpassElement): LonLat | null {
  if (el.type === "node" && el.lat != null && el.lon != null) {
    return [el.lon, el.lat];
  }
  if (el.type === "way") {
    if (el.geometry && el.geometry.length) {
      // Use the midpoint of the way (footway=crossing usually has 2-3 nodes).
      const mid = el.geometry[Math.floor(el.geometry.length / 2)];
      return [mid.lon, mid.lat];
    }
    if (el.center) return [el.center.lon, el.center.lat];
  }
  return null;
}

export function parseKind(tags: Record<string, string>): CrossingKind {
  // OSM has used both `crossing=*` and `crossing_ref=*` historically.
  const c = tags["crossing"] ?? tags["crossing_ref"];
  if (c == null) return "unknown";
  if (
    c === "traffic_signals" ||
    c === "signals" ||
    tags["crossing:signals"] === "yes" ||
    tags["crossing:traffic_signals"] === "yes"
  ) {
    return "signals";
  }
  if (
    c === "marked" ||
    c === "zebra" ||
    c === "uncontrolled" ||
    c === "pelican" ||
    c === "toucan" ||
    c === "puffin"
  ) {
    return "marked";
  }
  if (c === "unmarked" || c === "informal") return "unmarked";
  return "unknown";
}

export function parseBoolTag(v: string | undefined): boolean | null {
  if (v == null) return null;
  if (v === "yes" || v === "true" || v === "1") return true;
  if (v === "no" || v === "false" || v === "0") return false;
  return null;
}

function buildQuery(bbox: BBox): string {
  // Note: Overpass uses (south, west, north, east) tuple order.
  const b = `(${bbox.south},${bbox.west},${bbox.north},${bbox.east})`;
  return [
    "[out:json][timeout:25];",
    "(",
    `  node["highway"="crossing"]${b};`,
    `  way["footway"="crossing"]${b};`,
    ");",
    "out body geom;",
  ].join("\n");
}

