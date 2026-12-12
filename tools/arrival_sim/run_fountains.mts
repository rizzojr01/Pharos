/**
 * Fountain-test replay: calibrate the GPS model so TODAY's Pharos final-arrival
 * rule and the Soundscape model reproduce the December field result, then run
 * the proposed final-arrival rules on the same simulated walks.
 *
 * Usage: node tools/arrival_sim/run_fountains.mts [--quick]
 * Output: tools/arrival_sim/out/fountains.json
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";
import {
  DEFAULT_GPS, PharosNav, Rng, planBeacons, simulateWalk, soundscapeArrival, trimToLast,
  type GpsModel, type NavConfig, type Plan, type Walk,
} from "./sim_core.mts";

const here = dirname(fileURLToPath(import.meta.url));
const quick = process.argv.includes("--quick");
const REACTION_S = 1;

interface FRoute {
  id: string; park: string; type: string; lon: number; lat: number;
  pharosFt: number; soundscapeFt: number; coords: LonLat[]; routeEndGapFt: number;
}
const routes: FRoute[] = JSON.parse(await readFile(join(here, "data/fountain_routes.json"), "utf8"));
const plans = routes.map((r) => {
  const route = trimToLast(r.coords, 700);
  const dest: LonLat = [r.lon, r.lat];
  return { r, plan: { route, destination: dest, beacons: planBeacons(route) } as Plan };
});

export const CURRENT: NavConfig = {
  id: "current", label: "Today: 1.5x accuracy circle (15-50 ft) at the route end",
  radius: "adaptive", fixedRadiusFt: 25, intermediate: "along", final: "circle",
  destLeg: false, smoothing: "none", innerAlongFt: 10,
};
const VARIANTS: NavConfig[] = [
  CURRENT,
  { ...CURRENT, id: "fixed25", label: "Fixed 25 ft circle at the route end (Soundscape radius)", radius: "fixed" },
  { ...CURRENT, id: "along", label: "Along-route final (10 ft, 2 fixes), beacon at route end", final: "along" },
  { ...CURRENT, id: "along_leg", label: "Along-route final + last leg to the destination", final: "along", destLeg: true },
  { ...CURRENT, id: "along_leg15", label: "Along-route final + last leg, 15 ft lead", final: "along", destLeg: true, innerAlongFt: 15 },
  { ...CURRENT, id: "along_leg_sma", label: "+ 3-sample moving average", final: "along", destLeg: true, smoothing: "sma3" },
  { ...CURRENT, id: "along_leg_wsma", label: "+ 3-sample accuracy-weighted average", final: "along", destLeg: true, smoothing: "wsma3" },
  { ...CURRENT, id: "along_leg15_wsma", label: "Last leg, 15 ft lead + weighted average", final: "along", destLeg: true, smoothing: "wsma3", innerAlongFt: 15 },
  { ...CURRENT, id: "proposed", label: "Proposed: last leg, 15 ft lead, weighted average, 10 ft safety-net circle", final: "along", destLeg: true, smoothing: "wsma3", finalInnerAlongFt: 15, finalBackupCircleFt: 10 },
  { ...CURRENT, id: "proposed_gate", label: "Proposed + spike gate (route position cannot move faster than 10 ft/s + accuracy)", final: "along", destLeg: true, smoothing: "wsma3", finalInnerAlongFt: 15, finalBackupCircleFt: 10, jumpGateFtPerS: 10 },
  { ...CURRENT, id: "two_stage", label: "Two-stage: heads-up 20 ft, confirm 5 ft (leg + weighted avg)", final: "along", destLeg: true, smoothing: "wsma3", innerAlongFt: 5, headsUpFt: 20 },
];

function errAt(walk: Walk, tFire: number | null, dest: LonLat): number | null {
  if (tFire == null) return null;
  return haversineFt(walk.truthAt(tFire + REACTION_S).pos, dest);
}
/** Signed: + = stopped short of the destination along the walked path. */
function shortAt(walk: Walk, tFire: number | null, destS: number): number | null {
  if (tFire == null) return null;
  return destS - walk.truthAt(tFire + REACTION_S).s;
}

/** The walker follows the route, then heads to the destination; if no
 *  "arrived" comes they keep walking the same way (a beacon-follower does
 *  not know the fountain is there), so late arrivals cost overshoot. */
function walkPathFor(plan: Plan): { coords: LonLat[]; destS: number } {
  const r = plan.route, d = plan.destination;
  const end = r[r.length - 1];
  let from = haversineFt(end, d) > 5 ? end : r[r.length - 2];
  const len = haversineFt(from, d) || 1;
  const k = 80 / len;
  const beyond: LonLat = [d[0] + (d[0] - from[0]) * k, d[1] + (d[1] - from[1]) * k];
  const coords = [...r, d];
  let destS = 0;
  for (let i = 1; i < coords.length; i++) destS += haversineFt(coords[i - 1], coords[i]);
  return { coords: [...coords, beyond], destS };
}

interface Trial { fid: string; park: string; v: Record<string, number | null>; short: Record<string, number | null>; ss: number | null; seed: number }

