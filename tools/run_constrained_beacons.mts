/**
 * Count-constrained re-run of the Pharos beacon placement for the 30
 * processed_routes_direct segments, targeting the SAME number of beacons that
 * Russ hand-placed for each segment (his GPX waypoints, from Zipei's package).
 *
 * The question this answers: if we force the pharos algorithm to place exactly
 * N beacons (N = Russ's waypoint count for that segment), does it put them in
 * roughly the same places Russ did?
 *
 * Two count-constrained methods are compared (both from app/src/lib/beacon.ts):
 *   dp     placeBeaconsDP with maxCount=N -- corner-first Douglas-Peucker,
 *          adds beacons at the worst-deviation samples (turn apexes) first.
 *          Also available in-app via the Plan screen's "Corner-first" toggle.
 *   greedy the app's placeBeacons -> enforceMinSpacing walk, with the
 *          (angle x min-spacing) grid swept finely and the combo picked whose
 *          beacon count matches Russ's exactly (smallest drift as tie-break).
 * Endpoints stay pinned in both, matching Russ's start/stop waypoints.
 *
 * No network needed: routed polylines are reused from the previous run's
 * tools/segments/<segment>_app_output.json (see run_segment_beacons.mts).
 *
 * Inputs:
 *   tools/segment_routes.json                          segment start/ends
 *   tools/segments/<segment>_app_output.json           routeCoords + old beacons
 *   $RUSS_DIR/<park>/csv/<segment>.csv                 Russ's waypoints
 *     (default RUSS_DIR: ~/Downloads/processed_routes_direct)
 *
 * Outputs (tools/segments_constrained/):
 *   <segment>_constrained.json      params, beacons, metrics vs Russ
 *   russ_waypoints.json             Russ's waypoints extracted into the repo
 *   constrained_beacons_output.json full structured result per segment
 *   constrained_beacons_output.csv  flat rows: route,beacon_index,lat,lon,is_endpoint
 *   constrained_beacons_output.txt  human-readable per-segment comparison
 *   compare_beacons.html            Leaflet map: Russ vs constrained vs old
 *
 * Usage:
 *   node --experimental-strip-types tools/run_constrained_beacons.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  chordDriftFt,
  enforceMinSpacing,
  haversineFt,
  placeBeacons,
  placeBeaconsDP,
  polylineLengthFt,
  EARTH_RADIUS_FT,
  type BeaconResult,
  type LonLat,
} from "../app/src/lib/beacon.ts";

const STEP_FT = 20; // Plan.svelte default resample step (same as prior runs)
/** Corner bias for the turn-weighted DP variant: 1.5 is the smallest gain
 *  that marks the 81 St gatehouse corner within Russ's 5-beacon budget. */
const TURN_GAIN = 1.5;

const here = dirname(fileURLToPath(import.meta.url));
const segmentsDir = join(here, "segments");
const outDir = join(here, "segments_constrained");
const RUSS_DIR =
  process.env.RUSS_DIR ?? join(homedir(), "Downloads", "processed_routes_direct");

// --- Types ------------------------------------------------------------------ //
interface Route {
  name: string;
  park: string;
  start: LonLat;
  end: LonLat;
}

interface RussWaypoint {
  lat: number;
  lon: number;
  name: string;
  description: string;
}

interface ConstrainedPick {
  angleDeg: number;
  minSpacingFt: number | null;
  driftFt: number;
  beaconCount: number;
  result: BeaconResult;
}

