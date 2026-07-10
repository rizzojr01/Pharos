/**
 * Fair-path variant of the Russ comparison: instead of routing start->end
 * directly (which lets OSRM pick a different path than Russ walked), route
 * THROUGH all of Russ's waypoints as via-points. The resulting polyline is
 * the trail-network reconstruction of his implied path. Then place exactly
 * N = Russ's waypoint count beacons on it with corner-first Douglas-Peucker
 * (placeBeaconsDP, same code as the app's "Corner-first" Plan toggle).
 *
 * This isolates the placement question from the routing question: given the
 * same path and the same beacon budget, does DP choose Russ's spots?
 *
 * Russ's GPX segments contain ONLY sparse waypoints (no recorded track), so
 * this via-route is the closest available approximation of his ground truth.
 *
 * Inputs:
 *   tools/segment_routes.json                  segment names/parks
 *   $RUSS_DIR/<park>/csv/<segment>.csv         Russ's waypoints
 *   tools/segments/<segment>_app_output.json   direct route (context layer)
 *
 * Outputs (tools/segments_via/):
 *   via_beacons_output.json / .txt             per-segment results + metrics
 *   compare_beacons_via.html                   Leaflet map (Russ vs DP-on-via)
 *
 * Requires network egress to routing.openstreetmap.de (OSRM foot).
 *
 * Usage:
 *   node --experimental-strip-types tools/run_via_beacons.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  chordDriftFt,
  haversineFt,
  placeBeaconsDP,
  polylineLengthFt,
  EARTH_RADIUS_FT,
  type LonLat,
} from "../app/src/lib/beacon.ts";

const STEP_FT = 20;
const OSRM_FOOT = "https://routing.openstreetmap.de/routed-foot/route/v1/foot";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "segments_via");
const RUSS_DIR =
  process.env.RUSS_DIR ?? join(homedir(), "Downloads", "processed_routes_direct");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

interface SegmentReport {
  name: string;
  park: string;
  routeLenFt: number;
  viaCoords: LonLat[];
  directCoords: LonLat[];
  russ: RussWaypoint[];
  dp: { beacons: LonLat[]; driftFt: number };
  metrics: {
    targetCount: number;
    orderedMeanFt: number;
    orderedMaxFt: number;
    nnMeanFt: number;
    nnMaxFt: number;
    /** residual snap error: Russ waypoints vs the via-route polyline */
    russOffRouteMaxFt: number;
  };
}

// --- Russ waypoint CSV parsing (same as run_constrained_beacons.mts) --------- //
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

// --- OSRM multi-via routing ---------------------------------------------------- //
async function fetchViaRoute(points: LonLat[], attempts = 3): Promise<LonLat[]> {
  const coordStr = points.map((p) => `${p[0]},${p[1]}`).join(";");
  const url = `${OSRM_FOOT}/${coordStr}?overview=full&geometries=geojson&continue_straight=false`;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`OSRM HTTP ${resp.status}`);
      const data = await resp.json();
      if (data.code !== "Ok" || !data.routes?.length) {
        throw new Error(`OSRM error: ${data.message ?? data.code}`);
      }
      return (data.routes[0].geometry.coordinates as number[][]).map(
        (c) => [c[0], c[1]] as LonLat,
      );
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(1000 * 2 ** i);
    }
  }
  throw lastErr;
}

// --- Metrics -------------------------------------------------------------------- //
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

