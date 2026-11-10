/**
 * Natural-language route planning pipeline.
 *
 * The LLM proxy (proxy/server.mjs -> Claude) does the *linguistic* work:
 * it turns "walk me around the reservoir and back" into geocodable place
 * queries plus loop intent, reads a duration/distance out of open-ended
 * requests ("a 20 minute walk"), repairs speech-to-text slips against the
 * nearby place names we hand it, and asks ONE clarifying question when a
 * phrase is ambiguous. Everything *geometric* happens here on the client:
 * Nominatim resolution (viewbox-biased toward the user), loop via-
 * derivation from a feature's perimeter ring, synthesis of candidate loops
 * for open-ended walks, in-park sanity checks — ending in {start, end,
 * vias} that feed the existing fetchRoute -> tuneDP -> Trip pipeline.
 *
 * Loops need real vias: OSRM collapses start == end to a zero-length
 * route, and a single antipodal via still lets both legs run down the
 * same side of the feature (out-and-back). Three vias at 25/50/75% of
 * the perimeter force actual circumnavigation.
 */

import {
  bearingDeg,
  haversineFt,
  polylineLengthFt,
  resamplePolyline,
  type LonLat,
} from "./beacon.ts";
import { overpassElements } from "./overpass.ts";
import {
  cumulativePolylineLengthsFt,
  projectPointOntoPolylineFt,
} from "./crossings.ts";
import { geocode, type GeocodeResult, type RouteResult } from "./routing.ts";

/** Overridable for the offline tools / tests (same pattern as
 *  OSRM_FOOT_URL in routing.ts; in the shipped bundle the default holds).
 *  Exported for routeLog.ts, which posts to the same proxy. */
export const NL_PROXY_URL =
  (typeof process !== "undefined" && process.env?.PHAROS_NL_URL) ||
  "https://pharos-nl.fly.dev";

const PROXY_TIMEOUT_MS = 15_000;
const OVERPASS_TIMEOUT_MS = 6_000;
/** Hard ceiling on waiting for the park/nearby-places context before the
 *  proxy call. The context only improves the answer; a slow or dead
 *  Overpass must never block planning. */
export const CONTEXT_BUDGET_MS = 5_000;

/** Resolve to `fallback` if `p` has not settled within `ms`. Needed because
 *  CapacitorHttp ignores AbortController, so a native fetch can outlive any
 *  abort-based timeout. */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}
/** Nominatim fair use is 1 request/second; a plan issues up to 5 lookups. */
const NOMINATIM_SPACING_MS = 1_100;
const MAX_VIAS = 3;
/** Resolved places farther than this from the start are treated as
 *  wrong-city geocodes (e.g. "the reservoir" resolving in another state). */
const MAX_PLACE_DISTANCE_FT = 33_000; // ~10 km
/** Beyond this straight-line distance from the start a destination is
 *  worth a spoken heads-up before planning ("that's about 2.4 miles"). */
export const FAR_PLACE_WARN_FT = 1.5 * 5280;

export interface NlClarify {
  question: string;
  options: string[];
}

export interface NlIntent {
  start_query: string | null;
  end_query: string | null;
  via_queries: string[];
  /** OSM amenity values ("toilets", "drinking_water", ...) to find
   *  geometrically near the route — unnamed facilities, not geocodable. */
  amenity_stops: string[];
  roundtrip: boolean;
  /** Requested duration for an open-ended walk; null when none given. */
  walk_minutes: number | null;
  /** Requested distance for an open-ended walk; null when none given. */
  walk_distance_ft: number | null;
  profile_hint: "shortest" | "smoothest" | "none";
  spoken_gloss: string;
  /** One clarifying question + pickable answers when the request is
   *  ambiguous; null when the model is confident. */
  clarify: NlClarify | null;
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

export type NlStage = "network" | "parse" | "start" | "end" | "via" | "loop";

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
  /** Speakable name per via, parallel to `vias`. null for geometric vias
   *  (loop perimeter points, synthetic loop corners) that should never be
   *  announced as an arrival; named stops and facilities are announced. */
  viaLabels: (string | null)[];
  roundtrip: boolean;
  /** True when a loop was requested but no perimeter geometry was found:
   *  the plan is an honest out-and-back to the feature instead. */
  degraded: boolean;
  profile: "pedestrian" | "pedestrian-smooth";
  spokenSummary: string;
  /** Things the user should hear before confirming (leaves the park, far
   *  away, a stop could not be found). Already folded into spokenSummary. */
  warnings: string[];
  /** Open-ended walk: the length the loop is aimed at. The vias are
   *  synthetic and may be rescaled to hit it (see refineLoopVias). */
  targetLengthFt?: number;
  /** True when the vias were invented geometrically (no named places) and
   *  may be rescaled toward targetLengthFt after a trial route. */
  synthetic?: boolean;
  /** Already-routed polyline (loop options are routed before they are
   *  offered, so a loop that cannot be routed is never suggested). The
   *  trip builder uses it instead of calling the router again. */
  route?: RouteResult;
}

/** What "Understand" produces: a plan awaiting confirmation, a question to
 *  answer first, or several candidate walks to choose between. */
