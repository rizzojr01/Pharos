/**
 * Generates the public "Beacons vs expert waypoints" comparison page
 * (two expert sets: Russ's 30 segments + Sheldon's 16 Central Park V2 routes)
 * (gh-pages: compare_beacons.html) showing ONLY what the Pharos app itself
 * offers on the Plan screen:
 *
 *   Route preference   Shortest | Smoothest        (same routes the app gets
 *                                                   from pharos-osrm.fly.dev)
 *   Beacon count       Drift budget (app) | Match Russ's N (benchmark)
 *                      (the N-mode constrains placement to exactly Russ's
 *                       beacon count for a 1:1 comparison)
 *   Maximum drift      0-150 ft slider (app default 5 ft), live like the
 *                      app's Plan screen. ~90 ft lands near Russ's beacon
 *                      count on average (sweep over the 30 segments: mean
 *                      4.7 vs Russ's 5.1, exact match 12/30).
 *
 * Placement is always corner-first (placeBeaconsDP, step 20 ft, turnGain
 * TURN_GAIN -- the app's only placement mode; it needs fewer beacons than
 * the greedy walk at the same drift budget, and the turn bias spends sparse
 * high-budget placements on turn apexes instead of long gentle arcs).
 *
 * With turnGain on, the split order depends on the budget (the raw-drift
 * re-target in placeBeaconsDP), so the old precomputed-split-sequence slider
 * trick no longer applies. Instead the page embeds a verbatim JS port of the
 * DP pipeline (resample -> turn angles -> split loop) and runs it live on
 * slider input. The generator self-tests the port against the app's real
 * placeBeaconsDP over every segment x route x a spread of budgets and
 * refuses to write the page on any mismatch, so the page stays bit-identical
 * to the app.
 *
 * MANDATORY ANCHORS (2026-07, matches the app): sharp-turn apexes
 * (cornerThresholdDeg = CORNER_ANCHOR_DEG), OSM walkway forks, and street
 * crossings are mandatory beacons regardless of drift budget, exactly as
 * in Plan.svelte. Fork/crossing along-route positions are fetched from
 * Overpass at GENERATION time (cached in tools/segment_anchors.json so
 * re-runs are offline) and embedded per segment x route; the client
 * placeDP seeds them plus corner anchors before drift splitting. Crossing
 * beacons render amber like the app. The match-N benchmark mode stays
 * pure constrained placement (mandatory anchors could exceed Russ's N).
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
 *   tools/sheldon/<segment>_app_output.json            Sheldon V2 set (Central Park)
 *   tools/sheldon_waypoints.json                       Sheldon's waypoints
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
  CORNER_ANCHOR_DEG,
  placeBeaconsDP,
  polylineLengthFt,
  EARTH_RADIUS_FT,
  TURN_GAIN,
  type LonLat,
} from "../app/src/lib/beacon.ts";
import { fetchCrossings } from "../app/src/lib/crossings.ts";
import { fetchForks } from "../app/src/lib/forks.ts";

// Node's default User-Agent is rejected by overpass-api.de (Apache 406);
// the app runs in a browser which sets its own. Inject one for the
// generation-time fetches without touching app code.
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    init.headers = { "User-Agent": "pharos-compare-gen/1.0", ...(init.headers ?? {}) };
    return realFetch(input, init);
  }) as typeof fetch;
}

const DRIFT_FT = 5; // Plan.svelte default ("Maximum drift")
const DRIFT_MAX_FT = 150; // Plan.svelte slider max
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

/** Match-N placement (the page's 1:1 benchmark): corner-first DP constrained
 *  to exactly Russ's beacon count, with nearest and ordered stats. Uses the
 *  app's TURN_GAIN so the constrained budget goes to turn apexes, same as
 *  the app's unconstrained placement. */
