/**
 * Pedestrian / bicycle / driving routing client.
 *
 * Mirrors `fetch_route()` and `PROFILES` in beacon_placement.py: walks an
 * ordered fallback chain so that one dead public server doesn't block the
 * whole pipeline.
 *
 * Pedestrian routing goes EXCLUSIVELY to our self-hosted OSRM (stock foot
 * profile with `weight_name = 'distance'` — see osrm/README.md). The
 * public FOSSGIS profile penalizes unpaved surfaces, which steered routes
 * off paths like Central Park's reservoir running track even when they
 * were shorter AND faster; ours returns the shortest mapped footpath.
 * There is deliberately NO public-server fallback for walking routes: a
 * fallback would silently swap the cost function that planned the route.
 * Outside the NYC extract, or with the Fly machine down, planning fails
 * with a clear error instead.
 *
 * All endpoints return `Access-Control-Allow-Origin: *`, so we can call
 * them directly from the (WKWebView) browser context.
 */

// Explicit .ts extension: this module is also imported by the node-run
// tools/ scripts (--experimental-strip-types), whose ESM loader needs it.
import {
  polylineLengthFt,
  resamplePolyline,
  type LonLat,
} from "./beacon.ts";

export type Profile =
  | "auto"
  | "pedestrian"
  /** Turn-penalized foot routing: trades ~1% extra distance for ~25% fewer
   *  sharp junction turns (see osrm/foot-smooth.lua). Falls back to plain
   *  pedestrian endpoints when the self-hosted router is unreachable. */
  | "pedestrian-smooth"
  | "bicycle";

interface OsrmEndpoint {
  kind: "osrm";
  url: string;
  /** Request alternatives and pick the geometrically smoothest candidate
   *  (see pickSmoothestRoute). OSRM's turn-penalized profile only prices
   *  turns at junctions -- curvature inside a way is invisible to it -- so
   *  the smoothest candidate (e.g. Central Park's bridle path over the
   *  wiggly reservoir track) often ranks second. Measuring the returned
   *  geometries client-side closes that gap. */
  pickSmoothest?: boolean;
}

interface ValhallaEndpoint {
  kind: "valhalla";
  url: string;
  costing: "pedestrian" | "bicycle" | "auto";
}

type Endpoint = OsrmEndpoint | ValhallaEndpoint;

/** Self-hosted distance-true foot router (osrm/README.md). Overridable via
 *  OSRM_FOOT_URL so the offline tools can target a local Docker instance. */
const OSRM_FOOT_PHAROS =
  (typeof process !== "undefined" && process.env?.OSRM_FOOT_URL) ||
  "https://pharos-osrm.fly.dev/route/v1/foot";
const OSRM_FOOT_SMOOTH =
  (typeof process !== "undefined" && process.env?.OSRM_FOOT_SMOOTH_URL) ||
  "https://pharos-osrm.fly.dev/smooth/route/v1/foot";
const OSRM_BIKE = "https://routing.openstreetmap.de/routed-bike/route/v1/bike";
const OSRM_CAR = "https://router.project-osrm.org/route/v1/driving";
const VALHALLA = "https://valhalla1.openstreetmap.de/route";

const PROFILES: Record<Profile, Endpoint[]> = {
  auto: [{ kind: "osrm", url: OSRM_CAR }],
  // Pedestrian routing is DELIBERATELY pharos-osrm only. The public
  // FOSSGIS profile has different routing semantics (it penalizes
  // unpaved surfaces, steering routes off park paths) — the entire
  // reason the self-hosted server exists. A silent fallback would
  // quietly change which cost function planned the route, which is
  // worse than a clean "outside coverage / server unreachable" error.
  pedestrian: [{ kind: "osrm", url: OSRM_FOOT_PHAROS }],
  "pedestrian-smooth": [
    { kind: "osrm", url: OSRM_FOOT_SMOOTH, pickSmoothest: true },
    // graceful degradation: same server, our distance-true profile
    { kind: "osrm", url: OSRM_FOOT_PHAROS },
  ],
  bicycle: [
    { kind: "osrm", url: OSRM_BIKE },
    { kind: "valhalla", url: VALHALLA, costing: "bicycle" },
  ],
};