export type NlOutcome =
  | { kind: "plan"; plan: NlPlan }
  | { kind: "clarify"; question: string; options: string[] }
  | { kind: "options"; question: string; options: Array<{ label: string; plan: NlPlan }> };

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
  const optNum = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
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
  // Clarification: only well-formed {question, 1..3 string options} counts;
  // anything else (older proxy, junk) is "no question".
  let clarify: NlClarify | null = null;
  const c = o.clarify;
  if (typeof c === "object" && c !== null) {
    const q = (c as Record<string, unknown>).question;
    const opts = (c as Record<string, unknown>).options;
    const options = (Array.isArray(opts) ? opts : [])
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim())
      .slice(0, 3);
    if (typeof q === "string" && q.trim() && options.length) {
      clarify = { question: q.trim(), options };
    }
  }
  return {
    start_query: o.start_query === undefined ? null : optStr(o.start_query),
    end_query,
    via_queries: vias,
    amenity_stops: amenities,
    // A null destination can only mean "back where you started".
    roundtrip: o.roundtrip || end_query === null,
    walk_minutes: optNum(o.walk_minutes),
    walk_distance_ft: optNum(o.walk_distance_ft),
    profile_hint: hint,
    spoken_gloss: o.spoken_gloss.trim(),
    clarify,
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
// Place context: the park the user stands in + nearby named features
// --------------------------------------------------------------------------- //

export interface NamedPlace {
  name: string;
  pos: LonLat;
}

export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface PlaceContext {
  /** Park (or nature reserve) containing `near`, when mapped. */
  parkName: string | null;
  parkBounds: Bounds | null;
  /** Named mapped features within a short walk, nearest first. */
  places: NamedPlace[];
}

const CONTEXT_RADIUS_M = 900;
const MAX_CONTEXT_PLACES = 40;
/** A point this far outside the park's bounding box counts as having
 *  left the park (the bbox over-approximates the park; the pad covers
 *  perimeter sidewalks and gates). ~0.0015 deg ~ 160 m. */
const PARK_BOUNDS_PAD_DEG = 0.0015;

interface OverpassContextElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number };
  tags?: Record<string, string>;
}

/** Parks can be wide; the perimeter of a big park is up to ~700 m from a
 *  walker standing in its middle, so the park search radius is larger
 *  than the nearby-places radius. */
const PARK_RADIUS_M = 1500;

/** OverpassQL for fetchPlaceContext. Exported for the tooling mirror.
 *
 *  Deliberately NO `is_in` / area queries: the self-hosted instance runs
 *  with OVERPASS_USE_AREAS=false (overpass/fly.toml), where area lookups
 *  are unsupported and timed out (HTTP 504 in the field). Instead, fetch
 *  the bounding boxes of named parks around the user and pick the one
 *  that contains them client-side (parsePlaceContext). */
export function placeContextQuery(
  near: LonLat,
  radiusM = CONTEXT_RADIUS_M,
  parkRadiusM = PARK_RADIUS_M,
): string {
  const [lon, lat] = near;
  const ll = `${lat},${lon}`;
  const around = `(around:${radiusM},${ll})`;
  const parkAround = `(around:${parkRadiusM},${ll})`;
  return (
    `[out:json][timeout:8];\n` +
    `(\n` +
    `  way${parkAround}["leisure"="park"]["name"];\n` +
    `  relation${parkAround}["leisure"="park"]["name"];\n` +
    `  way${parkAround}["leisure"="nature_reserve"]["name"];\n` +
    `  relation${parkAround}["leisure"="nature_reserve"]["name"];\n` +
    `  relation${parkAround}["boundary"="national_park"]["name"];\n` +
    `)->.parks;\n` +
    `.parks out bb tags;\n` +
    `(\n` +
    `  node${around}["name"]["tourism"];\n` +
    `  node${around}["name"]["historic"];\n` +
    `  node${around}["name"]["natural"];\n` +
    `  node${around}["name"]["leisure"];\n` +
    `  node${around}["name"]["man_made"];\n` +
    `  node${around}["name"]["amenity"~"^(fountain|cafe|restaurant|theatre|shelter|toilets)$"];\n` +
    `  way${around}["name"]["tourism"];\n` +
    `  way${around}["name"]["historic"];\n` +
    `  way${around}["name"]["natural"~"^(water|wood|beach|grassland|heath|scrub|bay)$"];\n` +
    `  way${around}["name"]["leisure"~"^(garden|pitch|playground|track|park|ice_rink|marina|sports_centre|dog_park)$"];\n` +
    `  way${around}["name"]["man_made"~"^(bridge|tower|pier|obelisk|monument)$"];\n` +
    `  way${around}["name"]["bridge"="yes"];\n` +
    `  way${around}["name"]["amenity"~"^(fountain|cafe|restaurant|theatre)$"];\n` +
    `  relation${around}["name"]["natural"="water"];\n` +
    `  relation${around}["name"]["leisure"~"^(garden|park|pitch)$"];\n` +
    `)->.pois;\n` +
    `.pois out center tags;`
  );
}

function elementPos(el: OverpassContextElement): LonLat | null {
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (lat == null || lon == null) return null;
  return [lon, lat];
}

/** Turn raw Overpass elements into a PlaceContext. Pure, so it is unit
 *  testable without the network. Picks the LARGEST park whose bounding box
 *  contains the user (the park-level scope, not a sub-park; a nearby park
 *  the user is NOT in is ignored), and dedupes places by name. */
export function parsePlaceContext(
  elements: readonly OverpassContextElement[],
  near: LonLat,
): PlaceContext {
  let parkName: string | null = null;
  let parkBounds: Bounds | null = null;
  let parkArea = -1;
  const places: Array<NamedPlace & { d: number }> = [];
  const seen = new Set<string>();
  for (const el of elements) {
    const name = el.tags?.name?.trim();
    if (!name) continue;
    const isPark =
      el.bounds &&
      (el.tags?.leisure === "park" ||
        el.tags?.leisure === "nature_reserve" ||
        el.tags?.boundary === "national_park");
    if (isPark && el.bounds) {
      const b = el.bounds;
      const contains =
        near[1] >= b.minlat && near[1] <= b.maxlat &&
        near[0] >= b.minlon && near[0] <= b.maxlon;
      if (!contains) continue;
      const area = (b.maxlat - b.minlat) * (b.maxlon - b.minlon);
      if (area > parkArea) {
        parkArea = area;
        parkName = name;
        parkBounds = { south: b.minlat, west: b.minlon, north: b.maxlat, east: b.maxlon };
      }
      continue;
    }
    const pos = elementPos(el);
    if (!pos) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    places.push({ name, pos, d: haversineFt(near, pos) });
  }
  // The park itself is context, not a destination candidate.
  const filtered = places.filter((p) => p.name !== parkName);
  filtered.sort((a, b) => a.d - b.d);
  return {
    parkName,
    parkBounds,
    places: filtered.slice(0, MAX_CONTEXT_PLACES).map(({ name, pos }) => ({ name, pos })),
  };
}

