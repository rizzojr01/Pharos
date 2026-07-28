/**
 * Natural-language route planning pipeline.
 *
 * The LLM proxy (proxy/server.mjs -> Claude) does the *linguistic* work:
 * it turns "walk me around the reservoir and back" into geocodable place
 * queries plus loop intent. Everything *geometric* happens here on the
 * client: Nominatim resolution (viewbox-biased toward the user), loop
 * via-derivation from the feature's perimeter ring, and sanity checks —
 * ending in {start, end, vias} that feed the existing fetchRoute ->
 * tuneDP -> Trip pipeline unchanged.
 *
 * Loops need real vias: OSRM collapses start == end to a zero-length
 * route, and a single antipodal via still lets both legs run down the
 * same side of the feature (out-and-back). Three vias at 25/50/75% of
 * the perimeter force actual circumnavigation.
 */

import { haversineFt, type LonLat } from "./beacon.ts";
import {
  cumulativePolylineLengthsFt,
  projectPointOntoPolylineFt,
} from "./crossings.ts";
import { geocode, type GeocodeResult } from "./routing.ts";

/** Overridable for the offline tools / tests (same pattern as
 *  OSRM_FOOT_URL in routing.ts; in the shipped bundle the default holds). */
const NL_PROXY_URL =
  (typeof process !== "undefined" && process.env?.PHAROS_NL_URL) ||
  "https://pharos-nl.fly.dev";

const PROXY_TIMEOUT_MS = 15_000;
const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const OVERPASS_TIMEOUT_MS = 8_000;
/** Nominatim fair use is 1 request/second; a plan issues up to 5 lookups. */
const NOMINATIM_SPACING_MS = 1_100;
const MAX_VIAS = 3;
/** Resolved places farther than this from the start are treated as
 *  wrong-city geocodes (e.g. "the reservoir" resolving in another state). */
const MAX_PLACE_DISTANCE_FT = 33_000; // ~10 km

export interface NlIntent {
  start_query: string | null;
  end_query: string | null;
  via_queries: string[];
  /** OSM amenity values ("toilets", "drinking_water", ...) to find
   *  geometrically near the route — unnamed facilities, not geocodable. */
  amenity_stops: string[];
  roundtrip: boolean;
  profile_hint: "shortest" | "smoothest" | "none";
  spoken_gloss: string;
}

/** Amenity values we know how to search for, with speakable names. A
 *  small allowlist keeps the Overpass query injection-proof. */
export const AMENITY_LABELS: Record<string, string> = {
  toilets: "a bathroom",
  drinking_water: "a water fountain",
  bench: "a bench",
  cafe: "a cafe",
  shelter: "a shelter",
};
const MAX_AMENITY_STOPS = 2;

export type NlStage = "network" | "parse" | "start" | "end" | "via";

/** Error with a ready-to-speak message for announce(). */
export class NlRouteError extends Error {
  constructor(
    public readonly stage: NlStage,
    public readonly spoken: string,
  ) {
    super(spoken);
    this.name = "NlRouteError";
  }
}

export interface NlPlan {
  start: { pos: LonLat; label: string };
  end: { pos: LonLat; label: string };
  vias: LonLat[];
  roundtrip: boolean;
  /** True when a loop was requested but no perimeter geometry was found:
   *  the plan is an honest out-and-back to the feature instead. */
  degraded: boolean;
  profile: "pedestrian" | "pedestrian-smooth";
  spokenSummary: string;
}

// --------------------------------------------------------------------------- //
// Intent validation (proxy responses are still untrusted input)
// --------------------------------------------------------------------------- //

