/**
 * Scripted "showcase" walk for the test-mode guide (docs, not a checkpoint).
 *
 * Why: the regression tracks use gentle, constant-accuracy noise so cues are
 * reproducible. That is too clean to show what test mode is for: every GPS
 * method draws the same line. This walk puts the hard cases of a real park
 * walk into one deterministic track, so the sample session shows every
 * feature and the methods visibly disagree:
 *   - accuracy that drifts between ~5 m (open lawn) and ~25 m (under trees),
 *     with position noise that grows with it;
 *   - three multipath jumps: 2-4 fixes thrown 25-40 m sideways while the
 *     phone still claims good accuracy (the case that fools raw GPS);
 *   - one 20 s dropout (no fixes; the next fix carries dtS = 21);
 *   - one wrong turn: 45 m off the route at about a fifth of the way, a pause,
 *     and back (off-route, re-route, back on route);
 *   - corner marks at the four sharpest turns, plus an accidental tap ~15 m
 *     before the second one that is undone, and a switch of GPS method halfway.
 * Everything is simulated; the guide labels it so.
 *
 * Output: a track for browser_walk.mjs ([{lon, lat, accuracyM, speedMps,
 * courseDeg, dtS?}]) and, on stdout, the --click arguments to pass with it.
 *
 * Usage: node tools/regression/make_sample_track.mjs
 *          [--trip sample_trip_route03.json] [--out sample_track.json] [--seed N]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const tripPath = path.resolve(here, opt("--trip", "sample_trip_route03.json"));
const outPath = path.resolve(here, opt("--out", "sample_track.json"));
const seed = Number(opt("--seed", "20261214"));

export const WALK_MPS = 1.4;
export const ACC_OPEN_M = 5;
export const ACC_TREES_M = 25;
export const WRONG_TURN_M = 45;
export const DROPOUT_S = 20;
export const SWITCH_TO = "along-1d";

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(seed);
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd());

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const distM = (a, b) => {
  const h = Math.sin(rad(b[1] - a[1]) / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const bearing = (a, b) => {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
    Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
};

const trip = JSON.parse(fs.readFileSync(tripPath, "utf8"));
const coords = trip.route.coords;
const beacons = trip.tune.result.beacons;
const cum = [0];
for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distM(coords[i - 1], coords[i]));
const total = cum[cum.length - 1];
const at = (s) => {
  s = Math.max(0, Math.min(total, s));
  let i = 1;
  while (i < coords.length - 1 && cum[i] < s) i++;
  const a = coords[i - 1], b = coords[i];
  const t = Math.min(1, Math.max(0, (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
  return { pos: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], course: bearing(a, b) };
};
const alongOf = (p) => {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    // project onto segment i (flat-earth is fine at this scale)
    const a = coords[i], b = coords[i + 1];
    const kx = Math.cos(rad(a[1])) * R * Math.PI / 180, ky = R * Math.PI / 180;
    const ax = 0, ay = 0, bx = (b[0] - a[0]) * kx, by = (b[1] - a[1]) * ky;
    const px = (p[0] - a[0]) * kx, py = (p[1] - a[1]) * ky;
    const L2 = bx * bx + by * by || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / L2));
    const d = Math.hypot(px - t * bx, py - t * by);
    if (d < bestD) { bestD = d; best = cum[i] + t * Math.sqrt(L2); }
  }
  return best;
};

// Turn beacons: the route's change of direction across each beacon.
const turns = beacons.map((b, idx) => {
  const s = alongOf(b);
  if (s < 20 || s > total - 20) return { idx, s, angle: 0 };
  const d = Math.abs(((at(s + 12).course - at(s - 12).course + 540) % 360) - 180);
  return { idx, s, angle: d };
}).filter((x) => x.angle >= 30).sort((a, b) => b.angle - a.angle);
const marks = [];
for (const t of turns) if (marks.every((m) => Math.abs(m.s - t.s) > 60)) marks.push(t);
marks.splice(4);
marks.sort((a, b) => a.s - b.s);

// Walk plan: one step per second {s, side, moving, dtS}.
const steps = [];
for (let k = 0; k < 5; k++) steps.push({ s: 0, side: 0, moving: false });
const wrongAt = total * 0.22;
const dropAt = total * 0.62;
let s = 0, wrongDone = false, dropDone = false;
while (s < total) {
  s = Math.min(total, s + WALK_MPS);
  steps.push({ s, side: 0, moving: true });
  if (!wrongDone && s >= wrongAt) {
    wrongDone = true;
    const n = Math.ceil(WRONG_TURN_M / WALK_MPS);
    for (let i = 1; i <= n; i++) steps.push({ s, side: Math.min(WRONG_TURN_M, i * WALK_MPS), moving: true, turn: 90 });
    for (let i = 0; i < 6; i++) steps.push({ s, side: WRONG_TURN_M, moving: false });
    for (let i = n - 1; i >= 0; i--) steps.push({ s, side: i * WALK_MPS, moving: true, turn: -90 });
  }
  if (!dropDone && s >= dropAt) {
    dropDone = true;
    s = Math.min(total, s + WALK_MPS * DROPOUT_S);
    steps.push({ s, side: 0, moving: true, dtS: DROPOUT_S + 1 });
  }
}
for (let k = 0; k < 15; k++) steps.push({ s: total, side: 0, moving: false });

// Tree cover: smooth accuracy profile along the route (three wooded stretches).
const woods = [[0.12, 0.22], [0.45, 0.58], [0.78, 0.88]];
const cover = (s) => {
  const f = s / total;
  let c = 0;
  for (const [a, b] of woods) {
    const edge = 0.025;
    if (f > a - edge && f < b + edge) c = Math.max(c, Math.min(1, (f - (a - edge)) / edge, ((b + edge) - f) / edge));
  }
  return Math.max(0, Math.min(1, c));
};
// Multipath jumps: [fraction along, fixes, metres sideways].
const jumps = [[0.17, 3, 32], [0.51, 4, 38], [0.84, 2, 26]];

let ex = 0, ny = 0;
const fixes = [];
const jumpLeft = new Map();
for (const st of steps) {
  const { pos, course } = at(st.s);
  const c = cover(st.s);
  const acc = ACC_OPEN_M + (ACC_TREES_M - ACC_OPEN_M) * c + Math.abs(gauss()) * 1.5;
  const sigma = 2 + 6 * c;
  ex = 0.9 * ex + Math.sqrt(1 - 0.81) * sigma * gauss();
  ny = 0.9 * ny + Math.sqrt(1 - 0.81) * sigma * gauss();
  let side = st.side;
  for (const [f, n, m] of jumps) {
    const key = f;
    if (!jumpLeft.has(key) && st.moving && st.s >= total * f) jumpLeft.set(key, n);
    const left = jumpLeft.get(key);
    if (left > 0) { side += m * (0.8 + 0.4 * rnd()); jumpLeft.set(key, left - 1); }
  }
  const nb = rad(course + 90);
  const lat = pos[1] + deg((ny + side * Math.cos(nb)) / R);
  const lon = pos[0] + deg((ex + side * Math.sin(nb)) / (R * Math.cos(rad(pos[1]))));
  const fx = {
    lon: Number(lon.toFixed(8)), lat: Number(lat.toFixed(8)),
    // multipath: the phone still claims its usual accuracy
    accuracyM: Number(acc.toFixed(1)),
    speedMps: st.moving ? WALK_MPS : 0,
    courseDeg: Number(((course + (st.turn ?? 0) + 360) % 360).toFixed(2)),
  };
  if (st.dtS) fx.dtS = st.dtS;
  fx._s = st.s; fx._side = st.side;
  fixes.push(fx);
}

// Clicks: mark each turn as the walker (true position) reaches it.
const clicks = [];
const fixAt = (sTarget) => fixes.findIndex((f) => f._side === 0 && f._s >= sTarget);
marks.forEach((m, i) => {
  const k = fixAt(m.s);
  // The second corner: an accidental tap ~15 m early, undone, then the real one.
  if (i === 1) { clicks.push(`${k - 11}:Mark corner`); clicks.push(`${k - 8}:Undo mark`); }
  clicks.push(`${k}:Mark corner`);
});
clicks.push(`${fixAt(total * 0.5)}:select:GPS solution=${SWITCH_TO}`);
const truth = fixes.map((f) => ({ s: f._s, side: f._side }));
for (const f of fixes) { delete f._s; delete f._side; }
fs.writeFileSync(outPath, JSON.stringify(fixes));
fs.writeFileSync(outPath.replace(/\.json$/, ".truth.json"), JSON.stringify({ totalM: total, marks, truth }));
// waypoints for the Simulator screenshot walk (accuracy/dropout not carried)
fs.writeFileSync(outPath.replace(/\.json$/, ".waypoints"),
  fixes.map((f) => `${f.lat},${f.lon}`).filter((l, i, a) => l !== a[i - 1]).join("\n") + "\n");
console.error(`route ${total.toFixed(0)} m, ${fixes.length} fixes (~${(fixes.length / 60).toFixed(1)} min), ` +
  `turn marks at beacons ${marks.map((m) => `${m.idx} (${m.angle.toFixed(0)}°)`).join(", ")}`);
console.log(clicks.map((c) => `--click '${c}'`).join(" "));