// --- Output ---------------------------------------------------------------------- //
function toTxt(reports: SegmentReport[], failed: string[]): string {
  const out: string[] = [];
  out.push("DP beacon placement on the VIA-ROUTE (routed through Russ's waypoints)");
  out.push(
    "Same path, same beacon budget: does corner-first DP pick Russ's spots?",
  );
  out.push("=".repeat(78));
  for (const t of reports) {
    const m = t.metrics;
    out.push("");
    out.push(`### ${t.name}`);
    out.push(
      `  via-route ${Math.round(t.routeLenFt)} ft | Russ ${m.targetCount} waypoints | ` +
        `dp ${t.dp.beacons.length} beacons | drift ${t.dp.driftFt.toFixed(1)} ft`,
    );
    out.push(
      `  vs Russ: ordered mean ${m.orderedMeanFt.toFixed(0)} / max ${m.orderedMaxFt.toFixed(0)} ft | ` +
        `nearest mean ${m.nnMeanFt.toFixed(0)} / max ${m.nnMaxFt.toFixed(0)} ft | ` +
        `snap residual ${m.russOffRouteMaxFt.toFixed(0)} ft`,
    );
  }
  for (const name of failed) {
    out.push("");
    out.push(`### ${name}`);
    out.push("  ERROR: via-routing failed");
  }
  out.push("");
  out.push("=".repeat(78));
  const mean = (f: (t: SegmentReport) => number) =>
    reports.reduce((s, t) => s + f(t), 0) / Math.max(1, reports.length);
  out.push(
    `Summary: ${reports.length}/${reports.length + failed.length} segments; ` +
      `ordered offset vs Russ mean ${mean((t) => t.metrics.orderedMeanFt).toFixed(0)} ft; ` +
      `nearest mean ${mean((t) => t.metrics.nnMeanFt).toFixed(0)} ft ` +
      `(direct-route comparison for reference: dp ordered mean was 377 ft).`,
  );
  return out.join("\n") + "\n";
}

