/**
 * Mapped hazards along a route: construction zones and paths tagged as
 * under construction / closed in OpenStreetMap. Same contract as
 * crossings.ts: best-effort Overpass lookup at plan time, projected onto
 * the route polyline, never blocks planning. Navigate warns on approach
 * and suggests re-routing; Plan folds the count into the summary.
 *
 * OSM construction tagging is sparse and often stale, so this catches
 * long-running closures (a fenced-off path, a building site) rather than
 * this morning's cones. Treat it as "worth a heads-up", not ground truth.
 */

import type { LonLat } from "./beacon.ts";
import {
  cumulativePolylineLengthsFt,
  projectPointOntoPolylineFt,
} from "./crossings.ts";
import { overpassElements } from "./overpass.ts";

export type HazardKind = "construction" | "closed";

export interface HazardWaypoint {
  /** Snapped onto the route. */
  pos: LonLat;
  distanceAlongRouteFt: number;
  offRouteFt: number;
  kind: HazardKind;
  /** Short speakable description ("construction on the path", "closed path"). */
  description: string;
  rawTags: Record<string, string>;
}

interface OverpassHazardElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  geometry?: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 12_000;
/** Hazard geometry farther than this from the polyline is not on our way. */
const DEFAULT_MATCH_BUFFER_M = 12;
/** Two hazard hits closer than this along the route are the same site. */
const DEFAULT_DEDUPE_FT = 150;

export interface FetchHazardsOptions {
  overpassUrl?: string;
  timeoutMs?: number;
  matchBufferM?: number;
}

function bbox(coords: readonly LonLat[], padDeg: number): string {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const [lon, lat] of coords) {
    if (lat < s) s = lat;
    if (lat > n) n = lat;
    if (lon < w) w = lon;
    if (lon > e) e = lon;
  }
  return `(${s - padDeg},${w - padDeg},${n + padDeg},${e + padDeg})`;
}

export function buildHazardQuery(coords: readonly LonLat[], padDeg = 0.0005): string {
  const b = bbox(coords, padDeg);
  return (
    `[out:json][timeout:20];\n(\n` +
    `  way["highway"="construction"]${b};\n` +
    `  way["highway"]["construction"]${b};\n` +
    `  way["landuse"="construction"]${b};\n` +
    `  way["highway"~"^(footway|path|pedestrian|steps|cycleway)$"]["access"="no"]${b};\n` +
    `  node["highway"]["construction"]${b};\n` +
    `  node["barrier"]["access"="no"]${b};\n` +
    `);\nout geom;`
  );
}

/** Classify an element; null when it is not a hazard we speak about. */
export function classifyHazard(
  tags: Record<string, string>,
): { kind: HazardKind; description: string } | null {
  if (tags.highway === "construction" || tags.construction || tags.landuse === "construction") {
    return { kind: "construction", description: "construction on the path" };
  }
  if (tags.access === "no") {
    return { kind: "closed", description: "a closed path" };
  }
  return null;
}

/** Pure projection step, exported for tests. */
export function hazardsFromElements(
  elements: readonly OverpassHazardElement[],
  routeCoords: readonly LonLat[],
  matchBufferM = DEFAULT_MATCH_BUFFER_M,
  dedupeFt = DEFAULT_DEDUPE_FT,
): HazardWaypoint[] {
  const cum = cumulativePolylineLengthsFt(routeCoords);
  const bufferFt = matchBufferM * 3.28084;
  const out: HazardWaypoint[] = [];
  for (const el of elements) {
    const tags = el.tags ?? {};
    const cls = classifyHazard(tags);
    if (!cls) continue;
    const pts: LonLat[] = el.geometry
      ? el.geometry.map((g) => [g.lon, g.lat] as LonLat)
      : el.lat != null && el.lon != null
        ? [[el.lon, el.lat]]
        : [];
    // Nearest vertex of the hazard to the route decides whether it is on
    // our way; a long construction way is one hazard where it first meets
    // the route.
    let best: HazardWaypoint | null = null;
    for (const p of pts) {
      const proj = projectPointOntoPolylineFt(p, routeCoords, cum);
      if (proj.offRouteFt > bufferFt) continue;
      if (!best || proj.distanceAlongRouteFt < best.distanceAlongRouteFt) {
        best = {
          pos: proj.foot,
          distanceAlongRouteFt: proj.distanceAlongRouteFt,
          offRouteFt: proj.offRouteFt,
          kind: cls.kind,
          description: cls.description,
          rawTags: tags,
        };
      }
    }
    if (!best) continue;
    const dup = out.find(
      (h) => Math.abs(h.distanceAlongRouteFt - best!.distanceAlongRouteFt) < dedupeFt,
    );
    if (dup) {
      if (dup.kind === "closed" && best.kind === "construction") {
        dup.kind = "construction";
        dup.description = best.description;
      }
      continue;
    }
    out.push(best);
  }
  out.sort((a, b) => a.distanceAlongRouteFt - b.distanceAlongRouteFt);
  return out;
}

export async function fetchHazards(
  routeCoords: readonly LonLat[],
  opts: FetchHazardsOptions = {},
): Promise<HazardWaypoint[]> {
  if (routeCoords.length < 2) return [];
  const elements = await overpassElements<OverpassHazardElement>(
    buildHazardQuery(routeCoords),
    "hazards",
    { overpassUrl: opts.overpassUrl, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
  if (!elements) return [];
  return hazardsFromElements(elements, routeCoords, opts.matchBufferM);
}