/** True when `p` lies outside the (padded) bounds. */
export function outsideBounds(p: LonLat, b: Bounds, padDeg = PARK_BOUNDS_PAD_DEG): boolean {
  return (
    p[1] < b.south - padDeg ||
    p[1] > b.north + padDeg ||
    p[0] < b.west - padDeg ||
    p[0] > b.east + padDeg
  );
}

/** Best-effort Overpass lookup; an empty context on any failure. */
export async function fetchPlaceContext(
  near: LonLat,
  opts: { overpassUrl?: string; timeoutMs?: number } = {},
): Promise<PlaceContext> {
  const elements = await overpassElements<OverpassContextElement>(
    placeContextQuery(near),
    "nlContext",
    { overpassUrl: opts.overpassUrl, timeoutMs: opts.timeoutMs ?? OVERPASS_TIMEOUT_MS },
  );
  if (!elements) return { parkName: null, parkBounds: null, places: [] };
  return parsePlaceContext(elements, near);
}

/** Small cache so prewarming on input focus and the actual Understand
 *  share one lookup: same answer within ~300 m and 10 minutes. */
let contextCache: { near: LonLat; at: number; promise: Promise<PlaceContext> } | null = null;
const CONTEXT_CACHE_FT = 1000;
const CONTEXT_CACHE_MS = 10 * 60_000;

export function getPlaceContext(near: LonLat): Promise<PlaceContext> {
  const now = Date.now();
  if (
    contextCache &&
    now - contextCache.at < CONTEXT_CACHE_MS &&
    haversineFt(contextCache.near, near) < CONTEXT_CACHE_FT
  ) {
    return contextCache.promise;
  }
  const empty: PlaceContext = { parkName: null, parkBounds: null, places: [] };
  const promise = fetchPlaceContext(near)
    .catch(() => empty)
    .then((ctx) => {
      // A failed lookup (every Overpass endpoint down) must not be cached
      // for ten minutes: the next Understand should try again.
      if (!ctx.parkName && !ctx.places.length) contextCache = null;
      return ctx;
    });
  contextCache = { near, at: now, promise };
  return promise;
}

// --------------------------------------------------------------------------- //
// Proxy call
// --------------------------------------------------------------------------- //

export async function parseUtterance(
  utterance: string,
  near: LonLat | null,
  context: PlaceContext | null = null,
): Promise<NlIntent> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROXY_TIMEOUT_MS);
  let resp: Response;
  try {
    // Abort AND race: CapacitorHttp does not honor the abort signal.
    resp = await Promise.race([
      fetch(`${NL_PROXY_URL}/nl-route`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          utterance,
          near,
          current_park: context?.parkName ?? null,
          nearby_places: context?.places.map((p) => p.name) ?? [],
        }),
        signal: ac.signal,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("proxy timeout")), PROXY_TIMEOUT_MS),
      ),
    ]);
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
// Geometry: open-ended loops ("a 20 minute walk")
// --------------------------------------------------------------------------- //

/** Brisk-ish walking pace used to turn minutes into feet (1.3 m/s). */
export const WALK_FT_PER_MIN = 1.3 * 60 * 3.28084;
/** Footpaths meander: mapped route length / straight-line triangle
 *  perimeter, measured on Central Park test loops. */
export const PATH_FACTOR = 1.3;
const MIN_LOOP_FT = 800;
const MAX_LOOP_FT = 5 * 5280;
/** Default when the user asked for "a walk" with no duration/distance. */
const DEFAULT_WALK_MINUTES = 20;
const FT_PER_DEG_LAT = 364_000;

/** Target route length for an open-ended walk, clamped to sane bounds. */
export function targetLoopFt(intent: Pick<NlIntent, "walk_minutes" | "walk_distance_ft">): number {
  const raw =
    intent.walk_distance_ft ??
    (intent.walk_minutes ?? DEFAULT_WALK_MINUTES) * WALK_FT_PER_MIN;
  return Math.min(MAX_LOOP_FT, Math.max(MIN_LOOP_FT, raw));
}

/** Point `distFt` from `p` at compass bearing `bearingDeg` (flat-earth
 *  approximation; fine at loop scale). */
export function destinationPoint(p: LonLat, bearing: number, distFt: number): LonLat {
  const rad = (bearing * Math.PI) / 180;
  const dLat = (distFt * Math.cos(rad)) / FT_PER_DEG_LAT;
  const dLon =
    (distFt * Math.sin(rad)) / (FT_PER_DEG_LAT * Math.cos((p[1] * Math.PI) / 180));
  return [p[0] + dLon, p[1] + dLat];
}

/** Scale `q` radially about `center` by `k` (k > 1 pushes it outward). */
export function scaleAbout(center: LonLat, q: LonLat, k: number): LonLat {
  return [center[0] + (q[0] - center[0]) * k, center[1] + (q[1] - center[1]) * k];
}

export function compassWord(bearing: number): string {
  const words = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
  return words[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];
}

export interface LoopOption {
  label: string;
  vias: LonLat[];
  viaLabels: (string | null)[];
  synthetic: boolean;
}