function toHtml(reports: SegmentReport[]): string {
  const data = reports.map((t) => ({
    name: t.name,
    viaCoords: t.viaCoords,
    directCoords: t.directCoords,
    russ: t.russ,
    dp: t.dp.beacons,
    stats: {
      ...t.metrics,
      routeLenFt: Math.round(t.routeLenFt),
      driftFt: t.dp.driftFt,
    },
  }));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Pharos DP beacons on Russ's path</title>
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
  <h2 style="margin-top:0">DP on Russ's path</h2>
  <p style="margin:0 0 8px"><a href="compare_beacons.html">&larr; direct-route comparison</a></p>
  <select id="seg"></select>
  <div class="legend">
    <label><input type="checkbox" id="ckRuss" checked> <span style="background:#d33"></span>Russ's waypoints (numbered)</label>
    <label><input type="checkbox" id="ckDp" checked> <span style="background:#2a9d2a"></span>Corner-first DP, N=Russ (numbered)</label>
    <label><input type="checkbox" id="ckVia" checked> <span style="background:#888;border-radius:2px;height:4px"></span>Via-route (through Russ's waypoints)</label>
    <label><input type="checkbox" id="ckDirect"> <span style="background:#bbb;border-radius:2px;height:4px"></span>Direct route (old start&rarr;end)</label>
  </div>
  <h3>Stats</h3>
  <table class="stats" id="stats"></table>
  <p style="color:#666">The via-route passes through every Russ waypoint, so this
  isolates beacon PLACEMENT from route choice. Ordered = i-th DP beacon vs
  i-th Russ waypoint. Snap residual = how far Russ's points sit from the OSM
  trail network.</p>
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

let layers = { via: null, direct: null, russ: null, dp: null };
function numIcon(n, color) {
  return L.divIcon({ className: "num-icon", iconSize: [18, 18],
    html: '<div style="background:' + color + '">' + n + "</div>" });
}
function ft(v) { return v == null ? "—" : Math.round(v) + " ft"; }

function show(i) {
  const d = DATA[i];
  Object.values(layers).forEach(l => l && map.removeLayer(l));
  const latlngs = d.viaCoords.map(c => [c[1], c[0]]);
  layers.via = L.polyline(latlngs, { color: "#888", weight: 3, opacity: 0.85 });
  layers.direct = L.polyline(d.directCoords.map(c => [c[1], c[0]]),
    { color: "#bbb", weight: 3, opacity: 0.8, dashArray: "6 6" });
  layers.dp = L.layerGroup(d.dp.map((b, n) =>
    L.marker([b[1], b[0]], { icon: numIcon(n + 1, "#2a9d2a"), zIndexOffset: 750 })
      .bindTooltip("Pharos corner-first #" + (n + 1))));
  layers.russ = L.layerGroup(d.russ.map((w, n) =>
    L.marker([w.lat, w.lon], { icon: numIcon(n + 1, "#d33"), zIndexOffset: 1000 })
      .bindTooltip("Russ #" + (n + 1) + (w.name ? ": " + w.name : "") +
        (w.description ? " — " + w.description : ""))));
  sync();
  map.fitBounds(L.latLngBounds(latlngs).pad(0.15));

  const s = d.stats;
  document.getElementById("stats").innerHTML = [
    ["Via-route length", ft(s.routeLenFt)],
    ["Russ waypoints", s.targetCount],
    ["DP beacons", d.dp.length],
    ["DP drift", ft(s.driftFt)],
    ["Ordered mean / max", ft(s.orderedMeanFt) + " / " + ft(s.orderedMaxFt)],
    ["Nearest mean / max", ft(s.nnMeanFt) + " / " + ft(s.nnMaxFt)],
    ["Snap residual max", ft(s.russOffRouteMaxFt)],
  ].map(r => "<tr><td>" + r[0] + "</td><td><b>" + r[1] + "</b></td></tr>").join("");
}
function sync() {
  const want = {
    via: document.getElementById("ckVia").checked,
    direct: document.getElementById("ckDirect").checked,
    russ: document.getElementById("ckRuss").checked,
    dp: document.getElementById("ckDp").checked,
  };
  for (const k in layers) {
    if (!layers[k]) continue;
    if (want[k]) layers[k].addTo(map); else map.removeLayer(layers[k]);
  }
}
["ckVia", "ckDirect", "ckRuss", "ckDp"].forEach(id =>
  document.getElementById(id).addEventListener("change", sync));
sel.addEventListener("change", () => show(Number(sel.value)));
show(0);
<\/script>
</body>
</html>
`;
}

// --- Main -------------------------------------------------------------------------- //
async function main() {
  const routes: Route[] = JSON.parse(
    await readFile(join(here, "segment_routes.json"), "utf8"),
  );
  process.stderr.write(
    `Via-routing ${routes.length} segments through Russ's waypoints...\n`,
  );

  const reports: SegmentReport[] = [];
  const failed: string[] = [];
  for (const r of routes) {
    try {
      const russ = await loadRussWaypoints(r);
      const viaPts: LonLat[] = russ.map((w) => [w.lon, w.lat] as LonLat);
      const coords = await fetchViaRoute(viaPts);
      const direct = JSON.parse(
        await readFile(join(here, "segments", `${r.name}_app_output.json`), "utf8"),
      );

      const targetN = russ.length;
      const dp = placeBeaconsDP(coords, { maxCount: targetN, stepFt: STEP_FT });
      const dpDrift = chordDriftFt(dp.samples, dp.indices);

      const ordered = viaPts.map((p, i) => haversineFt(p, dp.beacons[i]));
      const nn = nnStats(viaPts, dp.beacons);
      const offRoute = Math.max(
        ...viaPts.map((p) => distToPolylineFt(p, coords)),
      );

      reports.push({
        name: r.name,
        park: r.park,
        routeLenFt: polylineLengthFt(coords),
        viaCoords: coords,
        directCoords: direct.routeCoords,
        russ,
        dp: { beacons: dp.beacons, driftFt: dpDrift },
        metrics: {
          targetCount: targetN,
          orderedMeanFt: ordered.reduce((a, b) => a + b, 0) / ordered.length,
          orderedMaxFt: Math.max(...ordered),
          nnMeanFt: nn.meanFt,
          nnMaxFt: nn.maxFt,
          russOffRouteMaxFt: offRoute,
        },
      });
      process.stderr.write(
        `  ok  ${r.name}: ${targetN} beacons, ordered mean ` +
          `${reports[reports.length - 1].metrics.orderedMeanFt.toFixed(0)} ft\n`,
      );
    } catch (err) {
      failed.push(r.name);
      process.stderr.write(`  ERR ${r.name}: ${(err as Error).message}\n`);
    }
    await sleep(300); // be polite to the public OSM server
  }

  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "via_beacons_output.json"),
    JSON.stringify(
      reports.map((t) => ({
        name: t.name,
        park: t.park,
        targetCount: t.metrics.targetCount,
        driftFt: t.dp.driftFt,
        metrics: t.metrics,
        beacons: t.dp.beacons,
      })),
      null,
      2,
    ) + "\n",
  );
  const txt = toTxt(reports, failed);
  await writeFile(join(outDir, "via_beacons_output.txt"), txt);
  await writeFile(join(outDir, "compare_beacons_via.html"), toHtml(reports));

  process.stderr.write(`\nWrote tools/segments_via/ (+ compare_beacons_via.html)\n\n`);
  process.stdout.write(txt);
}

await main();