const DEFAULT_TIMEOUT_MS = 10_000;

export interface RouteResult {
  coords: LonLat[];
  backend: string;
  distanceFt: number | null;
  durationSec: number | null;
}

class RoutingError extends Error {
  public readonly underlying?: unknown;
  /** True when the request was answerable but lies outside the routing
   *  graph's coverage (vs. a server/network failure). */
  public readonly outsideCoverage: boolean;
  constructor(
    message: string,
    underlying?: unknown,
    outsideCoverage = false,
  ) {
    super(message);
    this.name = "RoutingError";
    this.underlying = underlying;
    this.outsideCoverage = outsideCoverage;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // Abort AND race the clock: CapacitorHttp's native layer ignores the
    // abort signal and its own default timeout is ten minutes, so a silent
    // geocoder or router would otherwise stall planning for that long.
    return await Promise.race([
      fetch(url, { ...init, signal: ac.signal }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`timed out after ${timeoutMs / 1000} s`)), timeoutMs),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Distance-sorted copy of geocoder results, nearest to `near` first. */
export function sortByDistance(
  results: readonly GeocodeResult[],
  near: LonLat,
): GeocodeResult[] {
  const d = (r: GeocodeResult) =>
    (r.position[0] - near[0]) ** 2 * Math.cos((near[1] * Math.PI) / 180) ** 2 +
    (r.position[1] - near[1]) ** 2;
  return [...results].sort((a, b) => d(a) - d(b));
}

/** Bend severity: direction changes measured over a +-3-sample (60 ft)
 *  window on the 20 ft-resampled polyline. Each deduplicated bend sharper
 *  than 30 degrees contributes (peakAngle/90)^2, so one right angle costs 1
 *  and a gentle 45-degree kink 0.25. Distinguishes "one hard corner" from
 *  "several mild bends" where a flat count cannot. */
function bendSeverity(coords: readonly LonLat[], threshDeg = 30): number {
  const s = resamplePolyline(coords, 20);
  const w = 3;
  const angles: number[] = [];
  for (let m = w; m < s.length - w; m++) {
    const a = s[m - w];
    const p = s[m];
    const b = s[m + w];
    const sx = Math.cos((p[1] * Math.PI) / 180);
    const ux = (p[0] - a[0]) * sx;
    const uy = p[1] - a[1];
    const vx = (b[0] - p[0]) * sx;
    const vy = b[1] - p[1];
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu === 0 || lv === 0) {
      angles.push(0);
      continue;
    }
    const cos = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / (lu * lv)));
    angles.push((Math.acos(cos) * 180) / Math.PI);
  }
  let severity = 0;
  let last = -10;
  for (let i = 0; i < angles.length; i++) {
    if (angles[i] > threshDeg && i - last > 6) {
      const peak = Math.max(...angles.slice(Math.max(0, i - 3), i + 4));
      severity += (peak / 90) ** 2;
      last = i;
    }
  }
  return severity;
}

/** Among route candidates within +10% of the shortest, pick the lowest bend
 *  severity; near-ties (<0.05) go to the shorter route. Exported for tests. */
export function pickSmoothestRoute(
  candidates: ReadonlyArray<readonly LonLat[]>,
): number {
  if (candidates.length <= 1) return 0;
  const lens = candidates.map((c) => polylineLengthFt(c));
  const cap = Math.min(...lens) * 1.1;
  let best = -1;
  let bestSev = Infinity;
  candidates.forEach((c, i) => {
    if (lens[i] > cap) return;
    const sev = bendSeverity(c);
    if (
      sev < bestSev - 0.05 ||
      (Math.abs(sev - bestSev) <= 0.05 && best >= 0 && lens[i] < lens[best])
    ) {
      best = i;
      bestSev = Math.min(sev, bestSev);
    }
  });
  return best < 0 ? 0 : best;
}