/** Speakable "about N minutes" / "about N miles" for a route length. */
export function describeLengthFt(ft: number): string {
  const minutes = Math.round(ft / WALK_FT_PER_MIN);
  if (ft < 2000) return `about ${Math.round(ft / 10) * 10} feet, ${minutes} minutes`;
  return `about ${(ft / 5280).toFixed(1)} miles, ${minutes} minutes`;
}

/**
 * Candidate loops for an open-ended walk: triangles start -> A -> B ->
 * start whose straight-line perimeter is targetFt / PATH_FACTOR, so the
 * footpath route lands near the requested length. A and B are named
 * mapped features when any sit at roughly the right distance (the walk
 * then has speakable landmarks and the options differ in a way the user
 * can choose between); otherwise synthetic corners in three directions.
 * Named options never leave `park` when bounds are known. Up to 3 options,
 * spread at least 60 degrees apart so they are genuinely different walks.
 */
export function buildLoopOptions(
  start: LonLat,
  targetFt: number,
  places: readonly NamedPlace[],
  park: Bounds | null = null,
): LoopOption[] {
  const side = targetFt / PATH_FACTOR / 3;
  const lo = side * 0.6;
  const hi = side * 1.4;
  const usable = places.filter((p) => {
    const d = haversineFt(start, p.pos);
    return d >= lo && d <= hi && !(park && outsideBounds(p.pos, park));
  });
  const options: LoopOption[] = [];
  const takenBearings: number[] = [];
  const bearingGap = (b: number) =>
    takenBearings.every((t) => Math.abs(((b - t + 540) % 360) - 180) >= 60);

  const byFit = [...usable].sort(
    (a, b) => Math.abs(haversineFt(start, a.pos) - side) - Math.abs(haversineFt(start, b.pos) - side),
  );
  for (const a of byFit) {
    if (options.length >= 3) break;
    const bA = bearingDeg(start, a.pos);
    if (!bearingGap(bA)) continue;
    const perimeterTarget = side * 3;
    let bestB: NamedPlace | null = null;
    let bestErr = Infinity;
    for (const b of usable) {
      if (b === a) continue;
      const dAB = haversineFt(a.pos, b.pos);
      if (dAB < lo || dAB > hi) continue;
      const bB = bearingDeg(start, b.pos);
      if (Math.abs(((bB - bA + 540) % 360) - 180) < 40) continue; // same direction = out-and-back
      const perim = haversineFt(start, a.pos) + dAB + haversineFt(start, b.pos);
      const err = Math.abs(perim - perimeterTarget);
      if (err < bestErr) {
        bestErr = err;
        bestB = b;
      }
    }
    if (bestB) {
      options.push({
        label: `past ${a.name} and ${bestB.name}`,
        vias: [a.pos, bestB.pos],
        viaLabels: [a.name, bestB.name],
        synthetic: false,
      });
    } else {
      // One landmark, second corner invented so the return leg differs.
      const corner = destinationPoint(start, bA + 60, haversineFt(start, a.pos));
      options.push({
        label: `out to ${a.name} and back a different way`,
        vias: [a.pos, corner],
        viaLabels: [a.name, null],
        synthetic: false,
      });
    }
    takenBearings.push(bA);
  }

  if (options.length === 0) {
    // No landmarks at the right distance: three compass-spread triangles.
    // Lean the first toward the park's centre when we know it, so the walk
    // heads into the park rather than out of it.
    let base = 0;
    if (park) {
      const centre: LonLat = [(park.west + park.east) / 2, (park.south + park.north) / 2];
      if (haversineFt(start, centre) > 100) base = bearingDeg(start, centre);
    }
    for (const off of [0, 120, 240]) {
      const b = base + off;
      options.push({
        label: `heading ${compassWord(b)} first, looping back`,
        vias: [destinationPoint(start, b, side), destinationPoint(start, b + 60, side)],
        viaLabels: [null, null],
        synthetic: true,
      });
    }
  }
  return options;
}

/**
 * Route a synthetic loop and rescale its corners toward the target
 * length: the first trial route tells us how much the footpaths meander
 * here, the second corrects for it. Named loops are routed once and left
 * alone (the landmarks ARE the walk). `fetchLoop` is injected so this is
 * testable without a router.
 */
export async function refineLoopVias(
  start: LonLat,
  vias: LonLat[],
  targetFt: number,
  fetchLoop: (vias: LonLat[]) => Promise<RouteResult>,
  opts: { synthetic: boolean; tolerance?: number; maxRounds?: number } = { synthetic: true },
): Promise<{ vias: LonLat[]; route: RouteResult }> {
  const tolerance = opts.tolerance ?? 0.2;
  const maxRounds = opts.synthetic ? (opts.maxRounds ?? 2) : 0;
  let current = vias;
  let route = await fetchLoop(current);
  for (let round = 0; round < maxRounds; round++) {
    const len = route.distanceFt ?? polylineLengthFt(route.coords);
    if (len <= 0) break;
    const ratio = targetFt / len;
    if (Math.abs(ratio - 1) <= tolerance) break;
    const k = Math.min(2, Math.max(0.5, ratio));
    current = current.map((v) => scaleAbout(start, v, k));
    route = await fetchLoop(current);
  }
  return { vias: current, route };
}

/**
 * How much of a loop's second half retraces its first half: the fraction
 * of return-leg sample points within `bufferFt` of the outbound leg. ~0
 * for a true loop, ~1 for an out-and-back. Lets the planner rank (or
 * drop) suggested loops the router turned into double-backs.
 */
