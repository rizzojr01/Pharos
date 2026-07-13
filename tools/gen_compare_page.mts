/**
 * Generates the public "Beacons vs Russ" comparison page
 * (gh-pages: compare_beacons.html) showing ONLY what the Pharos app itself
 * offers on the Plan screen:
 *
 *   Route preference   Shortest | Smoothest        (same routes the app gets
 *                                                   from pharos-osrm.fly.dev)
 *   Beacon placement   Fewest beacons | Corner-first
 *                      (autotune / tuneDP, drift 5 ft, step 20 ft --
 *                       Plan.svelte defaults)
 *   Beacon count       Drift budget (app) | Match Russ's N (benchmark)
 *                      (the N-mode constrains both methods to exactly
 *                       Russ's beacon count for a 1:1 comparison)
 *
 * Russ's hand-placed waypoints stay as the reference layer, with
 * nearest-beacon stats for the selected combination (plus ordered i-th vs
 * i-th stats in the match-N mode).
 *
 * Turn-weighted and other research variants live in
 * run_constrained_beacons.mts outputs (JSON/CSV/TXT), not on this page.
 *
 * Inputs (no network -- reuses the segment pipeline's outputs):
 *   tools/segments/<segment>_app_output.json           routeCoords + smoothRouteCoords
 *   tools/segments_constrained/russ_waypoints.json     Russ's waypoints
 *
 * Output:
 *   tools/compare_beacons.html
 *
 * Usage:
 *   node --experimental-strip-types tools/gen_compare_page.mts
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  autotune,
  chordDriftFt,
  placeBeaconsDP,
  polylineLengthFt,
  tuneDP,
  EARTH_RADIUS_FT,
  type LonLat,
  type TuneResult,
} from "../app/src/lib/beacon.ts";
import { constrainedPlace } from "./constrained_place.mts";

const DRIFT_FT = 5; // Plan.svelte default ("Maximum drift")
const STEP_FT = 20; // Plan.svelte default resample step

const here = dirname(fileURLToPath(import.meta.url));

interface RussWaypoint {
  lat: number;
  lon: number;
  name: string;
  description: string;
}

const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;

function haversineFt(a: LonLat, b: LonLat): number {
  const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  const dx = (b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0);
  const dy = (b[1] - a[1]) * DEG_TO_FT;
  return Math.hypot(dx, dy);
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
    const t = dx * dx + dy * dy === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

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

/** One placement = beacons + drift + nearest-vs-Russ stats. In "matchN" mode
 *  both methods are constrained to exactly Russ's beacon count (the page's
 *  1:1 benchmark), and ordered i-th-vs-i-th stats are added. */
function place(
  coords: LonLat[] | null,
  russPts: LonLat[],
  method: "greedy" | "dp",
  matchN: boolean,
) {
  if (!coords) return null;
  let beacons: LonLat[];
  let driftFt: number;
  if (!matchN) {
    const tune: TuneResult =
      method === "dp"
        ? tuneDP(coords, DRIFT_FT, { stepFt: STEP_FT })
        : autotune(coords, DRIFT_FT, { stepFt: STEP_FT });
    beacons = tune.result.beacons.map((b) => [b[0], b[1]] as LonLat);
    driftFt = tune.driftFt;
  } else if (method === "dp") {
    const r = placeBeaconsDP(coords, { maxCount: russPts.length, stepFt: STEP_FT });
    beacons = r.beacons.map((b) => [b[0], b[1]] as LonLat);
    driftFt = chordDriftFt(r.samples, r.indices);
  } else {
    const pick = constrainedPlace(coords, russPts.length, STEP_FT);
    beacons = pick.result.beacons.map((b) => [b[0], b[1]] as LonLat);
    driftFt = pick.driftFt;
  }
  const nn = nnStats(russPts, beacons);
  const ordered =
    matchN && beacons.length === russPts.length
      ? russPts.map((p, i) => haversineFt(p, beacons[i]))
      : null;
  return {
    beacons,
    count: beacons.length,
    driftFt: Math.round(driftFt * 10) / 10,
    nnMeanFt: Math.round(nn.meanFt),
    nnMaxFt: Math.round(nn.maxFt),
    ordMeanFt: ordered
      ? Math.round(ordered.reduce((a, b) => a + b, 0) / ordered.length)
      : null,
    ordMaxFt: ordered ? Math.round(Math.max(...ordered)) : null,
  };
}

