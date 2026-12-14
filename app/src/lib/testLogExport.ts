/**
 * Test-mode session export to GeoJSON and GPX (plan.md T4.1).
 *
 * Why: the session files (gps.jsonl, analysis.jsonl) are complete but only
 * our own tools read them. GeoJSON opens in geojson.io and QGIS with every
 * layer the Test logs map shows; GPX opens in any GPS track viewer. Both
 * are written to <session>/export/ before Share (lib/testLogExportFiles.ts),
 * so the zip carries them.
 *
 *   toGeoJSON(session)  FeatureCollection: the planned route (LineString),
 *                       beacons (Points, index + kind + turn), raw fixes
 *                       (Points, every logged field as properties, strategy
 *                       outputs omitted: they are the tracks), one LineString
 *                       per strategy track, events (turn_now, beacon_confirmed,
 *                       off_route, ...) and shadow_confirm Points, truth taps.
 *                       Each feature has `layer` (route, beacon, fix, track,
 *                       event, shadow_confirm, truth) for styling / filtering.
 *                       Route and beacon features carry `leg`: 0 = the planned
 *                       route, 1.. = the route after each re-route.
 *   toGPX(session, id?) GPX 1.1: one <trk> per strategy (or only `id`), the
 *                       raw fixes as their own track, beacons as <wpt>.
 *
 * Pure and Node-safe (testLogStats.ts only), so the Mac tools can use it.
 */

import type { LonLat } from "./beacon.ts";
import { sessionLayers, type ParsedSession, type Rec } from "./testLogStats.ts";

type Feature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: number[] } | { type: "LineString"; coordinates: number[][] };
  properties: Record<string, unknown>;
};

const pt = (p: LonLat, properties: Record<string, unknown>): Feature =>
  ({ type: "Feature", geometry: { type: "Point", coordinates: [p[0], p[1]] }, properties });
const line = (pts: readonly LonLat[], properties: Record<string, unknown>): Feature =>
  ({ type: "Feature", geometry: { type: "LineString", coordinates: pts.map((p) => [p[0], p[1]]) }, properties });

/** The planned trip, then each successful re-route's trip (from its time). */
function tripsOf(s: ParsedSession): { trip: Rec; derived: Rec | undefined; fromT: number }[] {
  const out = s.meta?.trip ? [{ trip: s.meta.trip as Rec, derived: s.meta.derived as Rec | undefined, fromT: -Infinity }] : [];
  for (const e of s.events) {
    if (e.type === "reroute" && e.ok && e.trip) out.push({ trip: e.trip, derived: e.derived, fromT: e.t });
  }
  return out;
}

/** All of a session's layers as one GeoJSON FeatureCollection. */
export function toGeoJSON(s: ParsedSession): { type: "FeatureCollection"; features: Feature[]; properties: Record<string, unknown> } {
  const features: Feature[] = [];
  tripsOf(s).forEach(({ trip, derived, fromT }, leg) => {
    const turns: ({ kind: string } | null)[] = derived?.beaconTurns ?? [];
    const since = Number.isFinite(fromT) ? fromT : null;
    if (trip?.route?.coords?.length >= 2) {
      features.push(line(trip.route.coords, { layer: "route", leg, since, backend: trip.route.backend ?? null }));
    }
    (trip?.tune?.result?.beacons ?? []).forEach((b: LonLat, i: number) => {
      features.push(pt(b, { layer: "beacon", leg, index: i, kind: trip.beaconKinds?.[i] ?? "normal", turn: turns[i]?.kind ?? null }));
    });
  });
  for (const f of s.fixes) {
    if (f.lon == null || f.lat == null) continue;
    const { strategies: _omit, k: _k, ...props } = f;
    features.push(pt([f.lon, f.lat], { layer: "fix", ...flatten(props) }));
  }
  const L = sessionLayers(s);
  for (const [id, pts] of Object.entries(L.tracks)) {
    if (pts.length >= 2) features.push(line(pts, { layer: "track", strategy: id, selected: id === L.selectedTrack }));
  }
  for (const e of s.events) {
    const pos = (e.nav ?? e.raw) as LonLat | null;
    if (!pos || e.type === "speech" || e.type === "net") continue;
    const { k: _k, nav: _n, raw: _r, trip: _t, derived: _d, ...props } = e;
    features.push(pt(pos, { layer: "event", ...flatten(props) }));
  }
  for (const c of s.shadow) {
    if (!c.pos) continue;
    const { k: _k, pos: _p, raw: _r, ...props } = c;
    features.push(pt(c.pos, { layer: "shadow_confirm", ...flatten(props) }));
  }
  // Marks later undone stay in (nothing is deleted) with undone: true.
  const undone = new Set(s.truths.filter((t) => t.undone).map((t) => t.markId));
  for (const t of s.truths) {
    if (!t.raw) continue;
    const { k: _k, raw: _r, nav: _n, ...props } = t;
    features.push(pt(t.raw, { layer: "truth", ...flatten(props), undone: t.undone || undone.has(t.markId) }));
  }
  return {
    type: "FeatureCollection",
    features,
    properties: { sid: s.meta?.sid ?? null, selected: L.selectedTrack, exportedBy: "Pharos test mode (testLogExport.ts)" },
  };
}

/** Nested objects become dotted keys (GeoJSON viewers show flat properties). */
function flatten(o: Rec, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v as Rec, key, out);
    else out[key] = v;
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const iso = (t: number) => new Date(t).toISOString();

/** GPX 1.1: one track per strategy (or only `strategyId`), plus raw fixes. */
export function toGPX(s: ParsedSession, strategyId?: string): string {
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Pharos test mode" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${esc(String(s.meta?.sid ?? "session"))}</name></metadata>`,
  ];
  tripsOf(s).forEach(({ trip }, leg) => {
    (trip?.tune?.result?.beacons ?? []).forEach((b: LonLat, i: number) => {
      const name = leg ? `route ${leg + 1} beacon ${i}` : `beacon ${i}`;
      out.push(`<wpt lat="${b[1]}" lon="${b[0]}"><name>${name}</name></wpt>`);
    });
  });
  // GPX has no accuracy field (hdop is a different quantity), so accuracy
  // stays in the GeoJSON only.
  const trk = (name: string, pts: { p: LonLat; t: number }[]) => {
    if (!pts.length) return;
    out.push(`<trk><name>${esc(name)}</name><trkseg>`);
    for (const x of pts) {
      out.push(`<trkpt lat="${x.p[1]}" lon="${x.p[0]}"><time>${iso(x.t)}</time></trkpt>`);
    }
    out.push("</trkseg></trk>");
  };
  if (!strategyId) {
    trk("raw fixes", s.fixes.filter((f) => f.lon != null).map((f) => ({ p: [f.lon, f.lat] as LonLat, t: f.t })));
  }
  const ids = new Set<string>();
  for (const f of s.fixes) for (const id of Object.keys(f.strategies ?? {})) ids.add(id);
  for (const id of [...ids].sort()) {
    if (strategyId && id !== strategyId) continue;
    trk(id, s.fixes
      .filter((f) => f.strategies?.[id]?.lon != null)
      .map((f) => ({ p: [f.strategies[id].lon, f.strategies[id].lat] as LonLat, t: f.t })));
  }
  out.push("</gpx>");
  return out.join("\n") + "\n";
}