export function validateIntent(raw: unknown): NlIntent {
  const bad = () =>
    new NlRouteError("parse", "I didn't understand that route. Try rephrasing.");
  if (typeof raw !== "object" || raw === null) throw bad();
  const o = raw as Record<string, unknown>;
  const optStr = (v: unknown): string | null => {
    if (v === null) return null;
    if (typeof v === "string" && v.trim()) return v.trim();
    throw bad();
  };
  if (!Array.isArray(o.via_queries)) throw bad();
  const vias = o.via_queries
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .slice(0, MAX_VIAS);
  const hint = o.profile_hint;
  if (hint !== "shortest" && hint !== "smoothest" && hint !== "none") throw bad();
  if (typeof o.roundtrip !== "boolean") throw bad();
  if (typeof o.spoken_gloss !== "string" || !o.spoken_gloss.trim()) throw bad();
  const end_query = o.end_query === undefined ? null : optStr(o.end_query);
  // Tolerate a missing array (older proxy deployments); unknown amenity
  // kinds are dropped here so the Overpass query only ever sees the
  // allowlist.
  const amenities = (Array.isArray(o.amenity_stops) ? o.amenity_stops : [])
    .filter((v): v is string => typeof v === "string" && v in AMENITY_LABELS)
    .slice(0, MAX_AMENITY_STOPS);
  return {
    start_query: o.start_query === undefined ? null : optStr(o.start_query),
    end_query,
    via_queries: vias,
    amenity_stops: amenities,
    // A null destination can only mean "back where you started".
    roundtrip: o.roundtrip || end_query === null,
    profile_hint: hint,
    spoken_gloss: o.spoken_gloss.trim(),
  };
}

/**
 * Progressively simpler variants of a place query. Nominatim matches
 * literally, so an over-qualified query ("Engineers' Gate, 90th Street
 * entrance, Central Park, Manhattan, New York") returns nothing even
 * when the place is mapped — the ladder retries with the name plus one
 * locality, then the bare name (which leans on the viewbox bias).
 */
export function queryLadder(query: string): string[] {
  const parts = query.split(",").map((p) => p.trim()).filter(Boolean);
  const ladder = [query.trim()];
  if (parts.length > 2) ladder.push(`${parts[0]}, ${parts[parts.length - 1]}`);
  if (parts.length > 1) ladder.push(parts[0]);
  return [...new Set(ladder)];
}

/** Nearest usable candidate to `near`, or null. Replaces "take hits[0]
 *  and fail if it's far": the right result is often not the first. */