function runAll(gpsFor: (park: string) => GpsModel, n: number, cfgs: NavConfig[], seed0 = 1): Trial[] {
  const out: Trial[] = [];
  for (const [fi, { r, plan }] of plans.entries()) {
    const { coords: walkPath, destS } = walkPathFor(plan);
    for (let k = 0; k < n; k++) {
      const seed = seed0 * 1_000_003 + fi * 10_007 + k;
      const walk = simulateWalk(walkPath, gpsFor(r.park), new Rng(seed), { dwellS: 10 });
      const v: Trial["v"] = {}, short: Trial["short"] = {};
      for (const cfg of cfgs) {
        const nav = new PharosNav(plan, cfg);
        for (const f of walk.fixes) { nav.update(f); if (nav.arrived) break; }
        v[cfg.id] = errAt(walk, nav.arrivedAt, plan.destination);
        short[cfg.id] = shortAt(walk, nav.arrivedAt, destS);
      }
      const ss = errAt(walk, soundscapeArrival(walk.fixes, plan.destination), plan.destination);
      out.push({ fid: r.id, park: r.park, v, short, ss, seed });
    }
  }
  return out;
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a: number[]) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// Field targets (December fountain test).
const FIELD = {
  pharos: { all: [28.0, 12.3], central_park: [31.3, 14.2], prospect_park: [24.6, 9.5] },
  soundscape: { all: [16.3, 7.3], central_park: [18.1, 7.4], prospect_park: [14.4, 7.0] },
};

function stats(trials: Trial[], get: (t: Trial) => number | null) {
  const vals = trials.map(get);
  const ok = vals.filter((x): x is number => x != null);
  return { n: vals.length, misses: vals.length - ok.length, mean: mean(ok), sd: sd(ok), median: pct(ok, 0.5), p90: pct(ok, 0.9),
    within10: ok.filter((x) => x <= 10).length / vals.length, within25: ok.filter((x) => x <= 25).length / vals.length };
}

function loss(trials: Trial[]): number {
  let L = 0;
  for (const park of ["central_park", "prospect_park"] as const) {
    const tp = trials.filter((t) => t.park === park);
    const p = stats(tp, (t) => t.v.current), s = stats(tp, (t) => t.ss);
    L += (p.mean - FIELD.pharos[park][0]) ** 2 + (s.mean - FIELD.soundscape[park][0]) ** 2;
    L += 0.25 * ((p.sd - FIELD.pharos[park][1]) ** 2 + (s.sd - FIELD.soundscape[park][1]) ** 2);
    L += 400 * (p.misses + s.misses) / tp.length;
  }
  return L;
}

