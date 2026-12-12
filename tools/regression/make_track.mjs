/**
 * Deterministic GPS track for the regression walks (browser and Simulator).
 *
 * Why: every test-mode checkpoint must prove that, with the test flag OFF,
 * the app still speaks the same cues at the same beacons. That needs a walk
 * that is identical on every run, so the track is generated from a fixed
 * seed rather than recorded: it walks reference_trip.json's route at 1.4 m/s,
 * one fix per second, with correlated (AR(1)) GPS noise of the kind seen in
 * the field, so the arrival logic is exercised the way real GPS exercises it.
 *
 * Variants (plan.md CP2/CP4):
 *   --detour      halfway along, walk 30 m sideways off the route and back
 *                 (must trigger off-route, then back-on-route);
 *   --doubleback  walk 10 m past beacon 6, back to beacon 4, then on to the
 *                 end (must trigger "Returning to beacon").
 *
 * Usage:
 *   node tools/regression/make_track.mjs [--trip t.json] [--out o.json]
 *        [--seed N] [--detour] [--doubleback] [--waypoints w.txt]
 * Output: [{ lon, lat, accuracyM, speedMps, courseDeg }] -- one per second.
 * --waypoints also writes "lat,lon" lines (consecutive duplicates removed)
 * for `xcrun simctl location <dev> start --speed=1.4 --interval=1 -`.
 * With no flags the output is the committed reference_track.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const WALK_MPS = 1.4;
export const NOISE_SIGMA_M = 3.0;
export const NOISE_AR = 0.9;
export const ACCURACY_M = 6.0;
export const STAND_START_S = 5;
export const STAND_END_S = 15;
export const DETOUR_M = 30;
export const DETOUR_HOLD_S = 10;
export const DOUBLEBACK_PAST_M = 10;

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

function distM(a, b) {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function bearing(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
    Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** Along-route distance (m) of the route vertex nearest to `p`. */
function alongOf(coords, cum, p) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = distM(coords[i], p);
    if (d < bestD) { bestD = d; best = i; }
  }
  return cum[best];
}

/**
 * The walker's plan, one entry per second: along-route distance `s`,
 * sideways offset `side` (m, + = right of travel), whether moving, and an
 * optional course override (degrees added to the route's course).
 */
function buildSteps(total, opts) {
  const steps = [];
  for (let k = 0; k < STAND_START_S; k++) steps.push({ s: 0, side: 0, moving: false, turn: 0 });

  const walk = (from, to) => {
    const dir = to >= from ? 1 : -1;
    const n = Math.ceil(Math.abs(to - from) / WALK_MPS);
    for (let i = 1; i <= n; i++) {
      const s = i === n ? to : from + dir * i * WALK_MPS;
      steps.push({ s, side: 0, moving: true, turn: dir > 0 ? 0 : 180 });
    }
  };

  if (opts.doubleback) {
    const { s4, s6 } = opts.doubleback;
    const past = Math.min(total, s6 + DOUBLEBACK_PAST_M);
    walk(0, past);
    walk(past, s4);
    walk(s4, total);
  } else if (opts.detour) {
    const mid = total / 2;
    walk(0, mid);
    const n = Math.ceil(DETOUR_M / WALK_MPS);
    for (let i = 1; i <= n; i++) steps.push({ s: mid, side: Math.min(DETOUR_M, i * WALK_MPS), moving: true, turn: 90 });
    for (let i = 0; i < DETOUR_HOLD_S; i++) steps.push({ s: mid, side: DETOUR_M, moving: false, turn: 0 });
    for (let i = n - 1; i >= 0; i--) steps.push({ s: mid, side: Math.max(0, i * WALK_MPS), moving: true, turn: -90 });
    walk(mid, total);
  } else {
    // Original reference schedule, kept exactly so the committed
    // reference_track.json reproduces byte for byte.
    const walkS = Math.ceil(total / WALK_MPS);
    for (let k = STAND_START_S; k < STAND_START_S + walkS; k++) {
      steps.push({ s: Math.min(total, (k - STAND_START_S) * WALK_MPS), side: 0, moving: true, turn: 0 });
    }
  }
  for (let k = 0; k < STAND_END_S; k++) steps.push({ s: total, side: 0, moving: false, turn: 0 });
  return steps;
}