interface SegmentReport {
  name: string;
  park: string;
  routeLenFt: number;
  routeCoords: LonLat[];
  /** Turn-penalized "smoothest" route for the same start/end (overlay only;
   *  beacons are placed on the shortest route). Null if the smooth profile
   *  wasn't available when run_segment_beacons.mts last ran. */
  smoothRouteCoords: LonLat[] | null;
  smoothRouteLenFt: number | null;
  russ: RussWaypoint[];
  /** Corner-first Douglas-Peucker, constrained to exactly Russ's count. */
  dp: { beacons: LonLat[]; driftFt: number; beaconCount: number };
  /** DP with turn-angle bias (deviation x turn factor) at the same count:
   *  spends the budget on sharp corners over gentle arcs. */
  dpTurn: { beacons: LonLat[]; driftFt: number; beaconCount: number };
  /** Corner-first DP at the same count, placed on the SMOOTHEST route --
   *  what the app produces when the user picks "Smoothest". Null when no
   *  smooth route was captured. */
  dpSmooth: { beacons: LonLat[]; driftFt: number; beaconCount: number } | null;
  /** Greedy walk with params swept to hit Russ's count. */
  constrained: ConstrainedPick;
  old: { beaconCount: number; beacons: LonLat[]; driftFt: number };
  metrics: {
    targetCount: number;
    exactMatch: boolean;
    /** i-th DP beacon vs i-th Russ waypoint */
    dpOrderedMeanFt: number;
    dpOrderedMaxFt: number;
    /** each Russ waypoint -> nearest DP beacon */
    nnRussToDpMeanFt: number;
    nnRussToDpMaxFt: number;
    /** i-th turn-weighted DP beacon vs i-th Russ waypoint */
    dpTurnOrderedMeanFt: number;
    dpTurnOrderedMaxFt: number;
    /** each Russ waypoint -> nearest turn-weighted DP beacon */
    nnRussToDpTurnMeanFt: number;
    nnRussToDpTurnMaxFt: number;
    /** each Russ waypoint -> nearest smooth-route DP beacon (null without a
     *  smooth route) */
    nnRussToDpSmoothMeanFt: number | null;
    nnRussToDpSmoothMaxFt: number | null;
    /** i-th greedy-constrained beacon vs i-th Russ waypoint (counts match) */
    orderedMeanFt: number | null;
    orderedMaxFt: number | null;
    /** each Russ waypoint -> nearest greedy-constrained beacon */
    nnRussToNewMeanFt: number;
    nnRussToNewMaxFt: number;
    /** each Russ waypoint -> nearest old (unconstrained) beacon */
    nnRussToOldMeanFt: number;
    nnRussToOldMaxFt: number;
    /** how far Russ's waypoints stray from OUR routed polyline -- large values
     *  mean OSRM took a different path than Russ walked, so beacon placement
     *  can't possibly agree there */
    russOffRouteMaxFt: number;
  };
}

// --- Russ waypoint CSV parsing ----------------------------------------------- //
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

async function loadRussWaypoints(r: Route): Promise<RussWaypoint[]> {
  const path = join(RUSS_DIR, r.park, "csv", `${r.name}.csv`);
  const text = await readFile(path, "utf8");
  const lines = text.trim().split("\n");
  const header = parseCsvLine(lines[0]);
  const iLat = header.indexOf("lat");
  const iLon = header.indexOf("lon");
  const iName = header.indexOf("name");
  const iDesc = header.indexOf("description");
  return lines.slice(1).map((line) => {
    const f = parseCsvLine(line);
    return {
      lat: Number(f[iLat]),
      lon: Number(f[iLon]),
      name: f[iName] ?? "",
      description: f[iDesc] ?? "",
    };
  });
}

// --- Count-constrained parameter search --------------------------------------- //
/**
 * Sweep angle x min-spacing; return the result whose beacon count is closest
 * to targetN (exact when reachable), tie-broken by smaller drift.
 */
function constrainedPlace(
  coords: readonly LonLat[],
  targetN: number,
  stepFt = STEP_FT,
): ConstrainedPick {
  const spacings: (number | null)[] = [null];
  for (let s = 10; s <= 1200; s += 10) spacings.push(s);

  let best: ConstrainedPick | null = null;
  for (let ang = 0.5; ang <= 90; ang += 0.5) {
    const base = placeBeacons(coords, ang, stepFt, null);
    for (const ms of spacings) {
      const r = ms == null ? base : enforceMinSpacing(base, ms);
      const cand: ConstrainedPick = {
        angleDeg: ang,
        minSpacingFt: ms,
        driftFt: chordDriftFt(r.samples, r.indices),
        beaconCount: r.beacons.length,
        result: r,
      };
      if (better(cand, best, targetN)) best = cand;
      // min-spacing only ever removes beacons; once we're below target,
      // larger spacings can't help.
      if (r.beacons.length < targetN) break;
    }
  }
  return best!;
}