// ---- 1. calibration grid (shared error model, accuracy level per park) ----
const grid = {
  accCP: quick ? [8, 12] : [5, 7, 9, 12, 15],
  accPP: quick ? [6, 9] : [4, 6, 8, 10, 13],
  errScale: quick ? [0.6, 1.0] : [0.4, 0.6, 0.8, 1.0, 1.3],
  errTauS: quick ? [10] : [3, 10, 30],
  lagS: quick ? [1] : [0, 1, 2],
};
const N_CAL = quick ? 6 : 12;
const results: { p: Record<string, number>; L: number }[] = [];
const t0 = Date.now();
// Parks are independent given the shared params: fit each park's accuracy
// separately per shared setting (cheaper than the full cross product).
for (const errScale of grid.errScale) for (const errTauS of grid.errTauS) for (const lagS of grid.lagS) {
  const shared = { ...DEFAULT_GPS, errScale, errTauS, lagS };
  let best: { p: Record<string, number>; L: number } | null = null;
  const perPark: Record<string, { acc: number; trials: Trial[] }[]> = { central_park: [], prospect_park: [] };
  for (const acc of grid.accCP) perPark.central_park.push({ acc, trials: runAll(() => ({ ...shared, accMedM: acc }), N_CAL, [CURRENT]).filter((t) => t.park === "central_park") });
  for (const acc of grid.accPP) perPark.prospect_park.push({ acc, trials: runAll(() => ({ ...shared, accMedM: acc }), N_CAL, [CURRENT]).filter((t) => t.park === "prospect_park") });
  for (const a of perPark.central_park) for (const b of perPark.prospect_park) {
    const L = loss([...a.trials, ...b.trials]);
    if (!best || L < best.L) best = { p: { accCP: a.acc, accPP: b.acc, errScale, errTauS, lagS }, L };
  }
  results.push(best!);
}
results.sort((a, b) => a.L - b.L);
console.log(`calibration: ${results.length} shared settings in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
for (const r of results.slice(0, 8)) console.log(JSON.stringify(r.p), r.L.toFixed(1));
const bestP = results[0].p;
const gpsFor = (park: string): GpsModel => ({
  ...DEFAULT_GPS, errScale: bestP.errScale, errTauS: bestP.errTauS, lagS: bestP.lagS,
  accMedM: park === "central_park" ? bestP.accCP : bestP.accPP,
});

// ---- 2. variants on the calibrated model, more runs ----
const N = quick ? 20 : 100;
const trials = runAll(gpsFor, N, VARIANTS, 7);
const summary: Record<string, unknown> = {};
const row = (name: string, get: (t: Trial) => number | null) => {
  const all = stats(trials, get);
  const cp = stats(trials.filter((t) => t.park === "central_park"), get);
  const pp = stats(trials.filter((t) => t.park === "prospect_park"), get);
  summary[name] = { all, cp, pp };
  console.log(`${name.padEnd(16)} mean ${all.mean.toFixed(1).padStart(5)}  sd ${all.sd.toFixed(1).padStart(5)}  med ${all.median.toFixed(1).padStart(5)}  p90 ${all.p90.toFixed(1).padStart(5)}  <=10 ${(100 * all.within10).toFixed(0).padStart(3)}%  <=25 ${(100 * all.within25).toFixed(0).padStart(3)}%  miss ${all.misses}  | CP ${cp.mean.toFixed(1)} PP ${pp.mean.toFixed(1)}`);
};
console.log(`\nvariants (${N} walks x 30 fountains)`);
row("soundscape", (t) => t.ss);
for (const c of VARIANTS) row(c.id, (t) => t.v[c.id]);

// Signed (short of / past the destination) for each variant.
const signed: Record<string, { meanShort: number; p10: number; p90: number }> = {};
for (const c of VARIANTS) {
  const s = trials.map((t) => t.short[c.id]).filter((x): x is number => x != null);
  signed[c.id] = { meanShort: mean(s), p10: pct(s, 0.1), p90: pct(s, 0.9) };
}

for (const c of VARIANTS) console.log(`${c.id.padEnd(18)} signed: mean short ${signed[c.id].meanShort.toFixed(1)} ft (+ = before the destination), p10 ${signed[c.id].p10.toFixed(1)}, p90 ${signed[c.id].p90.toFixed(1)}`);

// Per-fountain: simulated mean under today's rule vs the single field trial.
const perFountain = plans.map(({ r }) => {
  const ts = trials.filter((t) => t.fid === r.id);
  const m = (id: string) => { const v = ts.map((t) => t.v[id]).filter((x): x is number => x != null); return v.length ? mean(v) : null; };
  const ssv = ts.map((t) => t.ss).filter((x): x is number => x != null);
  return {
    id: r.id, park: r.park, routeEndGapFt: +r.routeEndGapFt.toFixed(1), fieldPharos: r.pharosFt, fieldSoundscape: r.soundscapeFt,
    simSoundscape: +mean(ssv).toFixed(1),
    sim: Object.fromEntries(VARIANTS.map((c) => [c.id, m(c.id) == null ? null : +m(c.id)!.toFixed(1)])),
  };
});
const corr = (a: number[], b: number[]) => { const ma = mean(a), mb = mean(b); let n = 0, da = 0, db = 0; for (let i = 0; i < a.length; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; } return n / Math.sqrt(da * db); };
const rCur = corr(perFountain.map((f) => f.sim.current!), perFountain.map((f) => f.fieldPharos));
console.log(`\nper-fountain correlation, simulated vs field (today's rule): r = ${rCur.toFixed(2)}`);

// Histograms for the report.
const hist = (vals: (number | null)[]) => { const h = new Array(13).fill(0); for (const v of vals) if (v != null) h[Math.min(12, Math.floor(v / 5))]++; return h; };
const hists = Object.fromEntries([["soundscape", hist(trials.map((t) => t.ss))], ...VARIANTS.map((c) => [c.id, hist(trials.map((t) => t.v[c.id]))])]);
const fieldHist = { pharos: hist(routes.map((r) => r.pharosFt)), soundscape: hist(routes.map((r) => r.soundscapeFt)) };

// ---- 3. sensitivity: do the conclusions survive other good calibrations? ----
const sensitivity = [];
for (const cand of results.slice(0, quick ? 1 : 6)) {
  const p = cand.p;
  const g = (park: string): GpsModel => ({ ...DEFAULT_GPS, errScale: p.errScale, errTauS: p.errTauS, lagS: p.lagS, accMedM: park === "central_park" ? p.accCP : p.accPP });
  const ts = runAll(g, quick ? 10 : 40, VARIANTS, 11);
  const means: Record<string, number> = { soundscape: +stats(ts, (t) => t.ss).mean.toFixed(1) };
  for (const c of VARIANTS) means[c.id] = +stats(ts, (t) => t.v[c.id]).mean.toFixed(1);
  sensitivity.push({ params: p, loss: +cand.L.toFixed(1), means });
  console.log("sens", JSON.stringify(p), JSON.stringify(means));
}

await mkdir(join(here, "out"), { recursive: true });
await writeFile(join(here, "out/fountains.json"), JSON.stringify({
  calibration: { best: bestP, top: results.slice(0, 10), grid, nPerFountain: N_CAL, field: FIELD },
  variants: VARIANTS.map(({ id, label }) => ({ id, label })),
  summary, signed, perFountain, sensitivity, corrCurrent: rCur, hists, fieldHist, nWalks: N,
}, null, 1));