export function loopOverlapFraction(
  coords: readonly LonLat[],
  bufferFt = 40,
  stepFt = 20,
): number {
  if (coords.length < 3) return 0;
  const cum = cumulativePolylineLengthsFt(coords);
  const total = cum[cum.length - 1];
  if (total <= 0) return 0;
  const half = total / 2;
  const outbound: LonLat[] = [];
  const back: LonLat[] = [];
  for (let i = 0; i < coords.length; i++) {
    if (cum[i] <= half) outbound.push(coords[i]);
    if (cum[i] >= half) back.push(coords[i]);
  }
  if (outbound.length < 2 || back.length < 2) return 0;
  const outCum = cumulativePolylineLengthsFt(outbound);
  const samples = resamplePolyline(back, stepFt);
  if (!samples.length) return 0;
  let near = 0;
  for (const p of samples) {
    if (projectPointOntoPolylineFt(p, outbound, outCum).offRouteFt <= bufferFt) near++;
  }
  return near / samples.length;
}

/** Loops whose return leg retraces more than this are "out and back". */
export const LOOP_OVERLAP_MAX = 0.6;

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
  const elements = await overpassElements<OverpassGeomElement>(
    query, "nlRoute", { timeoutMs: OVERPASS_TIMEOUT_MS },
  );
  return elements == null ? null : { elements };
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
 * walking order instead of doubling back. Labels ride along with their
 * points.
 */
export function insertAlongChainLabeled(
  chain: readonly LonLat[],
  chainLabels: readonly (string | null)[],
  extras: readonly { pos: LonLat; label: string | null }[],
): { vias: LonLat[]; labels: (string | null)[] } {
  const cum = cumulativePolylineLengthsFt(chain);
  const entries: Array<{ alongFt: number; pos: LonLat; label: string | null }> = [];
  for (let i = 1; i < chain.length - 1; i++) {
    entries.push({ alongFt: cum[i], pos: chain[i], label: chainLabels[i - 1] ?? null });
  }
  for (const e of extras) {
    entries.push({
      alongFt: projectPointOntoPolylineFt(e.pos, chain, cum).distanceAlongRouteFt,
      pos: e.pos,
      label: e.label,
    });
  }
  entries.sort((a, b) => a.alongFt - b.alongFt);
  return { vias: entries.map((e) => e.pos), labels: entries.map((e) => e.label) };
}

