/**
 * Deterministic GPS track for the flag-off regression walk.
 *
 * Why: every test-mode checkpoint must prove that, with the test flag OFF,
 * the app still speaks the same cues at the same beacons. That needs a walk
 * that is identical on every run, so the track is generated from a fixed
 * seed rather than recorded: it walks reference_trip.json's route at 1.4 m/s,
 * one fix per second, with correlated (AR(1)) GPS noise of the kind seen in
 * the field, so the arrival logic is exercised the way real GPS exercises it.
 *
 * Usage: node tools/regression/make_track.mjs [trip.json] [out.json] [seed]
 * Output: [{ lon, lat, accuracyM, speedMps, courseDeg }] -- one per second.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tripPath = process.argv[2] ?? path.join(here, "reference_trip.json");
const outPath = process.argv[3] ?? path.join(here, "reference_track.json");
const seed = Number(process.argv[4] ?? 20261212);

export const WALK_MPS = 1.4;
export const NOISE_SIGMA_M = 3.0;
export const NOISE_AR = 0.9;
export const ACCURACY_M = 6.0;
export const STAND_START_S = 5;
export const STAND_END_S = 15;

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

export function makeTrack(coords, seedValue) {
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

  const innov = Math.sqrt(1 - NOISE_AR * NOISE_AR) * NOISE_SIGMA_M;
  let ex = gauss() * NOISE_SIGMA_M;
  let ny = gauss() * NOISE_SIGMA_M;
  const fixes = [];
  const walkS = Math.ceil(total / WALK_MPS);
  const steps = STAND_START_S + walkS + STAND_END_S;
  for (let k = 0; k < steps; k++) {
    const moving = k >= STAND_START_S && k < STAND_START_S + walkS;
    const s = Math.min(total, Math.max(0, (k - STAND_START_S) * WALK_MPS));
    const { pos, course } = at(s);
    ex = NOISE_AR * ex + innov * gauss();
    ny = NOISE_AR * ny + innov * gauss();
    const lat = pos[1] + deg(ny / R);
    const lon = pos[0] + deg(ex / (R * Math.cos(rad(pos[1]))));
    fixes.push({
      lon: Number(lon.toFixed(8)),
      lat: Number(lat.toFixed(8)),
      accuracyM: ACCURACY_M,
      speedMps: moving ? WALK_MPS : 0,
      courseDeg: Number(course.toFixed(2)),
    });
  }
  return { totalM: total, fixes };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const trip = JSON.parse(fs.readFileSync(tripPath, "utf8"));
  const { totalM, fixes } = makeTrack(trip.route.coords, seed);
  fs.writeFileSync(outPath, JSON.stringify(fixes));
  console.log(`route ${totalM.toFixed(0)} m, ${fixes.length} fixes, seed ${seed} -> ${outPath}`);
}