export function makeTrack(coords, seedValue, opts = {}) {
  const rnd = mulberry32(seedValue);
  const gauss = () => {
    const u = Math.max(rnd(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distM(coords[i - 1], coords[i]));
  const total = cum[cum.length - 1];

  const at = (s) => {
    let i = 1;
    while (i < coords.length - 1 && cum[i] < s) i++;
    const a = coords[i - 1];
    const b = coords[i];
    const seg = cum[i] - cum[i - 1] || 1;
    const t = Math.min(1, Math.max(0, (s - cum[i - 1]) / seg));
    return { pos: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], course: bearing(a, b) };
  };

  const buildOpts = {};
  if (opts.detour) buildOpts.detour = true;
  if (opts.doubleback) {
    if (!opts.beacons || opts.beacons.length < 7) throw new Error("--doubleback needs >= 7 beacons");
    buildOpts.doubleback = {
      s4: alongOf(coords, cum, opts.beacons[4]),
      s6: alongOf(coords, cum, opts.beacons[6]),
    };
  }
  const steps = buildSteps(total, buildOpts);

  const innov = Math.sqrt(1 - NOISE_AR * NOISE_AR) * NOISE_SIGMA_M;
  let ex = gauss() * NOISE_SIGMA_M;
  let ny = gauss() * NOISE_SIGMA_M;
  const fixes = [];
  for (const st of steps) {
    const { pos, course } = at(st.s);
    // Sideways offset: perpendicular to the route, to the right of travel.
    const nb = rad(course + 90);
    const sideE = st.side * Math.sin(nb);
    const sideN = st.side * Math.cos(nb);
    ex = NOISE_AR * ex + innov * gauss();
    ny = NOISE_AR * ny + innov * gauss();
    const lat = pos[1] + deg((ny + sideN) / R);
    const lon = pos[0] + deg((ex + sideE) / (R * Math.cos(rad(pos[1]))));
    fixes.push({
      lon: Number(lon.toFixed(8)),
      lat: Number(lat.toFixed(8)),
      accuracyM: ACCURACY_M,
      speedMps: st.moving ? WALK_MPS : 0,
      courseDeg: Number(((course + st.turn + 360) % 360).toFixed(2)),
    });
  }
  return { totalM: total, fixes };
}

/** "lat,lon" lines for simctl, without consecutive duplicates. */
export function toWaypoints(fixes) {
  const out = [];
  let prev = "";
  for (const f of fixes) {
    const line = `${f.lat},${f.lon}`;
    if (line !== prev) out.push(line);
    prev = line;
  }
  return out.join("\n") + "\n";
}

function parseArgs(argv) {
  const a = { trip: path.join(here, "reference_trip.json"), out: null, seed: 20261212 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--detour") a.detour = true;
    else if (k === "--doubleback") a.doubleback = true;
    else if (k === "--trip") a.trip = argv[++i];
    else if (k === "--out") a.out = argv[++i];
    else if (k === "--seed") a.seed = Number(argv[++i]);
    else if (k === "--waypoints") a.waypoints = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  if (a.detour && a.doubleback) throw new Error("choose --detour or --doubleback, not both");
  if (!a.out) {
    const suffix = a.detour ? "_detour" : a.doubleback ? "_doubleback" : "";
    a.out = path.join(here, `reference_track${suffix}.json`);
  }
  return a;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  const trip = JSON.parse(fs.readFileSync(args.trip, "utf8"));
  const { totalM, fixes } = makeTrack(trip.route.coords, args.seed, {
    detour: args.detour,
    doubleback: args.doubleback,
    beacons: trip.tune?.result?.beacons,
  });
  fs.writeFileSync(args.out, JSON.stringify(fixes));
  if (args.waypoints) fs.writeFileSync(args.waypoints, toWaypoints(fixes));
  console.log(`route ${totalM.toFixed(0)} m, ${fixes.length} fixes, seed ${args.seed} -> ${args.out}`);
}
