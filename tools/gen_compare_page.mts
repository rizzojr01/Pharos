/**
 * Generates the public "Beacons vs Russ" comparison page
 * (gh-pages: compare_beacons.html) showing ONLY what the Pharos app itself
 * offers on the Plan screen:
 *
 *   Route preference   Shortest | Smoothest        (same routes the app gets
 *                                                   from pharos-osrm.fly.dev)
 *   Beacon count       Drift budget (app) | Match Russ's N (benchmark)
 *                      | Russ-like N (unconstrained)
 *                      (the N-mode constrains placement to exactly Russ's
 *                       beacon count for a 1:1 comparison; Russ-like runs
 *                       corner-first DP with NO count constraint at the
 *                       drift budget where counts land near Russ's on
 *                       average -- 95 ft, turnGain 2 so the sparse budget
 *                       goes to turn apexes over gentle arcs)
 *   Maximum drift      0-25 ft slider (app default 5 ft), live like the
 *                      app's Plan screen
 *
 * Placement is always corner-first (placeBeaconsDP, step 20 ft -- the app's
 * only placement mode; it needs fewer beacons than the greedy walk at the
 * same drift budget).
 *
 * The slider works on a static page because DP is hierarchical: the split
 * order is independent of the drift budget, so we precompute the full
 * sequence (beacon + the global worst deviation at the moment it was added)
 * and the client takes the prefix until that worst deviation falls to the
 * slider value -- bit-identical to running placeBeaconsDP at that budget.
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
  chordDriftFt,
  placeBeaconsDP,
  polylineLengthFt,
  resamplePolyline,
  EARTH_RADIUS_FT,
  type LonLat,
} from "../app/src/lib/beacon.ts";

const DRIFT_FT = 5; // Plan.svelte default ("Maximum drift")
const STEP_FT = 20; // Plan.svelte default resample step

// "Russ-like N" mode: unconstrained corner-first DP at the drift budget where
// beacon counts land nearest Russ's across the 30 segments (sweep over
// 40-140 ft: mean 4.7 vs Russ's 5.1, exact match 12/30, mean |count-N| ~1.1).
// turnGain 2 spends the sparse budget on turn apexes instead of gentle arcs
// (a right-angle corner outranks a straight-line bow of 3x its deviation);
// the raw-drift guarantee is unchanged.
const RUSSLIKE_DRIFT_FT = 95;
const RUSSLIKE_TURN_GAIN = 2;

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

/** Fixed (non-slider) corner-first placement with nearest and ordered stats.
 *  Match-N benchmark: opts { maxCount: russPts.length }.
 *  Russ-like: opts { maxDriftFt: RUSSLIKE_DRIFT_FT, turnGain: RUSSLIKE_TURN_GAIN }. */