/** OSRM route URL for an ordered coordinate list (start, ...vias, end).
 *  OSRM rejects `alternatives` with more than 2 waypoints, so the
 *  smoothest-candidate request is only made on plain start->end routes;
 *  via routes still run on the turn-penalized graph, they just take its
 *  single best route. Exported for tests. */
export function buildOsrmUrl(
  endpoint: OsrmEndpoint,
  coords: readonly LonLat[],
): string {
  const locs = coords.map(([lon, lat]) => `${lon},${lat}`).join(";");
  const alt =
    endpoint.pickSmoothest && coords.length === 2 ? `&alternatives=3` : "";
  return `${endpoint.url}/${locs}?overview=full&geometries=geojson${alt}`;
}

async function fetchOsrm(
  endpoint: OsrmEndpoint,
  start: LonLat,
  end: LonLat,
  vias: readonly LonLat[] = [],
): Promise<RouteResult> {
  const url = buildOsrmUrl(endpoint, [start, ...vias, end]);
  const resp = await fetchWithTimeout(url);
  if (!resp.ok) {
    throw new RoutingError(`OSRM HTTP ${resp.status}`);
  }
  const data = await resp.json();
  if (data.code !== "Ok" || !data.routes?.length) {
    throw new RoutingError(`OSRM error: ${data.message ?? data.code}`);
  }
  // Coverage guard: a regional OSRM (our NYC-extract server) happily
  // snaps out-of-coverage waypoints to the nearest edge of its graph --
  // miles away -- and "succeeds" with a garbage route (a 0-beacon trip
  // pointing at the graph boundary). waypoints[].distance is meters
  // from each input point to its snap.
  const MAX_SNAP_M = 500;
  const badSnap = (data.waypoints as Array<{ distance?: number }> | undefined)?.find(
    (w) => typeof w.distance === "number" && w.distance > MAX_SNAP_M,
  );
  if (badSnap) {
    throw new RoutingError(
      "This area is outside Pharos's map coverage (New York City).",
      undefined,
      true,
    );
  }
  const all: LonLat[][] = data.routes.map((r: any) =>
    (r.geometry.coordinates as number[][]).map((c) => [c[0], c[1]] as LonLat),
  );
  const idx = endpoint.pickSmoothest ? pickSmoothestRoute(all) : 0;
  const route = data.routes[idx];
  return {
    coords: all[idx],
    backend: "osrm-foot/bike",
    distanceFt:
      typeof route.distance === "number" ? route.distance * 3.28084 : null,
    durationSec: typeof route.duration === "number" ? route.duration : null,
  };
}

// Polyline6 decoder for Valhalla's `shape` field (Google polyline at 1e-6).
function decodePolyline(s: string, precision = 6): LonLat[] {
  const factor = 10 ** precision;
  const coords: LonLat[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < s.length) {
    let result = 1;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 1;
    shift = 0;
    do {
      b = s.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lng / factor, lat / factor]);
  }
  return coords;
}

async function fetchValhalla(
  endpoint: ValhallaEndpoint,
  start: LonLat,
  end: LonLat,
  vias: readonly LonLat[] = [],
): Promise<RouteResult> {
  const body = JSON.stringify({
    locations: [start, ...vias, end].map(([lon, lat]) => ({ lon, lat })),
    costing: endpoint.costing,
  });
  const resp = await fetchWithTimeout(endpoint.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!resp.ok) {
    throw new RoutingError(`Valhalla HTTP ${resp.status}`);
  }
  const data = await resp.json();
  if (!data.trip?.legs?.length) {
    throw new RoutingError(`Valhalla error: ${JSON.stringify(data.error ?? data)}`);
  }
  const coords: LonLat[] = [];
  for (const leg of data.trip.legs) {
    const decoded = decodePolyline(leg.shape, 6);
    if (
      coords.length &&
      decoded.length &&
      coords[coords.length - 1][0] === decoded[0][0] &&
      coords[coords.length - 1][1] === decoded[0][1]
    ) {
      coords.push(...decoded.slice(1));
    } else {
      coords.push(...decoded);
    }
  }
  const summary = data.trip.summary;
  return {
    coords,
    backend: "valhalla",
    distanceFt: typeof summary?.length === "number" ? summary.length * 5280 : null,
    durationSec: typeof summary?.time === "number" ? summary.time : null,
  };
}

