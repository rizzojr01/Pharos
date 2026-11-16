/**
 * Typed coordinate pairs for the Plan screen's "Coords" inputs.
 *
 * People paste coordinates in both orders: "lon, lat" (GeoJSON, OSM tools,
 * this app's placeholder) and "lat, lon" (what Google Maps and Apple Maps
 * copy). Magnitude alone can only tell them apart when one value is over
 * 90 -- then it must be the longitude. In Pharos's service area it never
 * is: New York is about 40.8 N, 74.0 W, both under 90. The old parser
 * treated every such pair as lon,lat, so a latitude-first paste planned a
 * route near Antarctica and failed with "outside Pharos's map coverage"
 * (field bug N2).
 *
 * When both readings are valid coordinates, we pick the one nearer an
 * anchor: the walker's GPS fix when the app has one, the start point when
 * reading the destination, and otherwise New York, the only area the
 * routing graph covers. The two readings of a real pair are almost always
 * thousands of miles apart, so "nearer the anchor" is decisive in practice.
 * Out-of-range pairs (|lat| > 90 or |lon| > 180 either way round) are
 * rejected here instead of being sent to the router.
 */

import { haversineFt, type LonLat } from "./beacon";

/** Default anchor when nothing better is known: Central Park, the middle of
 *  the New York City routing graph (osrm/README.md). */
export const SERVICE_AREA_ANCHOR: LonLat = [-73.9665, 40.7812];

/** Two numbers separated by one comma, semicolon or run of spaces -- any
 *  single separator, so a keyboard without a comma key still works. */
const PAIR_RE = /^([-+]?\d+(?:\.\d+)?)\s*[,;\s]\s*([-+]?\d+(?:\.\d+)?)$/;

function isValid([lon, lat]: LonLat): boolean {
  return Math.abs(lon) <= 180 && Math.abs(lat) <= 90;
}

/** Parse "lon,lat" or "lat,lon" into [lon, lat], or null when the text is
 *  not a valid coordinate pair in either order. `anchor` breaks the tie
 *  when both orders are valid (see module comment). */
export function parseCoordPair(
  s: string,
  anchor: LonLat | null = null,
): LonLat | null {
  const m = s.trim().match(PAIR_RE);
  if (!m) return null;
  const a = parseFloat(m[1]);
  const b = parseFloat(m[2]);
  const asLonLat: LonLat = [a, b];
  const asLatLon: LonLat = [b, a];
  const lonLatOk = isValid(asLonLat);
  const latLonOk = isValid(asLatLon);
  if (lonLatOk && !latLonOk) return asLonLat;
  if (latLonOk && !lonLatOk) return asLatLon;
  if (!lonLatOk && !latLonOk) return null;
  const ref = anchor ?? SERVICE_AREA_ANCHOR;
  return haversineFt(ref, asLatLon) < haversineFt(ref, asLonLat)
    ? asLatLon
    : asLonLat;
}