function placeFixed(
  coords: LonLat[] | null,
  russPts: LonLat[],
  opts: { maxCount?: number; maxDriftFt?: number; turnGain?: number },
) {
  if (!coords) return null;
  const r = placeBeaconsDP(coords, { ...opts, stepFt: STEP_FT });
  const beacons = r.beacons.map((b) => [b[0], b[1]] as LonLat);
  const driftFt = chordDriftFt(r.samples, r.indices);
  const nn = nnStats(russPts, beacons);
  const ordered =
    beacons.length === russPts.length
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

/**
 * Full corner-first split sequence for the drift slider. DP's split order
 * doesn't depend on the budget -- the budget only decides where the loop
 * stops -- so the client can reconstruct placeBeaconsDP(coords, {maxDriftFt:
 * D}) for ANY D by taking sequence entries while the recorded global-worst
 * deviation exceeds D. Mirrors the measure/split loop in beacon.ts
 * (turnGain 0 path) exactly.
 *
 * Entry format: [lon, lat, sampleIdx, worstDevFtBeforeThisSplit].
 */
function dpSequence(coords: LonLat[]) {
  const samples = resamplePolyline(coords, STEP_FT);
  const last = samples.length - 1;
  const measure = (i: number, j: number) => {
    const a = samples[i];
    const b = samples[j];
    const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const bx = (b[0] - a[0]) * sx;
    const by = (b[1] - a[1]) * sy;
    const L = Math.hypot(bx, by) || 1.0;
    let k = -1;
    let d = 0;
    for (let m = i + 1; m < j; m++) {
      const p = samples[m];
      const px = (p[0] - a[0]) * sx;
      const py = (p[1] - a[1]) * sy;
      const dev = Math.abs(px * by - py * bx) / L;
      if (dev > d) {
        d = dev;
        k = m;
      }
    }
    return { i, j, k, d };
  };

  const spans = [measure(0, last)];
  const seq: [number, number, number, number][] = [];
  for (;;) {
    let wi = 0;
    for (let s = 1; s < spans.length; s++) {
      if (spans[s].d > spans[wi].d) wi = s;
    }
    const w = spans[wi];
    if (w.k < 0 || w.d <= 0) break;
    const p = samples[w.k];
    // w.d stays full-precision: the client's `w > D` threshold must agree
    // with beacon.ts exactly, and any rounding flips boundary cases (all
    // sub-resolution splits vanish at D=0).
    seq.push([
      Math.round(p[0] * 1e6) / 1e6,
      Math.round(p[1] * 1e6) / 1e6,
      w.k,
      w.d,
    ]);
    spans.splice(wi, 1, measure(w.i, w.k), measure(w.k, w.j));
  }
  return {
    start: [samples[0][0], samples[0][1]],
    end: [samples[last][0], samples[last][1]],
    seq,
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
          dpSeq: dpSequence(shortest),
          dpN: placeFixed(shortest, russPts, { maxCount: russPts.length }),
          dpRussLike: placeFixed(shortest, russPts, {
            maxDriftFt: RUSSLIKE_DRIFT_FT,
            turnGain: RUSSLIKE_TURN_GAIN,
          }),
        },
        smoothest: smooth
          ? {
              coords: smooth,
              lenFt: Math.round(polylineLengthFt(smooth)),
              russOffRouteMaxFt: Math.round(
                Math.max(...russPts.map((p) => distToPolylineFt(p, smooth))),
              ),
              dpSeq: dpSequence(smooth),
              dpN: placeFixed(smooth, russPts, { maxCount: russPts.length }),
              dpRussLike: placeFixed(smooth, russPts, {
                maxDriftFt: RUSSLIKE_DRIFT_FT,
                turnGain: RUSSLIKE_TURN_GAIN,
              }),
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

  <h3>Beacon count</h3>
  <div class="tabs" id="countTabs">
    <button data-v="drift" aria-selected="true">Drift budget (app)</button>
    <button data-v="matchN" aria-selected="false">Match Russ's N</button>
    <button data-v="russLike" aria-selected="false">Russ-like N</button>
  </div>

  <div id="driftRow">
    <label for="drift">Maximum drift: <strong id="driftVal">${DRIFT_FT} ft</strong></label>
    <input id="drift" type="range" min="0" max="25" step="1" value="${DRIFT_FT}" style="width:100%">
  </div>

  <label><input type="checkbox" id="ckRuss" checked>
    <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:#d33;vertical-align:-1px"></span>
    Russ's waypoints (numbered)</label>

  <h3>Stats</h3>
  <table class="stats" id="stats"></table>
  <p><a href="analysis.html" style="color:#2455c3">Aggregate statistics across all 30
  segments (means ± SD, ANOVAs, t-tests) &rarr;</a></p>
  <p class="muted">Placement is corner-first, the app's only mode (drift
  ${DRIFT_FT} ft, step ${STEP_FT} ft defaults). "Match Russ's N" is the
  benchmark mode: placement constrained to exactly Russ's beacon count for a
  1:1 comparison. "Russ-like N" places with NO count constraint at a
  ${RUSSLIKE_DRIFT_FT} ft drift budget (the budget where counts land near
  Russ's on average) with turn-weighting, so the sparse budget goes to sharp
  corners over gentle arcs. Nearest = each Russ waypoint to its closest
  Pharos beacon; Ordered = i-th beacon vs i-th Russ waypoint (equal counts
  only). "Russ off-route" = how far his waypoints stray from the selected
  route (large = he walked a different path).</p>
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

// Shareable state via URL params: ?seg=<name>&route=smoothest&count=matchN&drift=8
const params = new URLSearchParams(location.search);
let routePref = params.get("route") === "smoothest" ? "smoothest" : "shortest";
let countMode = ["matchN", "russLike"].includes(params.get("count")) ? params.get("count") : "drift";
let layers = { route: null, beacons: null, russ: null };

function numIcon(n, color) {
  return L.divIcon({ className: "num-icon", iconSize: [18, 18],
    html: '<div style="background:' + color + '">' + n + "</div>" });
}
function ft(v) { return v == null ? "—" : v.toLocaleString() + " ft"; }

const DEG_TO_FT = Math.PI / 180 * ${EARTH_RADIUS_FT};
function distFt(a, b) {
  const lat0 = (a[1] + b[1]) / 2 * Math.PI / 180;
  return Math.hypot((b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0), (b[1] - a[1]) * DEG_TO_FT);
}

// Rebuild placeBeaconsDP(coords, {maxDriftFt: D}) from the precomputed split
// sequence: DP always splits the current global worst, so the prefix up to
// the first entry whose recorded worst deviation is <= D IS the placement.
function placeAtDrift(dpSeq, D, russPts) {
  const picked = [];
  let residual = 0;
  for (const e of dpSeq.seq) {
    if (e[3] <= D) { residual = e[3]; break; }
    picked.push(e);
  }
  picked.sort((a, b) => a[2] - b[2]);
  const beacons = [dpSeq.start, ...picked.map(e => [e[0], e[1]]), dpSeq.end];
  let nnSum = 0, nnMax = 0;
  for (const p of russPts) {
    let best = Infinity;
    for (const b of beacons) best = Math.min(best, distFt(p, b));
    nnSum += best; nnMax = Math.max(nnMax, best);
  }
  return {
    beacons,
    count: beacons.length,
    driftFt: Math.round(residual * 10) / 10,
    nnMeanFt: Math.round(nnSum / russPts.length),
    nnMaxFt: Math.round(nnMax),
    ordMeanFt: null,
    ordMaxFt: null,
  };
}

function show() {
  const d = DATA[Number(sel.value)];
  const r = d.routes[routePref] ?? d.routes.shortest;
  const drift = Number(document.getElementById("drift").value);
  document.getElementById("driftVal").textContent = drift + " ft";
  document.getElementById("driftRow").style.opacity = countMode === "drift" ? 1 : 0.4;
  document.getElementById("drift").disabled = countMode !== "drift";
  const russPts = d.russ.map(w => [w.lon, w.lat]);
  const p = countMode === "matchN" ? r.dpN
    : countMode === "russLike" ? r.dpRussLike
    : placeAtDrift(r.dpSeq, drift, russPts);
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
wireTabs("countTabs", v => (countMode = v));
document.getElementById("ckRuss").addEventListener("change", show);
document.getElementById("drift").addEventListener("input", show);
sel.addEventListener("change", show);
const segParam = params.get("seg");
if (segParam) {
  const i = DATA.findIndex(d => d.name === segParam);
  if (i >= 0) sel.value = i;
}
const driftParam = Number(params.get("drift"));
if (driftParam >= 0 && driftParam <= 25) document.getElementById("drift").value = driftParam;
document.querySelectorAll("#routeTabs button").forEach(b =>
  b.setAttribute("aria-selected", b.dataset.v === routePref));
document.querySelectorAll("#countTabs button").forEach(b =>
  b.setAttribute("aria-selected", b.dataset.v === countMode));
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