function better(
  a: ConstrainedPick,
  b: ConstrainedPick | null,
  targetN: number,
): boolean {
  if (!b) return true;
  const da = Math.abs(a.beaconCount - targetN);
  const db = Math.abs(b.beaconCount - targetN);
  if (da !== db) return da < db;
  return a.driftFt < b.driftFt;
}

// --- Metrics ------------------------------------------------------------------ //
const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;

function nnStats(from: readonly LonLat[], to: readonly LonLat[]) {
  let sum = 0;
  let max = 0;
  for (const p of from) {
    let best = Infinity;
    for (const q of to) best = Math.min(best, haversineFt(p, q));
    sum += best;
    max = Math.max(max, best);
  }
  return { meanFt: sum / from.length, maxFt: max };
}

/** Min distance from point to polyline, ft (equirectangular local projection). */
function distToPolylineFt(p: LonLat, coords: readonly LonLat[]): number {
  let best = Infinity;
  const lat0 = (p[1] * Math.PI) / 180;
  const sx = DEG_TO_FT * Math.cos(lat0);
  const sy = DEG_TO_FT;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const ax = (a[0] - p[0]) * sx;
    const ay = (a[1] - p[1]) * sy;
    const bx = (b[0] - p[0]) * sx;
    const by = (b[1] - p[1]) * sy;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// --- Output ------------------------------------------------------------------- //
function toCsv(reports: SegmentReport[]): string {
  const lines = ["route,method,beacon_index,lat,lon,is_endpoint"];
  for (const t of reports) {
    const sets: [string, readonly LonLat[]][] = [
      ["dp", t.dp.beacons],
      ["greedy", t.constrained.result.beacons],
    ];
    for (const [method, bs] of sets) {
      bs.forEach((b, i) => {
        const endpoint = i === 0 || i === bs.length - 1 ? "1" : "0";
        lines.push(`"${t.name}",${method},${i},${b[1]},${b[0]},${endpoint}`);
      });
    }
  }
  return lines.join("\n") + "\n";
}

function toTxt(reports: SegmentReport[]): string {
  const out: string[] = [];
  out.push(
    "Pharos beacon placement CONSTRAINED to Russ's per-segment waypoint count",
  );
  out.push(
    "Two methods: corner-first Douglas-Peucker (dp, new) and the app's greedy",
  );
  out.push(
    "walk with params swept to hit N (greedy). Beacons listed as lat, lon.",
  );
  out.push("=".repeat(78));
  for (const t of reports) {
    const m = t.metrics;
    const c = t.constrained;
    out.push("");
    out.push(`### ${t.name}`);
    out.push(
      `  route ${Math.round(t.routeLenFt)} ft | Russ ${m.targetCount} waypoints | ` +
        `dp ${t.dp.beaconCount} | greedy ${c.beaconCount}` +
        `${m.exactMatch ? "" : " (INEXACT)"} | old autotune ${t.old.beaconCount}`,
    );
    out.push(
      `  drift: dp ${t.dp.driftFt.toFixed(1)} ft | greedy ${c.driftFt.toFixed(1)} ft ` +
        `(angle ${c.angleDeg}°, min-spacing ${c.minSpacingFt ?? "none"} ft) | ` +
        `old run ${t.old.driftFt.toFixed(1)} ft`,
    );
    out.push(
      `  vs Russ (ordered 1:1): dp mean ${m.dpOrderedMeanFt.toFixed(0)} / max ${m.dpOrderedMaxFt.toFixed(0)} ft` +
        (m.orderedMeanFt != null
          ? ` | greedy mean ${m.orderedMeanFt.toFixed(0)} / max ${m.orderedMaxFt!.toFixed(0)} ft`
          : ""),
    );
    out.push(
      `  vs Russ (nearest):     dp mean ${m.nnRussToDpMeanFt.toFixed(0)} / max ${m.nnRussToDpMaxFt.toFixed(0)} ft | ` +
        `greedy mean ${m.nnRussToNewMeanFt.toFixed(0)} / max ${m.nnRussToNewMaxFt.toFixed(0)} ft | ` +
        `old mean ${m.nnRussToOldMeanFt.toFixed(0)} / max ${m.nnRussToOldMaxFt.toFixed(0)} ft`,
    );
    if (m.russOffRouteMaxFt > 100) {
      out.push(
        `  NOTE: Russ's waypoints stray up to ${m.russOffRouteMaxFt.toFixed(0)} ft ` +
          `from our OSRM route -- paths differ, placement can't agree there.`,
      );
    }
    out.push("  dp beacons:");
    t.dp.beacons.forEach((bc, i) => {
      out.push(`  ${String(i + 1).padStart(2)}. ${bc[1].toFixed(6)}, ${bc[0].toFixed(6)}`);
    });
  }
  out.push("");
  out.push("=".repeat(78));
  const exact = reports.filter((t) => t.metrics.exactMatch).length;
  const mean = (f: (t: SegmentReport) => number) =>
    reports.reduce((s, t) => s + f(t), 0) / reports.length;
  const greedyOrdered = reports.filter((t) => t.metrics.orderedMeanFt != null);
  const meanOrdered =
    greedyOrdered.reduce((s, t) => s + t.metrics.orderedMeanFt!, 0) /
    Math.max(1, greedyOrdered.length);
  out.push(
    `Summary: ${reports.length} segments; greedy exact count on ${exact}/${reports.length}; dp exact on ${reports.length}/${reports.length}.`,
  );
  out.push(
    `  ordered offset vs Russ:  dp mean ${mean((t) => t.metrics.dpOrderedMeanFt).toFixed(0)} ft | greedy mean ${meanOrdered.toFixed(0)} ft`,
  );
  out.push(
    `  nearest offset vs Russ:  dp ${mean((t) => t.metrics.nnRussToDpMeanFt).toFixed(0)} ft | ` +
      `greedy ${mean((t) => t.metrics.nnRussToNewMeanFt).toFixed(0)} ft | ` +
      `old ${mean((t) => t.metrics.nnRussToOldMeanFt).toFixed(0)} ft`,
  );
  out.push(
    `  turn-weighted dp (gain ${TURN_GAIN}): ordered mean ` +
      `${mean((t) => t.metrics.dpTurnOrderedMeanFt).toFixed(0)} ft | nearest ` +
      `${mean((t) => t.metrics.nnRussToDpTurnMeanFt).toFixed(0)} ft ` +
      `(marks turn apexes first; not expected to beat plain dp vs Russ)`,
  );
  return out.join("\n") + "\n";
}

function toHtml(reports: SegmentReport[]): string {
  const data = reports.map((t) => ({
    name: t.name,
    park: t.park,
    routeCoords: t.routeCoords,
    smoothRouteCoords: t.smoothRouteCoords,
    russ: t.russ,
    dp: t.dp.beacons,
    dpTurn: t.dpTurn.beacons,
    dpSmooth: t.dpSmooth?.beacons ?? null,
    constrained: t.constrained.result.beacons,
    old: t.old.beacons,
    stats: {
      ...t.metrics,
      routeLenFt: Math.round(t.routeLenFt),
      angleDeg: t.constrained.angleDeg,
      minSpacingFt: t.constrained.minSpacingFt,
      driftFt: t.constrained.driftFt,
      dpDriftFt: t.dp.driftFt,
      dpTurnDriftFt: t.dpTurn.driftFt,
      oldCount: t.old.beaconCount,
      smoothRouteLenFt:
        t.smoothRouteLenFt == null ? null : Math.round(t.smoothRouteLenFt),
    },
  }));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Pharos beacons vs Russ's waypoints</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"><\/script>
<style>
  body { margin: 0; font: 14px/1.45 -apple-system, sans-serif; display: flex; height: 100vh; }
  #side { width: 380px; padding: 12px 16px; overflow-y: auto; border-right: 1px solid #ddd; box-sizing: border-box; }
  #map { flex: 1; }
  select { width: 100%; font-size: 14px; padding: 4px; margin-bottom: 10px; }
  .legend span { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 6px; vertical-align: -1px; }
  .stats td { padding: 1px 8px 1px 0; }
  label { display: block; margin: 2px 0; }
  h3 { margin: 8px 0 4px; }
  .num-icon { background: transparent; border: none; }
  .num-icon div { width: 18px; height: 18px; border-radius: 50%; color: #fff; font: bold 11px/18px sans-serif; text-align: center; box-shadow: 0 0 3px rgba(0,0,0,.5); }
</style>
</head>
<body>
<div id="side">
  <h2 style="margin-top:0">Beacons vs Russ</h2>
  <select id="seg"></select>
  <div class="legend">
    <label><input type="checkbox" id="ckRuss" checked> <span style="background:#d33"></span>Russ's waypoints (numbered)</label>
    <label><input type="checkbox" id="ckDp" checked> <span style="background:#2a9d2a"></span>Pharos corner-first DP, N=Russ (numbered)</label>
    <label><input type="checkbox" id="ckDpT"> <span style="background:#8e34c9"></span>Pharos turn-weighted DP (gain ${TURN_GAIN}, numbered)</label>
    <label><input type="checkbox" id="ckNew"> <span style="background:#e08a00"></span>Pharos greedy constrained-to-N</label>
    <label><input type="checkbox" id="ckOld"> <span style="background:#36c"></span>Pharos old autotune (drift 5 ft)</label>
    <label><input type="checkbox" id="ckRoute" checked> <span style="background:#888;border-radius:2px;height:4px"></span>OSRM route (shortest)</label>
    <label><input type="checkbox" id="ckSmooth"> <span style="background:#12a5a5;border-radius:2px;height:4px"></span>OSRM route (smoothest, turn-penalized)</label>
    <label><input type="checkbox" id="ckDpS"> <span style="background:#0b6e6e"></span>Pharos corner-first DP on smoothest (numbered)</label>
  </div>
  <h3>Stats</h3>
  <table class="stats" id="stats"></table>
  <p style="color:#666">Ordered = i-th beacon vs i-th Russ waypoint.
  Nearest = each Russ waypoint to its closest beacon. "Russ off-route" = how far
  his waypoints stray from the OSRM path (large = different path walked).</p>
</div>
<div id="map"></div>
<script>
const DATA = ${JSON.stringify(data)};
const map = L.map("map");
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, attribution: "&copy; OpenStreetMap contributors",
}).addTo(map);

const sel = document.getElementById("seg");
DATA.forEach((d, i) => {
  const o = document.createElement("option");
  o.value = i; o.textContent = d.name;
  sel.appendChild(o);
});

let layers = { route: null, smooth: null, russ: null, dp: null, dpTurn: null, dpSmooth: null, cons: null, old: null };
function numIcon(n, color) {
  return L.divIcon({ className: "num-icon", iconSize: [18, 18],
    html: '<div style="background:' + color + '">' + n + "</div>" });
}
function ft(v) { return v == null ? "—" : Math.round(v) + " ft"; }

function show(i) {
  const d = DATA[i];
  Object.values(layers).forEach(l => l && map.removeLayer(l));
  const latlngs = d.routeCoords.map(c => [c[1], c[0]]);
  layers.route = L.polyline(latlngs, { color: "#888", weight: 3, opacity: 0.8 });
  layers.smooth = d.smoothRouteCoords
    ? L.polyline(d.smoothRouteCoords.map(c => [c[1], c[0]]),
        { color: "#12a5a5", weight: 3, opacity: 0.85, dashArray: "8 6" })
    : null;
  layers.old = L.layerGroup(d.old.map(b =>
    L.circleMarker([b[1], b[0]], { radius: 3, color: "#36c", fillColor: "#36c", fillOpacity: 0.8, weight: 1 })));
  layers.cons = L.layerGroup(d.constrained.map((b, n) =>
    L.marker([b[1], b[0]], { icon: numIcon(n + 1, "#e08a00"), zIndexOffset: 500 })
      .bindTooltip("Pharos greedy #" + (n + 1))));
  layers.dp = L.layerGroup(d.dp.map((b, n) =>
    L.marker([b[1], b[0]], { icon: numIcon(n + 1, "#2a9d2a"), zIndexOffset: 750 })
      .bindTooltip("Pharos corner-first #" + (n + 1))));
  layers.dpTurn = L.layerGroup(d.dpTurn.map((b, n) =>
    L.marker([b[1], b[0]], { icon: numIcon(n + 1, "#8e34c9"), zIndexOffset: 650 })
      .bindTooltip("Pharos turn-weighted #" + (n + 1))));
  layers.dpSmooth = d.dpSmooth
    ? L.layerGroup(d.dpSmooth.map((b, n) =>
        L.marker([b[1], b[0]], { icon: numIcon(n + 1, "#0b6e6e"), zIndexOffset: 600 })
          .bindTooltip("Pharos corner-first (smoothest route) #" + (n + 1))))
    : null;
  layers.russ = L.layerGroup(d.russ.map((w, n) =>
    L.marker([w.lat, w.lon], { icon: numIcon(n + 1, "#d33"), zIndexOffset: 1000 })
      .bindTooltip("Russ #" + (n + 1) + (w.name ? ": " + w.name : "") +
        (w.description ? " — " + w.description : ""))));
  sync();
  map.fitBounds(L.latLngBounds(latlngs).pad(0.15));

  const s = d.stats;
  const smoothDelta = s.smoothRouteLenFt == null ? "—"
    : ft(s.smoothRouteLenFt) + " (+" + Math.round(1000 * (s.smoothRouteLenFt - s.routeLenFt) / s.routeLenFt) / 10 + "%)";
  document.getElementById("stats").innerHTML = [
    ["Route length (shortest)", ft(s.routeLenFt)],
    ["Route length (smoothest)", smoothDelta],
    ["Russ waypoints", s.targetCount],
    ["Corner-first (DP) beacons", d.dp.length],
    ["Greedy constrained beacons", d.constrained.length + (s.exactMatch ? "" : " (inexact)")],
    ["Old autotune beacons", s.oldCount],
    ["DP drift", ft(s.dpDriftFt)],
    ["Turn-DP drift", ft(s.dpTurnDriftFt)],
    ["Greedy drift", ft(s.driftFt) + " (angle " + s.angleDeg + "°, spacing " + (s.minSpacingFt ?? "—") + " ft)"],
    ["Ordered (DP) mean / max", ft(s.dpOrderedMeanFt) + " / " + ft(s.dpOrderedMaxFt)],
    ["Ordered (turn-DP) mean / max", ft(s.dpTurnOrderedMeanFt) + " / " + ft(s.dpTurnOrderedMaxFt)],
    ["Ordered (greedy) mean / max", ft(s.orderedMeanFt) + " / " + ft(s.orderedMaxFt)],
    ["Nearest (DP) mean / max", ft(s.nnRussToDpMeanFt) + " / " + ft(s.nnRussToDpMaxFt)],
    ["Nearest (turn-DP) mean / max", ft(s.nnRussToDpTurnMeanFt) + " / " + ft(s.nnRussToDpTurnMaxFt)],
    ["Nearest (DP on smoothest) mean / max", ft(s.nnRussToDpSmoothMeanFt) + " / " + ft(s.nnRussToDpSmoothMaxFt)],
    ["Nearest (greedy) mean / max", ft(s.nnRussToNewMeanFt) + " / " + ft(s.nnRussToNewMaxFt)],
    ["Nearest (old) mean / max", ft(s.nnRussToOldMeanFt) + " / " + ft(s.nnRussToOldMaxFt)],
    ["Russ off-route max", ft(s.russOffRouteMaxFt)],
  ].map(r => "<tr><td>" + r[0] + "</td><td><b>" + r[1] + "</b></td></tr>").join("");
}
function sync() {
  const want = {
    route: document.getElementById("ckRoute").checked,
    smooth: document.getElementById("ckSmooth").checked,
    russ: document.getElementById("ckRuss").checked,
    dp: document.getElementById("ckDp").checked,
    dpTurn: document.getElementById("ckDpT").checked,
    dpSmooth: document.getElementById("ckDpS").checked,
    cons: document.getElementById("ckNew").checked,
    old: document.getElementById("ckOld").checked,
  };
  for (const k in layers) {
    if (!layers[k]) continue;
    if (want[k]) layers[k].addTo(map); else map.removeLayer(layers[k]);
  }
}
["ckRoute", "ckSmooth", "ckRuss", "ckDp", "ckDpT", "ckDpS", "ckNew", "ckOld"].forEach(id =>
  document.getElementById(id).addEventListener("change", sync));
sel.addEventListener("change", () => show(Number(sel.value)));
show(0);
<\/script>
</body>
</html>
`;
}

// --- Main --------------------------------------------------------------------- //
async function main() {
  const routes: Route[] = JSON.parse(
    await readFile(join(here, "segment_routes.json"), "utf8"),
  );
  process.stderr.write(
    `Constrained placement for ${routes.length} segments (Russ data: ${RUSS_DIR})\n`,
  );

  const reports: SegmentReport[] = [];
  for (const r of routes) {
    const old = JSON.parse(
      await readFile(join(segmentsDir, `${r.name}_app_output.json`), "utf8"),
    );
    const coords: LonLat[] = old.routeCoords;
    const russ = await loadRussWaypoints(r);
    const targetN = russ.length;

    const pick = constrainedPlace(coords, targetN);
    const dpRes = placeBeaconsDP(coords, { maxCount: targetN, stepFt: STEP_FT });
    const dpDrift = chordDriftFt(dpRes.samples, dpRes.indices);
    const dpTurnRes = placeBeaconsDP(coords, {
      maxCount: targetN,
      stepFt: STEP_FT,
      turnGain: TURN_GAIN,
    });
    const dpTurnDrift = chordDriftFt(dpTurnRes.samples, dpTurnRes.indices);
    const smoothCoords: LonLat[] | null = old.smoothRouteCoords ?? null;
    const dpSmoothRes = smoothCoords
      ? placeBeaconsDP(smoothCoords, { maxCount: targetN, stepFt: STEP_FT })
      : null;
    const russPts: LonLat[] = russ.map((w) => [w.lon, w.lat] as LonLat);
    const newPts = pick.result.beacons;
    const dpPts = dpRes.beacons;
    const dpTurnPts = dpTurnRes.beacons;
    const oldPts: LonLat[] = old.beacons;

    const exact = pick.beaconCount === targetN;
    const ordered = exact
      ? russPts.map((p, i) => haversineFt(p, newPts[i]))
      : null;
    const dpOrdered = russPts.map((p, i) => haversineFt(p, dpPts[i]));
    const dpTurnOrdered = russPts.map((p, i) => haversineFt(p, dpTurnPts[i]));
    const nnDp = nnStats(russPts, dpPts);
    const nnDpTurn = nnStats(russPts, dpTurnPts);
    const nnDpSmooth = dpSmoothRes ? nnStats(russPts, dpSmoothRes.beacons) : null;
    const nnNew = nnStats(russPts, newPts);
    const nnOld = nnStats(russPts, oldPts);
    const offRoute = Math.max(...russPts.map((p) => distToPolylineFt(p, coords)));

    reports.push({
      name: r.name,
      park: r.park,
      routeLenFt: polylineLengthFt(coords),
      routeCoords: coords,
      smoothRouteCoords: old.smoothRouteCoords ?? null,
      smoothRouteLenFt: old.smoothRouteLenFt ?? null,
      russ,
      dp: { beacons: dpPts, driftFt: dpDrift, beaconCount: dpPts.length },
      dpTurn: {
        beacons: dpTurnPts,
        driftFt: dpTurnDrift,
        beaconCount: dpTurnPts.length,
      },
      dpSmooth: dpSmoothRes
        ? {
            beacons: dpSmoothRes.beacons,
            driftFt: chordDriftFt(dpSmoothRes.samples, dpSmoothRes.indices),
            beaconCount: dpSmoothRes.beacons.length,
          }
        : null,
      constrained: pick,
      old: { beaconCount: old.beaconCount, beacons: oldPts, driftFt: old.driftFt },
      metrics: {
        targetCount: targetN,
        exactMatch: exact,
        dpOrderedMeanFt: dpOrdered.reduce((a, b) => a + b, 0) / dpOrdered.length,
        dpOrderedMaxFt: Math.max(...dpOrdered),
        nnRussToDpMeanFt: nnDp.meanFt,
        nnRussToDpMaxFt: nnDp.maxFt,
        dpTurnOrderedMeanFt:
          dpTurnOrdered.reduce((a, b) => a + b, 0) / dpTurnOrdered.length,
        dpTurnOrderedMaxFt: Math.max(...dpTurnOrdered),
        nnRussToDpTurnMeanFt: nnDpTurn.meanFt,
        nnRussToDpTurnMaxFt: nnDpTurn.maxFt,
        nnRussToDpSmoothMeanFt: nnDpSmooth?.meanFt ?? null,
        nnRussToDpSmoothMaxFt: nnDpSmooth?.maxFt ?? null,
        orderedMeanFt: ordered
          ? ordered.reduce((a, b) => a + b, 0) / ordered.length
          : null,
        orderedMaxFt: ordered ? Math.max(...ordered) : null,
        nnRussToNewMeanFt: nnNew.meanFt,
        nnRussToNewMaxFt: nnNew.maxFt,
        nnRussToOldMeanFt: nnOld.meanFt,
        nnRussToOldMaxFt: nnOld.maxFt,
        russOffRouteMaxFt: offRoute,
      },
    });
    process.stderr.write(
      `  ${exact ? "ok " : "~~ "} ${r.name}: target ${targetN} -> ` +
        `dp ${dpPts.length} (drift ${dpDrift.toFixed(1)}ft), ` +
        `greedy ${pick.beaconCount} (drift ${pick.driftFt.toFixed(1)}ft)\n`,
    );
  }

  await mkdir(outDir, { recursive: true });

  for (const t of reports) {
    await writeFile(
      join(outDir, `${t.name}_constrained.json`),
      JSON.stringify(
        {
          name: t.name,
          park: t.park,
          targetCount: t.metrics.targetCount,
          dp: {
            beaconCount: t.dp.beaconCount,
            driftFt: t.dp.driftFt,
            beacons: t.dp.beacons,
          },
          dpTurn: {
            turnGain: TURN_GAIN,
            beaconCount: t.dpTurn.beaconCount,
            driftFt: t.dpTurn.driftFt,
            beacons: t.dpTurn.beacons,
          },
          greedy: {
            beaconCount: t.constrained.beaconCount,
            angleDeg: t.constrained.angleDeg,
            minSpacingFt: t.constrained.minSpacingFt,
            driftFt: t.constrained.driftFt,
            beacons: t.constrained.result.beacons,
          },
          metrics: t.metrics,
          russWaypoints: t.russ,
        },
        null,
        2,
      ) + "\n",
    );
  }

  await writeFile(
    join(outDir, "russ_waypoints.json"),
    JSON.stringify(
      reports.map((t) => ({ name: t.name, park: t.park, waypoints: t.russ })),
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    join(outDir, "constrained_beacons_output.json"),
    JSON.stringify(
      reports.map((t) => ({
        name: t.name,
        park: t.park,
        targetCount: t.metrics.targetCount,
        dp: {
          beaconCount: t.dp.beaconCount,
          driftFt: t.dp.driftFt,
          beacons: t.dp.beacons,
        },
        greedy: {
          beaconCount: t.constrained.beaconCount,
          angleDeg: t.constrained.angleDeg,
          minSpacingFt: t.constrained.minSpacingFt,
          driftFt: t.constrained.driftFt,
          beacons: t.constrained.result.beacons,
        },
        metrics: t.metrics,
      })),
      null,
      2,
    ) + "\n",
  );
  await writeFile(join(outDir, "constrained_beacons_output.csv"), toCsv(reports));
  const txt = toTxt(reports);
  await writeFile(join(outDir, "constrained_beacons_output.txt"), txt);
  await writeFile(join(outDir, "compare_beacons.html"), toHtml(reports));

  process.stderr.write(
    `\nWrote per-segment files + aggregates + compare_beacons.html to tools/segments_constrained/\n\n`,
  );
  process.stdout.write(txt);
}

await main();