function placeMatchN(coords: LonLat[] | null, russPts: LonLat[]) {
  if (!coords) return null;
  const r = placeBeaconsDP(coords, {
    maxCount: russPts.length,
    stepFt: STEP_FT,
    turnGain: TURN_GAIN,
  });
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
 * Verbatim JS port of the app's DP placement pipeline
 * (app/src/lib/beacon.ts: resamplePolyline, turnAnglesDeg, placeBeaconsDP
 * with maxCount unbounded), embedded in the page so the drift slider runs
 * the REAL algorithm live at any budget. Self-tested below against the app
 * modules before the page is written -- keep the operations (and their
 * order) identical to beacon.ts so the doubles stay bit-identical.
 */
const CLIENT_ALGO = `
const EARTH_RADIUS_FT = ${EARTH_RADIUS_FT};
const DEG_TO_FT = Math.PI / 180 * EARTH_RADIUS_FT;
const STEP_FT = ${STEP_FT};
const TURN_GAIN = ${TURN_GAIN};
const CORNER_ANCHOR_DEG = ${CORNER_ANCHOR_DEG};

function haversineFt(p, q) {
  const lon1 = p[0] * Math.PI / 180;
  const lat1 = p[1] * Math.PI / 180;
  const lon2 = q[0] * Math.PI / 180;
  const lat2 = q[1] * Math.PI / 180;
  const dlat = lat2 - lat1;
  const dlon = lon2 - lon1;
  const a = Math.sin(dlat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dlon / 2) ** 2;
  return 2 * EARTH_RADIUS_FT * Math.asin(Math.sqrt(a));
}

function resamplePolyline(coords, stepFt) {
  if (coords.length < 2) return coords.map(c => [c[0], c[1]]);
  const out = [[coords[0][0], coords[0][1]]];
  let leftover = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const seg = haversineFt(a, b);
    if (seg === 0) continue;
    let d = stepFt - leftover;
    while (d <= seg) {
      const t = d / seg;
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      d += stepFt;
    }
    leftover = seg - (d - stepFt);
  }
  const last = coords[coords.length - 1];
  const tail = out[out.length - 1];
  if (tail[0] !== last[0] || tail[1] !== last[1]) out.push([last[0], last[1]]);
  return out;
}

function turnAnglesDeg(samples, window) {
  const n = samples.length;
  const out = new Float64Array(n);
  for (let m = 1; m < n - 1; m++) {
    const a = samples[Math.max(0, m - window)];
    const p = samples[m];
    const b = samples[Math.min(n - 1, m + window)];
    const lat0 = p[1] * Math.PI / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const ux = (p[0] - a[0]) * sx;
    const uy = (p[1] - a[1]) * sy;
    const vx = (b[0] - p[0]) * sx;
    const vy = (b[1] - p[1]) * sy;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu === 0 || lv === 0) continue;
    const cos = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / (lu * lv)));
    out[m] = Math.acos(cos) * 180 / Math.PI;
  }
  return out;
}

function bearingDeg(p, q) {
  const lon1 = p[0] * Math.PI / 180, lat1 = p[1] * Math.PI / 180;
  const lon2 = q[0] * Math.PI / 180, lat2 = q[1] * Math.PI / 180;
  const dlon = lon2 - lon1;
  const x = Math.sin(dlon) * Math.cos(lat2);
  const yy = Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dlon);
  return (Math.atan2(x, yy) * 180 / Math.PI + 360) % 360;
}

// Raw-vertex corner clustering -- verbatim port of cornerAnchorsAlongFt.
function cornerAnchorsAlongFt(coords, thresholdDeg) {
  const n = coords.length;
  if (n < 3) return [];
  const verts = [];
  let along = 0;
  for (let i = 1; i < n - 1; i++) {
    along += haversineFt(coords[i - 1], coords[i]);
    const b1 = bearingDeg(coords[i - 1], coords[i]);
    const b2 = bearingDeg(coords[i], coords[i + 1]);
    const turn = ((b2 - b1 + 540) % 360) - 180;
    if (Math.abs(turn) >= 15) verts.push({ alongFt: along, turn, pos: coords[i] });
  }
  const out = [];
  let k = 0;
  while (k < verts.length) {
    let total = verts[k].turn;
    let apex = verts[k];
    const first = verts[k];
    let last = verts[k];
    let j = k + 1;
    while (j < verts.length &&
           Math.sign(verts[j].turn) === Math.sign(first.turn) &&
           verts[j].alongFt - last.alongFt <= 55) {
      total += verts[j].turn;
      if (Math.abs(verts[j].turn) > Math.abs(apex.turn)) apex = verts[j];
      last = verts[j];
      j++;
    }
    if (Math.abs(total) >= thresholdDeg && last.alongFt - first.alongFt <= 110) {
      out.push({ alongFt: apex.alongFt, pos: apex.pos, totalDeg: Math.abs(total) });
    }
    k = j;
  }
  const merged = [];
  for (const a of out) {
    const prev = merged[merged.length - 1];
    if (prev && a.alongFt - prev.alongFt <= 25) {
      if (a.totalDeg > prev.totalDeg) merged[merged.length - 1] = a;
      continue;
    }
    merged.push(a);
  }
  return merged;
}

function placeDP(coords, maxDriftFt, anchorsAlongFt) {
  const samples = resamplePolyline(coords, STEP_FT);
  if (samples.length < 2) {
    return { samples, indices: samples.map((_, i) => i),
             beacons: samples.map(s => [s[0], s[1]]), driftFt: 0 };
  }
  const angles = TURN_GAIN > 0 ? turnAnglesDeg(samples, 3) : null;
  const factor = m => angles ? 1 + TURN_GAIN * angles[m] / 90 : 1;
  const measure = (i, j) => {
    const a = samples[i];
    const b = samples[j];
    const lat0 = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const bx = (b[0] - a[0]) * sx;
    const by = (b[1] - a[1]) * sy;
    const L = Math.hypot(bx, by);
    const degenerate = L < 1.0;
    let k = -1, d = 0, dRaw = 0;
    for (let m = i + 1; m < j; m++) {
      const p = samples[m];
      const px = (p[0] - a[0]) * sx;
      const py = (p[1] - a[1]) * sy;
      const dev = degenerate ? Math.hypot(px, py) : Math.abs(px * by - py * bx) / L;
      if (dev > dRaw) dRaw = dev;
      const score = dev * factor(m);
      if (score > d) { d = score; k = m; }
    }
    return { i, j, k, d, dRaw };
  };
  const last = samples.length - 1;
  const toIdx = ft => Math.min(last - 1, Math.max(1, Math.round(ft / STEP_FT)));
  const cornerExact = new Map();
  for (const c of cornerAnchorsAlongFt(coords, CORNER_ANCHOR_DEG)) {
    cornerExact.set(toIdx(c.alongFt), c.pos);
  }
  const corner = [...cornerExact.keys()].sort((a, b) => a - b);
  for (const c of cornerAnchorsAlongFt(coords, 15)) {
    const idx = toIdx(c.alongFt);
    for (const near of [idx - 1, idx, idx + 1]) {
      if (near < 1 || near > last - 1) continue;
      if (Math.abs(near * STEP_FT - c.alongFt) > 30) continue;
      if (!cornerExact.has(near)) cornerExact.set(near, c.pos);
    }
  }
  const forkIdx = (anchorsAlongFt ?? []).map(toIdx);
  const anchors = corner.filter(i => i >= 2 && i <= last - 2);
  const cornerSeeds = [...anchors];
  const forkSeeds = [];
  for (const idx of [...forkIdx].sort((a, b) => a - b)) {
    if (idx < 2 || idx > last - 2) continue;
    if (corner.some(c => Math.abs(c - idx) <= 5)) continue;
    if (anchors.some(a => Math.abs(a - idx) <= 2)) continue;
    anchors.push(idx);
    forkSeeds.push(idx);
  }
  anchors.sort((a, b) => a - b);
  const seeds = [0, ...anchors, last];
  const spans = [];
  for (let s = 0; s < seeds.length - 1; s++) spans.push(measure(seeds[s], seeds[s + 1]));
  for (;;) {
    let wi = 0;
    for (let s = 1; s < spans.length; s++) if (spans[s].d > spans[wi].d) wi = s;
    if (spans[wi].k >= 0 && spans[wi].dRaw <= maxDriftFt) {
      for (let s = 0; s < spans.length; s++) if (spans[s].dRaw > spans[wi].dRaw) wi = s;
    }
    const w = spans[wi];
    if (w.k < 0 || w.dRaw <= maxDriftFt || w.d <= 0) break;
    spans.splice(wi, 1, measure(w.i, w.k), measure(w.k, w.j));
  }
  const indices = spans.map(s => s.i).concat(samples.length - 1).sort((a, b) => a - b);
  let driftFt = 0;
  for (const s of spans) if (s.dRaw > driftFt) driftFt = s.dRaw;
  return { samples, indices,
           beacons: indices.map(i => cornerExact.get(i) ?? [samples[i][0], samples[i][1]]),
           driftFt, cornerSeeds, forkSeeds, snapIdx: [...cornerExact.keys()] };
}

// Why each placed beacon exists, for the hover tooltip. Placement-neutral:
// derived from placeDP's seed metadata after the fact. Crossing wins so the
// label always matches the amber render; interior beacons that were neither
// mandatory anchors nor endpoints exist only because the drift budget was
// exceeded on their span. Forks are seeded only when no sharp corner sits
// within 5 samples (the corner beacon covers the junction), so corner and
// endpoint beacons note a co-located fork — without that, park routes
// (where you usually turn AT the fork) would almost never show fork labels.
function beaconReasons(r, kinds, forksAlongFt) {
  const cornerSet = new Set(r.cornerSeeds);
  const forkSet = new Set(r.forkSeeds);
  const snapSet = new Set(r.snapIdx);
  const last = r.samples.length - 1;
  const rawForkIdx = (forksAlongFt ?? []).map(ft =>
    Math.min(last - 1, Math.max(1, Math.round(ft / STEP_FT))));
  const nearFork = (idx, tol) => rawForkIdx.some(f => Math.abs(f - idx) <= tol);
  return r.indices.map((idx, n) => {
    if (idx === 0 || idx === last) {
      const which = idx === 0 ? "route start" : "route end";
      return nearFork(idx, 2) ? which + " (also a walkway fork)" : which;
    }
    if (kinds[n] === "crossing") return "street crossing — mandatory";
    if (cornerSet.has(idx)) {
      return nearFork(idx, 5)
        ? "sharp corner at a walkway fork — mandatory"
        : "sharp corner (≥" + CORNER_ANCHOR_DEG + "°) — mandatory";
    }
    if (forkSet.has(idx)) return "walkway fork / decision point — mandatory";
    if (snapSet.has(idx)) return "drift budget exceeded — snapped to corner apex";
    return "drift budget exceeded";
  });
}

// Beacons within 40 ft along-route of a street crossing render amber and
// mirror the app's classifyBeacons.
function classifyClient(indices, crossingsAlongFt) {
  return indices.map(idx =>
    crossingsAlongFt.some(c => Math.abs(c - idx * STEP_FT) <= 100) ? "crossing" : "normal");
}
`;

/** Refuse to publish a page whose embedded algorithm disagrees with the app. */
function selfTestClientAlgo(
  routes: { name: string; coords: LonLat[]; anchorsAlongFt: number[] }[],
): void {
  const ns: {
    placeDP?: (coords: LonLat[], maxDriftFt: number, anchors: number[]) =>
      { indices: number[]; driftFt: number };
  } = {};
  new Function("ns", `${CLIENT_ALGO}\nns.placeDP = placeDP;`)(ns);
  const budgets = [0, 1, 3, 5, 10, 25, 50, 95, DRIFT_MAX_FT];
  for (const { name, coords, anchorsAlongFt } of routes) {
    for (const D of budgets) {
      const ref = placeBeaconsDP(coords, {
        stepFt: STEP_FT,
        maxDriftFt: D,
        turnGain: TURN_GAIN,
        cornerThresholdDeg: CORNER_ANCHOR_DEG,
        anchorsAlongFt,
      });
      const refDrift = chordDriftFt(ref.samples, ref.indices);
      const got = ns.placeDP!(coords, D, anchorsAlongFt);
      const same =
        got.indices.length === ref.indices.length &&
        got.indices.every((v, i) => v === ref.indices[i]) &&
        got.driftFt === refDrift;
      if (!same) {
        throw new Error(
          `client placeDP diverges from placeBeaconsDP: ${name} at ${D} ft ` +
            `(client ${got.indices.length} beacons / ${got.driftFt} ft, ` +
            `app ${ref.indices.length} / ${refDrift} ft)`,
        );
      }
    }
  }
}

const ANCHOR_CACHE_PATH = join(here, "segment_anchors.json");

interface RouteAnchors {
  forksAlongFt: number[];
  crossingsAlongFt: number[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch fork + crossing along-route positions for a route, with a JSON
 *  cache so re-generation is offline and Overpass is hit once per route
 *  ever. Sequential with polite gaps (public instance, ~2 slots). A route
 *  where BOTH lists come back empty is not cached — indistinguishable from
 *  a rate-limited failure (fetchers swallow errors as []). */
/** Generation-time Overpass mirror: overpass-api.de connection-blocks
 *  bulk generation runs (60 routes x 2 queries); the app itself keeps the
 *  default endpoint (per-user volume is tiny). */
const GEN_OVERPASS = "https://pharos-overpass.fly.dev/api/interpreter";

async function routeAnchors(
  cache: Record<string, RouteAnchors>,
  key: string,
  coords: LonLat[],
): Promise<RouteAnchors> {
  if (cache[key]) return cache[key];
  const forks = await fetchForks(coords, { overpassUrl: GEN_OVERPASS });
  await sleep(2000);
  const crossings = await fetchCrossings(coords, { overpassUrl: GEN_OVERPASS });
  await sleep(2000);
  const entry: RouteAnchors = {
    forksAlongFt: forks.map((f) => f.distanceAlongRouteFt),
    crossingsAlongFt: crossings.map((c) => c.distanceAlongRouteFt),
  };
  if (entry.forksAlongFt.length || entry.crossingsAlongFt.length) {
    cache[key] = entry;
  } else {
    process.stderr.write(`  WARN ${key}: no forks AND no crossings (rate limit? not cached)\n`);
  }
  return entry;
}

interface ExpertSegment {
  name: string;
  park: string;
  waypoints: RussWaypoint[];
  expert: string;
  dir: string; // tools/ subdirectory holding <name>_app_output.json
}

async function main() {
  const sheldonAll: ExpertSegment[] = (
    JSON.parse(
      await readFile(join(here, "sheldon_waypoints.json"), "utf8"),
    ) as Array<{ name: string; park: string; waypoints: RussWaypoint[] }>
  ).map((s) => ({ ...s, expert: "Sheldon", dir: "sheldon" }));
  const russRobbieAll: ExpertSegment[] = (
    JSON.parse(
      await readFile(join(here, "russ_robbie_waypoints.json"), "utf8"),
    ) as Array<{ name: string; park: string; waypoints: RussWaypoint[] }>
  ).map((s) => ({ ...s, expert: "Russ/Robbie", dir: "russ_robbie" }));
  // Ruleset filter (Giles): only routes conforming to the route-creation
  // ruleset are published (tools/ruleset_conformance.mts). Russ's original
  // 30 segments are excluded from publication by decision.
  const survivors = new Set(
    (JSON.parse(await readFile(join(here, "ruleset_survivors.json"), "utf8")) as
      { survivors: string[] }).survivors,
  );
  const expertAll = [...sheldonAll, ...russRobbieAll].filter((s) =>
    survivors.has(s.name),
  );

  let anchorCache: Record<string, RouteAnchors> = {};
  try {
    anchorCache = JSON.parse(await readFile(ANCHOR_CACHE_PATH, "utf8"));
  } catch { /* cold cache */ }

  const data = [];
  const allRoutes: { name: string; coords: LonLat[]; anchorsAlongFt: number[] }[] = [];
  for (const seg of expertAll) {
    const out = JSON.parse(
      await readFile(join(here, seg.dir, `${seg.name}_app_output.json`), "utf8"),
    );
    const shortest: LonLat[] = out.routeCoords;
    const smooth: LonLat[] | null = out.smoothRouteCoords ?? null;
    const russPts: LonLat[] = seg.waypoints.map((w) => [w.lon, w.lat] as LonLat);
    const aShort = await routeAnchors(anchorCache, `${seg.name}/shortest`, shortest);
    const aSmooth = smooth
      ? await routeAnchors(anchorCache, `${seg.name}/smoothest`, smooth)
      : null;
    const anchorsOf = (a: RouteAnchors) => [...a.forksAlongFt, ...a.crossingsAlongFt];
    allRoutes.push({
      name: `${seg.name}/shortest`, coords: shortest, anchorsAlongFt: anchorsOf(aShort),
    });
    if (smooth && aSmooth) {
      allRoutes.push({
        name: `${seg.name}/smoothest`, coords: smooth, anchorsAlongFt: anchorsOf(aSmooth),
      });
    }

    data.push({
      name: seg.name,
      expert: seg.expert,
      park: seg.park,
      russ: seg.waypoints,
      routes: {
        shortest: {
          coords: shortest,
          lenFt: Math.round(polylineLengthFt(shortest)),
          russOffRouteMaxFt: Math.round(
            Math.max(...russPts.map((p) => distToPolylineFt(p, shortest))),
          ),
          dpN: placeMatchN(shortest, russPts),
          forksAlongFt: aShort.forksAlongFt,
          crossingsAlongFt: aShort.crossingsAlongFt,
        },
        smoothest: smooth && aSmooth
          ? {
              coords: smooth,
              lenFt: Math.round(polylineLengthFt(smooth)),
              russOffRouteMaxFt: Math.round(
                Math.max(...russPts.map((p) => distToPolylineFt(p, smooth))),
              ),
              dpN: placeMatchN(smooth, russPts),
              forksAlongFt: aSmooth.forksAlongFt,
              crossingsAlongFt: aSmooth.crossingsAlongFt,
            }
          : null,
      },
    });
    process.stderr.write(
      `  ok ${seg.name} (forks ${aShort.forksAlongFt.length}, crossings ${aShort.crossingsAlongFt.length})\n`,
    );
  }

  await writeFile(ANCHOR_CACHE_PATH, JSON.stringify(anchorCache, null, 1));

  selfTestClientAlgo(allRoutes);
  process.stderr.write(
    `  self-test ok: embedded placeDP matches placeBeaconsDP on ${allRoutes.length} routes\n`,
  );

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Pharos beacons vs expert waypoints</title>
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
  <h2 style="margin-top:0">Beacons vs expert waypoints</h2>
  <select id="seg"></select>

  <h3>Route preference</h3>
  <div class="tabs" id="routeTabs">
    <button data-v="shortest" aria-selected="true">Shortest</button>
    <button data-v="smoothest" aria-selected="false">Smoothest</button>
  </div>

  <h3>Beacon count</h3>
  <div class="tabs" id="countTabs">
    <button data-v="drift" aria-selected="true">Drift budget (app)</button>
    <button data-v="matchN" aria-selected="false" id="matchNBtn">Match Russ's N</button>
  </div>

  <div id="driftRow">
    <label for="drift">Maximum drift: <strong id="driftVal">${DRIFT_FT} ft</strong></label>
    <input id="drift" type="range" min="0" max="${DRIFT_MAX_FT}" step="1" value="${DRIFT_FT}" style="width:100%">
  </div>

  <label><input type="checkbox" id="ckRuss" checked>
    <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:#d33;vertical-align:-1px"></span>
    <span id="expWpLabel">Russ's waypoints (numbered)</span></label>

  <h3>Stats</h3>
  <table class="stats" id="stats"></table>
  <p><a href="analysis.html" style="color:#2455c3">Aggregate statistics for both
  expert sets (means ± SD, ANOVAs, t-tests) &rarr;</a></p>
  <p class="muted">Two expert sets, filtered by the route-creation ruleset
  (A&#8209;to&#8209;B; shortest reasonably-smooth path; beacons at decision
  points, POIs, and large curves; least beacons necessary):
  <b>Sheldon</b> (19 of 22 Central Park V2 segments) and <b>Russ/Robbie</b>
  (14 of 16 Prospect Park comparison segments — trail routes authored for
  the NYU&#8209;NIH grant). Non-conformant routes are excluded
  (per-route verdicts in tools/ruleset_survivors.json).
  Placement is corner-first, the app's only mode (drift
  ${DRIFT_FT} ft, step ${STEP_FT} ft defaults), turn-weighted so sparse
  high-drift budgets favor sharp corners over gentle arcs. Matching the app,
  sharp turns (&ge;${CORNER_ANCHOR_DEG}&deg;), walkway forks, and street
  crossings are MANDATORY beacons at any budget; crossing beacons render
  <span style="color:#b45309;font-weight:bold">amber</span>. <b>Hover any
  Pharos beacon to see why it was placed</b> (start/end, sharp corner,
  walkway fork, street crossing, or drift budget exceeded). The slider runs
  the app's real algorithm live; ~90 ft lands near the expert's beacon count
  on average. "Match the expert's N" is the benchmark mode: placement
  constrained to exactly the expert's beacon count for a 1:1 comparison (no
  mandatory anchors, or the count could exceed N). Nearest = each expert
  waypoint to its closest Pharos beacon; Ordered = i-th beacon vs i-th expert
  waypoint (match-N only). "Off-route" = how far the expert's waypoints stray
  from the selected route (large = they walked a different path).</p>
</div>
<div id="map"></div>
<script>
${CLIENT_ALGO}
const DATA = ${JSON.stringify(data)};
const COLORS = { route: "#555", beacons: "#2455c3", crossing: "#f59e0b" };
const map = L.map("map");
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, attribution: "&copy; OpenStreetMap contributors",
}).addTo(map);

const sel = document.getElementById("seg");
const PARK_LABEL = { central_park: "Central Park", prospect_park: "Prospect Park" };
const groups = new Map();
DATA.forEach((d, i) => {
  const label = d.expert + " — " + (PARK_LABEL[d.park] ?? d.park) +
    (d.expert === "Sheldon" ? " (V2)" : "");
  if (!groups.has(label)) {
    const g = document.createElement("optgroup");
    g.label = label;
    groups.set(label, g);
    sel.appendChild(g);
  }
  const o = document.createElement("option");
  o.value = i; o.textContent = d.name;
  groups.get(label).appendChild(o);
});

// Shareable state via URL params: ?seg=<name>&route=smoothest&count=matchN&drift=95
const params = new URLSearchParams(location.search);
let routePref = params.get("route") === "smoothest" ? "smoothest" : "shortest";
let countMode = params.get("count") === "matchN" ? "matchN" : "drift";
let layers = { route: null, beacons: null, russ: null };

function numIcon(n, color) {
  return L.divIcon({ className: "num-icon", iconSize: [18, 18],
    html: '<div style="background:' + color + '">' + n + "</div>" });
}
function ft(v) { return v == null ? "—" : v.toLocaleString() + " ft"; }

function distFt(a, b) {
  const lat0 = (a[1] + b[1]) / 2 * Math.PI / 180;
  return Math.hypot((b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0), (b[1] - a[1]) * DEG_TO_FT);
}

// Live run of the app's placement (placeDP above is a self-tested port of
// placeBeaconsDP) at the slider's drift budget, plus nearest-to-Russ stats.
function placeAtDrift(coords, D, russPts, anchorsAlongFt, crossingsAlongFt, forksAlongFt) {
  const r = placeDP(coords, D, anchorsAlongFt);
  let nnSum = 0, nnMax = 0;
  for (const p of russPts) {
    let best = Infinity;
    for (const b of r.beacons) best = Math.min(best, distFt(p, b));
    nnSum += best; nnMax = Math.max(nnMax, best);
  }
  const kinds = classifyClient(r.indices, crossingsAlongFt);
  return {
    beacons: r.beacons,
    kinds,
    reasons: beaconReasons(r, kinds, forksAlongFt),
    count: r.beacons.length,
    driftFt: Math.round(r.driftFt * 10) / 10,
    nnMeanFt: Math.round(nnSum / russPts.length),
    nnMaxFt: Math.round(nnMax),
    ordMeanFt: null,
    ordMaxFt: null,
  };
}

function show() {
  const d = DATA[Number(sel.value)];
  const ex = d.expert;
  document.getElementById("matchNBtn").textContent = "Match " + ex + "'s N";
  document.getElementById("expWpLabel").textContent = ex + "'s waypoints (numbered)";
  const r = d.routes[routePref] ?? d.routes.shortest;
  const drift = Number(document.getElementById("drift").value);
  document.getElementById("driftVal").textContent = drift + " ft";
  document.getElementById("driftRow").style.opacity = countMode === "matchN" ? 0.4 : 1;
  document.getElementById("drift").disabled = countMode === "matchN";
  const russPts = d.russ.map(w => [w.lon, w.lat]);
  const anchors = (r.forksAlongFt ?? []).concat(r.crossingsAlongFt ?? []);
  const p = countMode === "matchN"
    ? r.dpN
    : placeAtDrift(r.coords, drift, russPts, anchors, r.crossingsAlongFt ?? [],
        r.forksAlongFt ?? []);
  Object.values(layers).forEach(l => l && map.removeLayer(l));
  const latlngs = r.coords.map(c => [c[1], c[0]]);
  layers.route = L.polyline(latlngs, { color: COLORS.route, weight: 3, opacity: 0.85 }).addTo(map);
  // few beacons (match-N / high drift): numbered like Russ's; many: dots
  // Match-N has no seed metadata (pure count-constrained DP, no mandatory
  // anchors): every interior pick is the next turn-weighted worst-drift apex.
  const reasons = p.reasons ?? p.beacons.map((_, n) =>
    n === 0 ? "route start" : n === p.count - 1 ? "route end"
      : "count-constrained corner-first pick");
  layers.beacons = L.layerGroup(p.beacons.map((b, n) => {
    const crossing = p.kinds && p.kinds[n] === "crossing";
    const color = crossing ? COLORS.crossing : COLORS.beacons;
    const tip = (p.count <= 12 ? "Pharos #" + (n + 1) : "Beacon " + (n + 1) + " of " + p.count) +
      " — " + reasons[n];
    return p.count <= 12
      ? L.marker([b[1], b[0]], { icon: numIcon(n + 1, color), zIndexOffset: 500 })
          .bindTooltip(tip)
      : L.circleMarker([b[1], b[0]], { radius: crossing ? 5 : 4, color, fillColor: color, fillOpacity: 0.9, weight: 1 })
          .bindTooltip(tip);
  })).addTo(map);
  layers.russ = L.layerGroup(d.russ.map((w, n) =>
    L.marker([w.lat, w.lon], { icon: numIcon(n + 1, "#d33"), zIndexOffset: 1000 })
      .bindTooltip(ex + " #" + (n + 1) + (w.name ? ": " + w.name : ""))));
  if (document.getElementById("ckRuss").checked) layers.russ.addTo(map);
  map.fitBounds(L.latLngBounds(latlngs).pad(0.15));

  const rows = [
    ["Route length", ft(r.lenFt)],
    ["Beacons", p.count + (countMode === "matchN" && p.count !== d.russ.length ? " (inexact)" : "")],
    ["Worst drift", p.driftFt + " ft"],
    [ex + " waypoints", d.russ.length],
    ["Nearest-to-" + ex + " mean / max", ft(p.nnMeanFt) + " / " + ft(p.nnMaxFt)],
  ];
  if (p.ordMeanFt != null) rows.push(["Ordered mean / max", ft(p.ordMeanFt) + " / " + ft(p.ordMaxFt)]);
  rows.push([ex + " off-route max", ft(r.russOffRouteMaxFt)]);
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
if (params.has("drift") && driftParam >= 0 && driftParam <= ${DRIFT_MAX_FT}) document.getElementById("drift").value = driftParam;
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