export function pickNearest(
  candidates: readonly GeocodeResult[],
  near: LonLat | null,
  maxDistanceFt: number,
): GeocodeResult | null {
  let best: GeocodeResult | null = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = near ? haversineFt(near, c.position) : 0;
    if (d > maxDistanceFt) continue;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

// --------------------------------------------------------------------------- //
// Proxy call
// --------------------------------------------------------------------------- //

export async function parseUtterance(
  utterance: string,
  near: LonLat | null,
): Promise<NlIntent> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROXY_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch(`${NL_PROXY_URL}/nl-route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ utterance, near }),
      signal: ac.signal,
    });
  } catch {
    throw new NlRouteError(
      "network",
      "I couldn't reach the route service. Check your connection and try again.",
    );
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new NlRouteError(
      "network",
      "The route service had a problem. Try again in a moment.",
    );
  }
  const data = (await resp.json()) as { intent?: unknown };
  return validateIntent(data.intent);
}

/** Fire-and-forget wake-up ping so a suspended Fly machine is warm by the
 *  time the user finishes typing/speaking. */
export function prewarmNlProxy(): void {
  fetch(`${NL_PROXY_URL}/healthz`).catch(() => {});
}

// --------------------------------------------------------------------------- //
// Geometry: loop via derivation
// --------------------------------------------------------------------------- //

/** Extract a usable perimeter ring from a Nominatim GeoJSON geometry. */
export function ringFromGeometry(
  geometry: { type: string; coordinates: unknown } | undefined,
): LonLat[] | null {
  if (!geometry) return null;
  const c = geometry.coordinates;
  let ring: unknown;
  if (geometry.type === "Polygon") {
    ring = (c as unknown[])[0];
  } else if (geometry.type === "MultiPolygon") {
    // Largest outer ring by vertex count.
    const polys = c as unknown[][];
    ring = polys
      .map((p) => p[0] as unknown[])
      .reduce((a, b) => (b.length > (a?.length ?? 0) ? b : a), null as unknown[] | null);
  } else if (geometry.type === "LineString") {
    ring = c;
  } else {
    return null;
  }
  if (!Array.isArray(ring)) return null;
  const pts = ring.filter(
    (p): p is [number, number] =>
      Array.isArray(p) &&
      p.length >= 2 &&
      typeof p[0] === "number" &&
      typeof p[1] === "number",
  );
  return pts.length >= 4 ? pts.map((p) => [p[0], p[1]] as LonLat) : null;
}

/** Point at cumulative distance d along coords (linear interpolation). */
function pointAt(coords: readonly LonLat[], cum: readonly number[], d: number): LonLat {
  for (let i = 1; i < coords.length; i++) {
    if (cum[i] >= d) {
      const seg = cum[i] - cum[i - 1];
      const t = seg > 0 ? (d - cum[i - 1]) / seg : 0;
      const a = coords[i - 1];
      const b = coords[i];
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
  }
  return coords[coords.length - 1];
}

/**
 * Vias at 25%, 50%, and 75% of the ring's perimeter, measured from the
 * ring vertex nearest `start`, in traversal order. Returns [] for
 * degenerate rings (caller falls back to a single out-and-back via).
 */
export function deriveLoopVias(start: LonLat, ring: readonly LonLat[]): LonLat[] {
  if (ring.length < 4) return [];
  // Drop a closing duplicate vertex, then re-close after rotation.
  const open =
    ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
      ? ring.slice(0, -1)
      : ring.slice();
  if (open.length < 3) return [];

  let nearest = 0;
  let best = Infinity;
  for (let i = 0; i < open.length; i++) {
    const d = haversineFt(start, open[i]);
    if (d < best) {
      best = d;
      nearest = i;
    }
  }
  const rotated = [...open.slice(nearest), ...open.slice(0, nearest), open[nearest]];
  const cum = cumulativePolylineLengthsFt(rotated);
  const total = cum[cum.length - 1];
  if (total <= 0) return [];
  return [0.25, 0.5, 0.75].map((f) => pointAt(rotated, cum, f * total));
}

// --------------------------------------------------------------------------- //
// Overpass fallback for feature geometry
// --------------------------------------------------------------------------- //

interface OverpassGeomElement {
  type: string;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  geometry?: Array<{ lat: number; lon: number }>;
  members?: Array<{ type: string; geometry?: Array<{ lat: number; lon: number }> }>;
}

/** Best-effort Overpass POST; null on any failure (crossings.ts contract). */
async function overpassJson(
  query: string,
): Promise<{ elements?: OverpassGeomElement[] } | null> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), OVERPASS_TIMEOUT_MS);
    let resp: Response;
    try {
      resp = await fetch(OVERPASS_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: query,
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) return null;
    return (await resp.json()) as { elements?: OverpassGeomElement[] };
  } catch {
    return null;
  }
}

/**
 * Find the requested amenity (allowlisted OSM value — injection-safe)
 * nearest to the planned chain of waypoints. Returns null when none is
 * mapped nearby; the caller degrades honestly rather than failing.
 */
export async function findAmenity(
  kind: string,
  chain: readonly LonLat[],
): Promise<LonLat | null> {
  if (!(kind in AMENITY_LABELS) || chain.length < 2) return null;
  const pad = 0.004; // ~450 m
  const lats = chain.map((p) => p[1]);
  const lons = chain.map((p) => p[0]);
  const b =
    `(${Math.min(...lats) - pad},${Math.min(...lons) - pad},` +
    `${Math.max(...lats) + pad},${Math.max(...lons) + pad})`;
  const data = await overpassJson(
    `[out:json][timeout:25];\n(\n  node["amenity"="${kind}"]${b};\n  way["amenity"="${kind}"]${b};\n);\nout center;`,
  );
  if (!data?.elements?.length) return null;
  const cum = cumulativePolylineLengthsFt(chain);
  let best: LonLat | null = null;
  let bestOff = Infinity;
  for (const el of data.elements) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const p: LonLat = [lon, lat];
    const off = projectPointOntoPolylineFt(p, chain, cum).offRouteFt;
    if (off < bestOff) {
      bestOff = off;
      best = p;
    }
  }
  return best;
}

/**
 * Merge extra stops into the interior via list, ordered by position
 * along the chain [start, ...vias, end] so the route visits them in
 * walking order instead of doubling back.
 */
export function insertAlongChain(
  chain: readonly LonLat[],
  extras: readonly LonLat[],
): LonLat[] {
  const cum = cumulativePolylineLengthsFt(chain);
  const entries: Array<{ alongFt: number; pos: LonLat }> = [];
  for (let i = 1; i < chain.length - 1; i++) {
    entries.push({ alongFt: cum[i], pos: chain[i] });
  }
  for (const p of extras) {
    entries.push({
      alongFt: projectPointOntoPolylineFt(p, chain, cum).distanceAlongRouteFt,
      pos: p,
    });
  }
  entries.sort((a, b) => a.alongFt - b.alongFt);
  return entries.map((e) => e.pos);
}

/** Fetch a way/relation's geometry from Overpass. Swallow-errors-return-null
 *  (matches the crossings.ts contract — this is a best-effort enhancement). */
export async function fetchFeatureGeometry(
  osmType: "way" | "relation",
  osmId: number,
): Promise<LonLat[] | null> {
  const data = await overpassJson(
    `[out:json][timeout:25];\n${osmType}(${osmId});\nout geom;`,
  );
  const el = data?.elements?.[0];
  if (!el) return null;
  const pts: LonLat[] = [];
  if (el.geometry) {
    for (const g of el.geometry) pts.push([g.lon, g.lat]);
  } else if (el.members) {
    // Relation: concatenate member-way geometries in given order. Rough,
    // but via derivation only needs approximate perimeter positions.
    for (const m of el.members) {
      if (m.type === "way" && m.geometry) {
        for (const g of m.geometry) pts.push([g.lon, g.lat]);
      }
    }
  }
  return pts.length >= 4 ? pts : null;
}

// --------------------------------------------------------------------------- //
// Resolution pipeline
// --------------------------------------------------------------------------- //

/** Serialize Nominatim lookups to respect the 1 req/s fair-use policy. */
let lastNominatimAt = 0;
async function geocodeSpaced(
  query: string,
  opts: Parameters<typeof geocode>[1],
): Promise<GeocodeResult[]> {
  const wait = lastNominatimAt + NOMINATIM_SPACING_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatimAt = Date.now();
  try {
    return await geocode(query, opts);
  } catch {
    return [];
  }
}

/** Short speakable label from a Nominatim display name ("Engineers' Gate,
 *  Central Park, Manhattan, ..." -> "Engineers' Gate"). */
function shortLabel(display: string): string {
  return display.split(",")[0].trim() || display;
}

/** Resolve a place query: walk the ladder of progressively simpler
 *  variants, request several candidates, and pick the nearest usable
 *  one to `near`.
 *
 *  `maxDistanceFt` is the rejection radius. For the START of a plan it
 *  must be Infinity — `near` (the user's location) is only a tiebreak
 *  bias, because planning a Central Park walk from a house upstate is
 *  legitimate. Vias and the destination keep the walkable-from-start
 *  cap, which is what catches wrong-city geocodes. */
async function resolvePlace(
  query: string,
  near: LonLat | null,
  opts: { polygon?: boolean; maxDistanceFt?: number } = {},
): Promise<GeocodeResult | null> {
  const cap = opts.maxDistanceFt ?? MAX_PLACE_DISTANCE_FT;
  for (const q of queryLadder(query)) {
    const hits = await geocodeSpaced(q, {
      near: near ?? undefined,
      polygon: opts.polygon,
      limit: 5,
    });
    const best = pickNearest(hits, near, near ? cap : Infinity);
    if (best) return best;
  }
  // Last rung: hard-bounded search of the bare name. A locally-mapped
  // name can be buried under same-named places elsewhere in the world
  // (soft bias only *prefers* the viewbox); bounded=1 restricts to it.
  if (near) {
    const bare = queryLadder(query).at(-1)!;
    const hits = await geocodeSpaced(bare, {
      near,
      bounded: true,
      polygon: opts.polygon,
      limit: 5,
    });
    return pickNearest(hits, near, cap);
  }
  return null;
}

export async function resolveNlPlan(
  utterance: string,
  currentLoc: LonLat | null,
  onProgress?: (spoken: string) => void,
): Promise<NlPlan> {
  onProgress?.("Understanding your walk.");
  const intent = await parseUtterance(utterance, currentLoc);

  onProgress?.("Finding places.");
  // Start.
  let start: { pos: LonLat; label: string };
  if (intent.start_query) {
    // No distance cap on the start: the user's location only biases the
    // ranking. Remote planning ("the zoo" said from upstate) is valid.
    const hit = await resolvePlace(intent.start_query, currentLoc, {
      maxDistanceFt: Infinity,
    });
    if (!hit) {
      throw new NlRouteError(
        "start",
        `I couldn't find ${shortLabel(intent.start_query)}. Try the search boxes instead.`,
      );
    }
    start = { pos: hit.position, label: shortLabel(hit.display) };
  } else {
    if (!currentLoc) {
      throw new NlRouteError(
        "start",
        "I need your location to start from here. Turn on location or name a starting point.",
      );
    }
    start = { pos: currentLoc, label: "Current location" };
  }

  // Vias.
  let vias: LonLat[] = [];
  let degraded = false;
  const viaResults: GeocodeResult[] = [];
  for (const q of intent.via_queries) {
    const hit = await resolvePlace(q, start.pos, { polygon: true });
    if (!hit) {
      throw new NlRouteError(
        "via",
        `I couldn't find ${shortLabel(q)} nearby. Try the search boxes instead.`,
      );
    }
    viaResults.push(hit);
  }

  if (intent.roundtrip && viaResults.length === 1) {
    // "Around X and back": walk the feature's perimeter. Only when X is the
    // sole via — with several named stops ("to A, B, and C, then back") the
    // stops themselves define the loop and circling the first one would be
    // wrong.
    const feature = viaResults[0];
    let ring = ringFromGeometry(feature.geometry);
    if (!ring && (feature.osmType === "way" || feature.osmType === "relation") && feature.osmId) {
      ring = await fetchFeatureGeometry(feature.osmType, feature.osmId);
    }
    const loopVias = ring ? deriveLoopVias(start.pos, ring) : [];
    if (loopVias.length) {
      vias = loopVias;
    } else {
      // No usable perimeter: honest out-and-back to the feature itself.
      vias = [feature.position];
      degraded = true;
    }
  } else {
    vias = viaResults.map((r) => r.position);
  }

  // End.
  let end: { pos: LonLat; label: string };
  if (intent.roundtrip || !intent.end_query) {
    end = { pos: start.pos, label: start.label };
  } else {
    const hit = await resolvePlace(intent.end_query, start.pos);
    if (!hit) {
      throw new NlRouteError(
        "end",
        `I couldn't find ${shortLabel(intent.end_query)} nearby. Try the search boxes instead.`,
      );
    }
    end = { pos: hit.position, label: shortLabel(hit.display) };
  }

  // Amenity stops ("a bathroom along the way"): found geometrically near
  // the planned chain, inserted in walking order. Not finding one softens
  // the announcement instead of failing the plan.
  const missingStops: string[] = [];
  if (intent.amenity_stops.length) {
    onProgress?.("Finding stops along the way.");
    const chain: LonLat[] = [start.pos, ...vias, end.pos];
    const extras: LonLat[] = [];
    for (const kind of intent.amenity_stops) {
      const p = await findAmenity(kind, chain);
      if (p) extras.push(p);
      else missingStops.push(AMENITY_LABELS[kind] ?? kind);
    }
    if (extras.length) vias = insertAlongChain(chain, extras);
  }

  let spokenSummary = intent.spoken_gloss;
  if (degraded) {
    spokenSummary += " — I couldn't map the full loop, so this is out and back";
  }
  for (const m of missingStops) {
    spokenSummary += ` — I couldn't find ${m} along the way`;
  }

  return {
    start,
    end,
    vias,
    roundtrip: intent.roundtrip,
    degraded,
    profile: intent.profile_hint === "smoothest" ? "pedestrian-smooth" : "pedestrian",
    spokenSummary,
  };
}