/** Positions-only form kept for existing callers/tests. */
export function insertAlongChain(
  chain: readonly LonLat[],
  extras: readonly LonLat[],
): LonLat[] {
  return insertAlongChainLabeled(
    chain,
    chain.slice(1, -1).map(() => null),
    extras.map((pos) => ({ pos, label: null })),
  ).vias;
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

/** A nearby mapped place whose name matches the query's leading name
 *  (case-insensitive, ignoring a trailing locality). Lets "Bethesda
 *  Fountain, Central Park" resolve from the context list without a
 *  Nominatim round trip, and guarantees the in-park copy wins over a
 *  same-named place elsewhere. */
export function matchContextPlace(
  query: string,
  places: readonly NamedPlace[],
): NamedPlace | null {
  const name = queryLadder(query).at(-1)!.toLowerCase();
  if (name.length < 3) return null;
  return (
    places.find((p) => p.name.toLowerCase() === name) ??
    places.find(
      (p) => p.name.toLowerCase().startsWith(name) || name.startsWith(p.name.toLowerCase()),
    ) ??
    null
  );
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
// --------------------------------------------------------------------------- //
// Generic place words ("the library"): nearest of that kind, not a name search
// --------------------------------------------------------------------------- //

/**
 * Category words a walker says without a proper name, mapped to the OSM
 * tag that defines the kind. "From the library" means the NEAREST library;
 * a name search for "library" returns whatever places have that word in
 * their name, anywhere (field report: a library in Texas). These are
 * answered from our own Overpass server by distance instead. The table is
 * also the injection guard: only these fixed tag pairs ever reach a query.
 */
export const PLACE_CATEGORIES: Record<string, { key: string; value: string; noun: string }> = {
  library: { key: "amenity", value: "library", noun: "library" },
  playground: { key: "leisure", value: "playground", noun: "playground" },
  cafe: { key: "amenity", value: "cafe", noun: "cafe" },
  "coffee shop": { key: "amenity", value: "cafe", noun: "coffee shop" },
  restaurant: { key: "amenity", value: "restaurant", noun: "restaurant" },
  pharmacy: { key: "amenity", value: "pharmacy", noun: "pharmacy" },
  drugstore: { key: "amenity", value: "pharmacy", noun: "pharmacy" },
  bathroom: { key: "amenity", value: "toilets", noun: "bathroom" },
  restroom: { key: "amenity", value: "toilets", noun: "restroom" },
  toilets: { key: "amenity", value: "toilets", noun: "bathroom" },
  "water fountain": { key: "amenity", value: "drinking_water", noun: "water fountain" },
  "drinking fountain": { key: "amenity", value: "drinking_water", noun: "water fountain" },
  fountain: { key: "amenity", value: "fountain", noun: "fountain" },
  bench: { key: "amenity", value: "bench", noun: "bench" },
  "bus stop": { key: "highway", value: "bus_stop", noun: "bus stop" },
  "subway station": { key: "railway", value: "station", noun: "station" },
  subway: { key: "railway", value: "station", noun: "station" },
  "train station": { key: "railway", value: "station", noun: "station" },
  station: { key: "railway", value: "station", noun: "station" },
  museum: { key: "tourism", value: "museum", noun: "museum" },
  supermarket: { key: "shop", value: "supermarket", noun: "supermarket" },
  "grocery store": { key: "shop", value: "supermarket", noun: "grocery store" },
  bakery: { key: "shop", value: "bakery", noun: "bakery" },
  bank: { key: "amenity", value: "bank", noun: "bank" },
  atm: { key: "amenity", value: "atm", noun: "ATM" },
  "post office": { key: "amenity", value: "post_office", noun: "post office" },
  hospital: { key: "amenity", value: "hospital", noun: "hospital" },
  school: { key: "amenity", value: "school", noun: "school" },
  church: { key: "amenity", value: "place_of_worship", noun: "place of worship" },
  park: { key: "leisure", value: "park", noun: "park" },
  "dog park": { key: "leisure", value: "dog_park", noun: "dog park" },
  gym: { key: "leisure", value: "fitness_centre", noun: "gym" },
  hotel: { key: "tourism", value: "hotel", noun: "hotel" },
  "police station": { key: "amenity", value: "police", noun: "police station" },
  "fire station": { key: "amenity", value: "fire_station", noun: "fire station" },
};

/** How far from the anchor a generic place may be. A mile and a half is a
 *  half-hour walk; beyond it "the library" should not silently mean one
 *  across town. */
const CATEGORY_RADIUS_M = 2400;

/**
 * The category a query names generically, or null when it is a proper
 * name. Looks only at the leading name ("library, New York" -> "library"),
 * strips an article or "nearest/closest/local", and requires an exact
 * table hit, so "Brooklyn Public Library" stays a name search.
 */
export function categoryForQuery(query: string): { key: string; value: string; noun: string } | null {
  const bare = (query.split(",")[0] ?? "")
    .toLowerCase()
    .replace(/[.!?'"]/g, "")
    .replace(/^(the|a|an|my)\s+/, "")
    .replace(/^(nearest|closest|nearby|local)\s+/, "")
    .replace(/^(the|a|an)\s+/, "")
    .trim();
  return PLACE_CATEGORIES[bare] ?? null;
}

interface OverpassCategoryElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export function categoryQuery(
  cat: { key: string; value: string },
  near: LonLat,
  radiusM = CATEGORY_RADIUS_M,
): string {
  const around = `(around:${radiusM},${near[1]},${near[0]})`;
  return (
    `[out:json][timeout:10];\n(\n` +
    `  node["${cat.key}"="${cat.value}"]${around};\n` +
    `  way["${cat.key}"="${cat.value}"]${around};\n` +
    `);\nout center tags;`
  );
}

/** Nearest element to `near`; named ones win ties within 150 ft so the
 *  spoken label is a real name when one is available. Pure, for tests. */
export function nearestCategoryPlace(
  elements: readonly OverpassCategoryElement[],
  near: LonLat,
  noun: string,
): { pos: LonLat; label: string; distanceFt: number } | null {
  let best: { pos: LonLat; label: string; distanceFt: number; named: boolean } | null = null;
  for (const el of elements) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    const pos: LonLat = [lon, lat];
    const d = haversineFt(near, pos);
    const name = el.tags?.name?.trim();
    const cand = { pos, label: name || `the nearest ${noun}`, distanceFt: d, named: !!name };
    if (
      !best ||
      d < best.distanceFt - 150 ||
      (Math.abs(d - best.distanceFt) <= 150 && cand.named && !best.named)
    ) {
      best = cand;
    }
  }
  return best ? { pos: best.pos, label: best.label, distanceFt: best.distanceFt } : null;
}

/** Nearest place of a generic kind around `near`, from Overpass. Null when
 *  none is mapped within range or the lookup failed (caller falls back to
 *  the name search). */
export async function findNearestOfCategory(
  cat: { key: string; value: string; noun: string },
  near: LonLat,
): Promise<{ pos: LonLat; label: string; distanceFt: number } | null> {
  const elements = await overpassElements<OverpassCategoryElement>(
    categoryQuery(cat, near), "nlCategory", { timeoutMs: OVERPASS_TIMEOUT_MS },
  );
  if (!elements?.length) return null;
  return nearestCategoryPlace(elements, near, cat.noun);
}

interface ResolvedPlace {
  hit: GeocodeResult | null;
  /** When nothing usable was within the cap but the geocoder did know the
   *  name: the nearest rejected candidate, so the error can say "X is 40
   *  miles from you" instead of "I couldn't find X". Carries the result so
   *  a caller that allows far places (the start) can still use it, with a
   *  spoken warning. */
  tooFar: { label: string; distanceFt: number; result: GeocodeResult } | null;
}

/**
 * Resolve a place name, NEAREST FIRST. The unspoken assumption behind
 * every request is that named places are near the walker (the anchor:
 * their position for a start, the start for vias and the destination).
 *
 *  1. Generic words ("the library") go to Overpass: the nearest one of
 *     that kind, by distance.
 *  2. A hard-bounded name search around the anchor (full query, then the
 *     bare name). A locally mapped name must win over a same-named place
 *     elsewhere, which a soft bias only "prefers".
 *  3. The soft-biased ladder, for names just outside the bounded box but
 *     within the walkable cap, and for requests with no anchor.
 *
 * Anything found only beyond the cap is returned as `tooFar`, never as a
 * hit, so no caller can use a far-away match silently.
 */
async function resolvePlaceDetailed(
  query: string,
  near: LonLat | null,
  opts: { polygon?: boolean; maxDistanceFt?: number } = {},
): Promise<ResolvedPlace> {
  const cap = opts.maxDistanceFt ?? MAX_PLACE_DISTANCE_FT;
  let tooFar: ResolvedPlace["tooFar"] = null;
  const noteRejected = (hits: readonly GeocodeResult[]) => {
    if (!near) return;
    const nearest = pickNearest(hits, near, Infinity);
    if (!nearest) return;
    const d = haversineFt(near, nearest.position);
    if (!tooFar || d < tooFar.distanceFt) {
      tooFar = { label: shortLabel(nearest.display), distanceFt: d, result: nearest };
    }
  };
  const ladder = queryLadder(query);

  if (near) {
    // 1. Generic category word: nearest of its kind.
    const cat = categoryForQuery(query);
    if (cat) {
      const found = await findNearestOfCategory(cat, near);
      if (found) {
        return { hit: { display: found.label, position: found.pos }, tooFar: null };
      }
    }
    // 2. Bounded to the anchor's surroundings.
    for (const q of [...new Set([ladder[0], ladder[ladder.length - 1]])]) {
      const hits = await geocodeSpaced(q, {
        near,
        bounded: true,
        polygon: opts.polygon,
        limit: 10,
      });
      const best = pickNearest(hits, near, cap);
      if (best) return { hit: best, tooFar: null };
      noteRejected(hits);
    }
  }
  // 3. Soft-biased ladder.
  for (const q of ladder) {
    const hits = await geocodeSpaced(q, {
      near: near ?? undefined,
      polygon: opts.polygon,
      limit: 5,
    });
    const best = pickNearest(hits, near, near ? cap : Infinity);
    if (best) return { hit: best, tooFar: null };
    noteRejected(hits);
  }
  return { hit: null, tooFar };
}

/** Spoken failure for a place that exists but is not walkable from the
 *  start: says how far, and how to phrase a walk that starts there. */
export function tooFarMessage(label: string, distanceFt: number): string {
  return (
    `${label} is about ${milesPhrase(distanceFt)} from you, too far to walk from here. ` +
    `To plan a walk there, say where to start, for example "from Columbus Circle around ${label}".`
  );
}

/** Spoken distance for warnings. */
function milesPhrase(ft: number): string {
  return ft < 1000 ? `${Math.round(ft / 10) * 10} feet` : `${(ft / 5280).toFixed(1)} miles`;
}

/** Warnings for a resolved destination/via relative to where the walk
 *  starts: leaving the park the user is in, or simply far away. Both are
 *  spoken before Confirm so leaving the park is an explicit choice. */
export function placeWarnings(
  label: string,
  pos: LonLat,
  start: LonLat,
  context: PlaceContext | null,
): string[] {
  const out: string[] = [];
  const d = haversineFt(start, pos);
  if (context?.parkName && context.parkBounds && !outsideBounds(start, context.parkBounds) &&
      outsideBounds(pos, context.parkBounds)) {
    out.push(`${label} is outside ${context.parkName}, about ${milesPhrase(d)} away`);
  } else if (d > FAR_PLACE_WARN_FT) {
    out.push(`${label} is about ${milesPhrase(d)} away`);
  }
  return out;
}

export interface ResolveOptions {
  /** Pre-fetched place context (park + nearby names). When omitted and a
   *  location is known, it is looked up (cached) before the proxy call. */
  context?: PlaceContext | null;
}

export async function resolveNlRequest(
  utterance: string,
  currentLoc: LonLat | null,
  onProgress?: (spoken: string) => void,
  opts: ResolveOptions = {},
): Promise<NlOutcome> {
  onProgress?.("Understanding your walk.");
  const context =
    opts.context !== undefined
      ? opts.context
      : currentLoc
        ? await withTimeout(getPlaceContext(currentLoc), CONTEXT_BUDGET_MS, null)
        : null;
  const intent = await parseUtterance(utterance, currentLoc, context);

  if (intent.clarify) {
    return { kind: "clarify", question: intent.clarify.question, options: intent.clarify.options };
  }

  onProgress?.("Finding places.");
  // Start. Resolved nearest-first around the walker, like every other
  // place. Planning a walk somewhere else ("the zoo" said from upstate)
  // stays possible, but a start far from the walker is never silent: it
  // is read back with its distance and needs an explicit Confirm.
  let start: { pos: LonLat; label: string };
  const startWarnings: string[] = [];
  if (intent.start_query) {
    const ctxHit = context ? matchContextPlace(intent.start_query, context.places) : null;
    let hit: { position: LonLat; display: string } | null = null;
    if (ctxHit) {
      hit = { position: ctxHit.pos, display: ctxHit.name };
    } else {
      const r = await resolvePlaceDetailed(intent.start_query, currentLoc);
      hit = r.hit ?? r.tooFar?.result ?? null;
    }
    if (!hit) {
      throw new NlRouteError(
        "start",
        `I couldn't find ${shortLabel(intent.start_query)}. Try the search boxes instead.`,
      );
    }
    start = { pos: hit.position, label: shortLabel(hit.display) };
    if (currentLoc) {
      const d = haversineFt(currentLoc, start.pos);
      if (d > FAR_PLACE_WARN_FT) {
        startWarnings.push(
          `The starting point, ${start.label}, is about ${milesPhrase(d)} from where you are`,
        );
      }
    } else {
      startWarnings.push(
        `I don't have your location, so I could not check that ${start.label} is the one near you`,
      );
    }
  } else {
    if (!currentLoc) {
      throw new NlRouteError(
        "start",
        "I need your location to start from here. Turn on location or name a starting point.",
      );
    }
    start = { pos: currentLoc, label: "Current location" };
  }

  const profile: NlPlan["profile"] =
    intent.profile_hint === "smoothest" ? "pedestrian-smooth" : "pedestrian";

  // Open-ended walk: nothing named, ends where it starts. Build candidate
  // loops and let the user choose (co-planning), instead of failing.
  const openEnded =
    intent.roundtrip && intent.via_queries.length === 0 && !intent.end_query;
  if (openEnded) {
    const targetFt = targetLoopFt(intent);
    const options = buildLoopOptions(
      start.pos, targetFt, context?.places ?? [], context?.parkBounds ?? null,
    );
    if (!options.length) {
      throw new NlRouteError("loop", "I couldn't build a loop from here. Try naming a place to walk around.");
    }
    const minutes = Math.round(targetFt / WALK_FT_PER_MIN);
    const where = context?.parkName ? ` in ${context.parkName}` : "";
    const plans = options.map((o, i) => {
      const label = `Option ${i + 1}: ${o.label}`;
      const plan: NlPlan = {
        start,
        end: start,
        vias: o.vias,
        viaLabels: o.viaLabels,
        roundtrip: true,
        degraded: false,
        profile,
        spokenSummary: `a ${minutes} minute loop${where}, ${o.label}`,
        warnings: [...startWarnings],
        targetLengthFt: targetFt,
        synthetic: o.synthetic,
      };
      return { label, plan };
    });
    if (plans.length === 1) return { kind: "plan", plan: plans[0].plan };
    const question =
      `I can plan a ${minutes} minute loop${where}. ` +
      plans.map((p) => p.label).join(". ") + ". Which one?";
    return { kind: "options", question, options: plans };
  }

  // Vias.
  let vias: LonLat[] = [];
  let viaLabels: (string | null)[] = [];
  let degraded = false;
  const warnings: string[] = [...startWarnings];
  const viaResults: GeocodeResult[] = [];
  for (const q of intent.via_queries) {
    const ctxHit = context ? matchContextPlace(q, context.places) : null;
    // Context matches are points; a loop needs the feature's polygon, so
    // for a single roundtrip via always ask Nominatim (it brings geometry).
    const wantPolygon = intent.roundtrip && intent.via_queries.length === 1;
    let hit: GeocodeResult | null;
    if (ctxHit && !wantPolygon) {
      hit = { position: ctxHit.pos, display: ctxHit.name };
    } else {
      const r = await resolvePlaceDetailed(q, start.pos, { polygon: true });
      hit = r.hit;
      if (!hit && r.tooFar) {
        throw new NlRouteError("via", tooFarMessage(r.tooFar.label, r.tooFar.distanceFt));
      }
    }
    if (!hit) {
      throw new NlRouteError(
        "via",
        `I couldn't find ${shortLabel(q)} nearby. Try the search boxes instead.`,
      );
    }
    viaResults.push(hit);
    warnings.push(...placeWarnings(shortLabel(hit.display), hit.position, start.pos, context));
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
      viaLabels = loopVias.map(() => null); // perimeter points: never "arrived at"
    } else {
      // No usable perimeter: honest out-and-back to the feature itself.
      vias = [feature.position];
      viaLabels = [shortLabel(feature.display)];
      degraded = true;
    }
  } else {
    vias = viaResults.map((r) => r.position);
    viaLabels = viaResults.map((r) => shortLabel(r.display));
  }

  // End.
  let end: { pos: LonLat; label: string };
  if (intent.roundtrip || !intent.end_query) {
    end = { pos: start.pos, label: start.label };
  } else {
    const ctxHit = context ? matchContextPlace(intent.end_query, context.places) : null;
    let hit: GeocodeResult | null;
    if (ctxHit) {
      hit = { position: ctxHit.pos, display: ctxHit.name };
    } else {
      const r = await resolvePlaceDetailed(intent.end_query, start.pos);
      hit = r.hit;
      if (!hit && r.tooFar) {
        throw new NlRouteError("end", tooFarMessage(r.tooFar.label, r.tooFar.distanceFt));
      }
    }
    if (!hit) {
      throw new NlRouteError(
        "end",
        `I couldn't find ${shortLabel(intent.end_query)} nearby. Try the search boxes instead.`,
      );
    }
    end = { pos: hit.position, label: shortLabel(hit.display) };
    warnings.push(...placeWarnings(end.label, end.pos, start.pos, context));
  }

  // Amenity stops ("a bathroom along the way"): found geometrically near
  // the planned chain, inserted in walking order. Not finding one softens
  // the announcement instead of failing the plan.
  const missingStops: string[] = [];
  if (intent.amenity_stops.length) {
    onProgress?.("Finding stops along the way.");
    const chain: LonLat[] = [start.pos, ...vias, end.pos];
    const extras: Array<{ pos: LonLat; label: string | null }> = [];
    for (const kind of intent.amenity_stops) {
      const p = await findAmenity(kind, chain);
      if (p) extras.push({ pos: p, label: AMENITY_LABELS[kind] ?? kind });
      else missingStops.push(AMENITY_LABELS[kind] ?? kind);
    }
    if (extras.length) {
      const merged = insertAlongChainLabeled(chain, viaLabels, extras);
      vias = merged.vias;
      viaLabels = merged.labels;
    }
  }

  let spokenSummary = intent.spoken_gloss;
  if (degraded) {
    spokenSummary += " — I couldn't map the full loop, so this is out and back";
  }
  for (const m of missingStops) {
    const w = `I couldn't find ${m} along the way`;
    warnings.push(w);
    spokenSummary += ` — ${w}`;
  }
  for (const w of warnings) {
    if (!spokenSummary.includes(w)) spokenSummary += ` — ${w}`;
  }

  return {
    kind: "plan",
    plan: {
      start,
      end,
      vias,
      viaLabels,
      roundtrip: intent.roundtrip,
      degraded,
      profile,
      spokenSummary,
      warnings,
    },
  };
}

/** Back-compat wrapper: plan or throw (questions/options become a spoken
 *  "say it again" error). New callers use resolveNlRequest. */
export async function resolveNlPlan(
  utterance: string,
  currentLoc: LonLat | null,
  onProgress?: (spoken: string) => void,
): Promise<NlPlan> {
  const out = await resolveNlRequest(utterance, currentLoc, onProgress);
  if (out.kind === "plan") return out.plan;
  if (out.kind === "options") return out.options[0].plan;
  throw new NlRouteError("parse", out.question);
}