export async function fetchRoute(
  start: LonLat,
  end: LonLat,
  profile: Profile = "pedestrian",
  /** Ordered intermediate waypoints. Required for loop routes (OSRM
   *  collapses start == end to a zero-length route without at least one
   *  via forcing it away from the trivial answer). */
  vias: readonly LonLat[] = [],
): Promise<RouteResult> {
  const chain = PROFILES[profile];
  let lastErr: unknown;
  for (const endpoint of chain) {
    try {
      if (endpoint.kind === "osrm") {
        return await fetchOsrm(endpoint, start, end, vias);
      }
      return await fetchValhalla(endpoint, start, end, vias);
    } catch (err) {
      // Outside-coverage is a property of the request, not the endpoint;
      // surface it directly instead of masking it as a backend failure.
      if (err instanceof RoutingError && err.outsideCoverage) throw err;
      lastErr = err;
    }
  }
  throw new RoutingError(
    `All routing backends for profile "${profile}" failed`,
    lastErr,
  );
}

// --------------------------------------------------------------------------- //
// Optional: Nominatim geocoder (OSM-hosted, ~1 rps fair use)
// --------------------------------------------------------------------------- //

export interface GeocodeResult {
  display: string;
  position: LonLat;
  /** OSM object kind, when Nominatim reported it. */
  osmType?: "node" | "way" | "relation";
  osmId?: number;
  /** Full feature geometry (GeoJSON), present when `polygon` was requested
   *  and Nominatim had one. Used to derive loop via-waypoints. */
  geometry?: { type: string; coordinates: unknown };
}

export interface GeocodeOptions {
  /** Soft-bias results toward this location (Nominatim viewbox, unbounded). */
  near?: LonLat;
  /** Half-size of the bias box, default 5 km. */
  radiusKm?: number;
  /** Restrict results to the viewbox instead of merely preferring it
   *  (bounded=1). Rescues locally-mapped names that global ranking
   *  buries under same-named places elsewhere. */
  bounded?: boolean;
  /** Request the feature's GeoJSON geometry (polygon_geojson=1). */
  polygon?: boolean;
  limit?: number;
}

export async function geocode(
  query: string,
  opts: GeocodeOptions = {},
): Promise<GeocodeResult[]> {
  let url =
    `https://nominatim.openstreetmap.org/search?format=json` +
    `&limit=${opts.limit ?? 5}&q=${encodeURIComponent(query)}`;
  if (opts.near) {
    const dDeg = (opts.radiusKm ?? 5) / 111; // ~111 km per degree
    const [lon, lat] = opts.near;
    // viewbox = x1,y1,x2,y2 (lon,lat corners); bounded=0 is a soft bias,
    // bounded=1 a hard restriction.
    url +=
      `&viewbox=${lon - dDeg},${lat + dDeg},${lon + dDeg},${lat - dDeg}` +
      `&bounded=${opts.bounded ? 1 : 0}`;
  }
  if (opts.polygon) url += `&polygon_geojson=1`;
  const resp = await fetchWithTimeout(url, {
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new RoutingError(`Nominatim HTTP ${resp.status}`);
  }
  const arr = (await resp.json()) as Array<{
    display_name: string;
    lon: string;
    lat: string;
    osm_type?: string;
    osm_id?: number;
    geojson?: { type: string; coordinates: unknown };
  }>;
  return arr.map((r) => ({
    display: r.display_name,
    position: [parseFloat(r.lon), parseFloat(r.lat)] as LonLat,
    ...(r.osm_type === "node" || r.osm_type === "way" || r.osm_type === "relation"
      ? { osmType: r.osm_type }
      : {}),
    ...(typeof r.osm_id === "number" ? { osmId: r.osm_id } : {}),
    ...(r.geojson ? { geometry: r.geojson } : {}),
  }));
}
