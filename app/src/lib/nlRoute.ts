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
import { cumulativePolylineLengthsFt } from "./crossings.ts";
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
  roundtrip: boolean;
  profile_hint: "shortest" | "smoothest" | "none";
  spoken_gloss: string;
}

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
  return {
    start_query: o.start_query === undefined ? null : optStr(o.start_query),
    end_query,
    via_queries: vias,
    // A null destination can only mean "back where you started".
    roundtrip: o.roundtrip || end_query === null,
    profile_hint: hint,
    spoken_gloss: o.spoken_gloss.trim(),
  };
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
  geometry?: Array<{ lat: number; lon: number }>;
  members?: Array<{ type: string; geometry?: Array<{ lat: number; lon: number }> }>;
}

/** Fetch a way/relation's geometry from Overpass. Swallow-errors-return-null
 *  (matches the crossings.ts contract — this is a best-effort enhancement). */
export async function fetchFeatureGeometry(
  osmType: "way" | "relation",
  osmId: number,
): Promise<LonLat[] | null> {
  const query = `[out:json][timeout:25];\n${osmType}(${osmId});\nout geom;`;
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
    const data = (await resp.json()) as { elements?: OverpassGeomElement[] };
    const el = data.elements?.[0];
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
  } catch {
    return null;
  }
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
    const hits = await geocodeSpaced(intent.start_query, {
      near: currentLoc ?? undefined,
      limit: 1,
    });
    if (!hits.length) {
      throw new NlRouteError(
        "start",
        `I couldn't find ${shortLabel(intent.start_query)}. Try the search boxes instead.`,
      );
    }
    start = { pos: hits[0].position, label: shortLabel(hits[0].display) };
  } else {
    if (!currentLoc) {
      throw new NlRouteError(
        "start",
        "I need your location to start from here. Turn on location or name a starting point.",
      );
    }
    start = { pos: currentLoc, label: "Current location" };
  }

  const farCheck = (pos: LonLat, name: string) => {
    if (haversineFt(start.pos, pos) > MAX_PLACE_DISTANCE_FT) {
      throw new NlRouteError(
        "via",
        `${name} resolved too far away to walk. Try being more specific.`,
      );
    }
  };

  // Vias.
  let vias: LonLat[] = [];
  let degraded = false;
  const viaResults: GeocodeResult[] = [];
  for (const q of intent.via_queries) {
    const hits = await geocodeSpaced(q, {
      near: start.pos,
      polygon: true,
      limit: 1,
    });
    if (!hits.length) {
      throw new NlRouteError(
        "via",
        `I couldn't find ${shortLabel(q)}. Try the search boxes instead.`,
      );
    }
    farCheck(hits[0].position, shortLabel(hits[0].display));
    viaResults.push(hits[0]);
  }

  if (intent.roundtrip && viaResults.length > 0) {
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
    // Any additional named vias keep their plain positions after the loop set.
    for (const r of viaResults.slice(1)) vias.push(r.position);
  } else {
    vias = viaResults.map((r) => r.position);
  }

  // End.
  let end: { pos: LonLat; label: string };
  if (intent.roundtrip || !intent.end_query) {
    end = { pos: start.pos, label: start.label };
  } else {
    const hits = await geocodeSpaced(intent.end_query, {
      near: start.pos,
      limit: 1,
    });
    if (!hits.length) {
      throw new NlRouteError(
        "end",
        `I couldn't find ${shortLabel(intent.end_query)}. Try the search boxes instead.`,
      );
    }
    farCheck(hits[0].position, shortLabel(hits[0].display));
    end = { pos: hits[0].position, label: shortLabel(hits[0].display) };
  }

  const spokenSummary = degraded
    ? `${intent.spoken_gloss} — I couldn't map the full loop, so this is out and back`
    : intent.spoken_gloss;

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