async function main() {
  const russAll: Array<{ name: string; park: string; waypoints: RussWaypoint[] }> =
    JSON.parse(
      await readFile(
        join(here, "segments_constrained", "russ_waypoints.json"),
        "utf8",
      ),
    );

  const data = [];
  for (const seg of russAll) {
    const out = JSON.parse(
      await readFile(join(here, "segments", `${seg.name}_app_output.json`), "utf8"),
    );
    const shortest: LonLat[] = out.routeCoords;
    const smooth: LonLat[] | null = out.smoothRouteCoords ?? null;
    const russPts: LonLat[] = seg.waypoints.map((w) => [w.lon, w.lat] as LonLat);

    data.push({
      name: seg.name,
      russ: seg.waypoints,
      routes: {
        shortest: {
          coords: shortest,
          lenFt: Math.round(polylineLengthFt(shortest)),
          russOffRouteMaxFt: Math.round(
            Math.max(...russPts.map((p) => distToPolylineFt(p, shortest))),
          ),
          greedy: place(shortest, russPts, "greedy", false),
          dp: place(shortest, russPts, "dp", false),
          greedyN: place(shortest, russPts, "greedy", true),
          dpN: place(shortest, russPts, "dp", true),
        },
        smoothest: smooth
          ? {
              coords: smooth,
              lenFt: Math.round(polylineLengthFt(smooth)),
              russOffRouteMaxFt: Math.round(
                Math.max(...russPts.map((p) => distToPolylineFt(p, smooth))),
              ),
              greedy: place(smooth, russPts, "greedy", false),
              dp: place(smooth, russPts, "dp", false),
              greedyN: place(smooth, russPts, "greedy", true),
              dpN: place(smooth, russPts, "dp", true),
            }
          : null,
      },
    });
    process.stderr.write(`  ok ${seg.name}\n`);
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Pharos beacons vs Russ's waypoints</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"><\/script>
<style>
  body { margin: 0; font: 14px/1.45 -apple-system, sans-serif; display: flex; height: 100vh; }
  #side { width: 360px; padding: 12px 16px; overflow-y: auto; border-right: 1px solid #ddd; box-sizing: border-box; }
  #map { flex: 1; }
  select { width: 100%; font-size: 14px; padding: 4px; margin-bottom: 10px; }
  .stats td { padding: 1px 8px 1px 0; }
  label { display: block; margin: 2px 0; }
  h3 { margin: 10px 0 4px; }
  .tabs { display: flex; gap: 4px; margin: 2px 0 8px; }
  .tabs button { flex: 1; padding: 5px 4px; border: 1px solid #bbb; background: #f5f5f5; border-radius: 6px; cursor: pointer; font: inherit; }
  .tabs button[aria-selected="true"] { background: #2455c3; border-color: #2455c3; color: #fff; }
  .num-icon { background: transparent; border: none; }
  .num-icon div { width: 18px; height: 18px; border-radius: 50%; color: #fff; font: bold 11px/18px sans-serif; text-align: center; box-shadow: 0 0 3px rgba(0,0,0,.5); }
  .muted { color: #666; }
</style>
</head>
<body>
<div id="side">
  <h2 style="margin-top:0">Beacons vs Russ</h2>
  <select id="seg"></select>

  <h3>Route preference</h3>
  <div class="tabs" id="routeTabs">
    <button data-v="shortest" aria-selected="true">Shortest</button>
    <button data-v="smoothest" aria-selected="false">Smoothest</button>
  </div>

  <h3>Beacon placement</h3>
  <div class="tabs" id="placeTabs">
    <button data-v="greedy" aria-selected="true">Fewest beacons</button>
    <button data-v="dp" aria-selected="false">Corner-first</button>
  </div>

  <h3>Beacon count</h3>
  <div class="tabs" id="countTabs">
    <button data-v="drift" aria-selected="true">Drift budget (app)</button>
    <button data-v="matchN" aria-selected="false">Match Russ's N</button>
  </div>

  <label><input type="checkbox" id="ckRuss" checked>
    <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:#d33;vertical-align:-1px"></span>
    Russ's waypoints (numbered)</label>

  <h3>Stats</h3>
  <table class="stats" id="stats"></table>
  <p class="muted">Route and placement match the app's Plan screen (drift
  ${DRIFT_FT} ft, step ${STEP_FT} ft defaults). "Match Russ's N" is the
  benchmark mode: both methods constrained to exactly Russ's beacon count for
  a 1:1 comparison. Nearest = each Russ waypoint to its closest Pharos
  beacon; Ordered = i-th beacon vs i-th Russ waypoint (match-N only). "Russ
  off-route" = how far his waypoints stray from the selected route (large =
  he walked a different path).</p>
</div>
<div id="map"></div>
<script>
const DATA = ${JSON.stringify(data)};
const COLORS = { route: "#555", beacons: "#2455c3" };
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

let routePref = "shortest";
let placement = "greedy";
let countMode = "drift";
let layers = { route: null, beacons: null, russ: null };

function numIcon(n, color) {
  return L.divIcon({ className: "num-icon", iconSize: [18, 18],
    html: '<div style="background:' + color + '">' + n + "</div>" });
}
function ft(v) { return v == null ? "—" : v.toLocaleString() + " ft"; }

function show() {
  const d = DATA[Number(sel.value)];
  const r = d.routes[routePref] ?? d.routes.shortest;
  const p = r[countMode === "matchN" ? placement + "N" : placement];
  Object.values(layers).forEach(l => l && map.removeLayer(l));
  const latlngs = r.coords.map(c => [c[1], c[0]]);
  layers.route = L.polyline(latlngs, { color: COLORS.route, weight: 3, opacity: 0.85 }).addTo(map);
  // few beacons (match-N): numbered like Russ's; many (drift mode): dots
  layers.beacons = L.layerGroup(p.beacons.map((b, n) =>
    p.count <= 12
      ? L.marker([b[1], b[0]], { icon: numIcon(n + 1, COLORS.beacons), zIndexOffset: 500 })
          .bindTooltip("Pharos #" + (n + 1))
      : L.circleMarker([b[1], b[0]], { radius: 4, color: COLORS.beacons, fillColor: COLORS.beacons, fillOpacity: 0.9, weight: 1 })
          .bindTooltip("Beacon " + (n + 1) + " of " + p.count))).addTo(map);
  layers.russ = L.layerGroup(d.russ.map((w, n) =>
    L.marker([w.lat, w.lon], { icon: numIcon(n + 1, "#d33"), zIndexOffset: 1000 })
      .bindTooltip("Russ #" + (n + 1) + (w.name ? ": " + w.name : ""))));
  if (document.getElementById("ckRuss").checked) layers.russ.addTo(map);
  map.fitBounds(L.latLngBounds(latlngs).pad(0.15));

  const rows = [
    ["Route length", ft(r.lenFt)],
    ["Beacons", p.count + (countMode === "matchN" && p.count !== d.russ.length ? " (inexact)" : "")],
    ["Worst drift", p.driftFt + " ft"],
    ["Russ waypoints", d.russ.length],
    ["Nearest-to-Russ mean / max", ft(p.nnMeanFt) + " / " + ft(p.nnMaxFt)],
  ];
  if (p.ordMeanFt != null) rows.push(["Ordered mean / max", ft(p.ordMeanFt) + " / " + ft(p.ordMaxFt)]);
  rows.push(["Russ off-route max", ft(r.russOffRouteMaxFt)]);
  document.getElementById("stats").innerHTML =
    rows.map(row => "<tr><td>" + row[0] + "</td><td><b>" + row[1] + "</b></td></tr>").join("");
}

function wireTabs(id, set) {
  const el = document.getElementById(id);
  el.querySelectorAll("button").forEach(btn =>
    btn.addEventListener("click", () => {
      el.querySelectorAll("button").forEach(b => b.setAttribute("aria-selected", b === btn));
      set(btn.dataset.v);
      show();
    }));
}
wireTabs("routeTabs", v => (routePref = v));
wireTabs("placeTabs", v => (placement = v));
wireTabs("countTabs", v => (countMode = v));
document.getElementById("ckRuss").addEventListener("change", show);
sel.addEventListener("change", show);
show();
<\/script>
</body>
</html>
`;

  await writeFile(join(here, "compare_beacons.html"), html);
  process.stderr.write(`Wrote tools/compare_beacons.html (${data.length} segments)\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
