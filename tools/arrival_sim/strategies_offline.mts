/**
 * Offline strategy runner (plan.md CP3; a first slice of T4.2).
 *
 * Why: before any GPS strategy (app/src/lib/gpsStrategy.ts) is allowed to
 * steer the audio and turn cues (T2.2), run every one of them over walks
 * we already have and over realistic simulated walks, and look for the
 * ways they could go wrong: NaN, positions jumping off the map, being
 * worse than raw GPS, or running behind the walker (a late bias makes
 * turn cues fire past the corner).
 *
 * Inputs:
 *   1. Simulator recordings from CP2 (tools/regression/runs/<name>/
 *      PharosTestLogs/<sid>/gps.jsonl + analysis.jsonl). The Simulator
 *      replays the track exactly, so raw = truth here: any distance a
 *      strategy keeps from raw is its own lag/bias. snap-blend is also
 *      checked against the position the app logged (`eff`) fix by fix.
 *   2. Walks simulated with arrival_sim's calibrated GPS error model
 *      (sim_core.mts simulateWalk with the fountain-test calibration from
 *      out/fountains.json: correlated error, accuracy wander, spikes) over
 *      the same route, Prospect Park and Central Park accuracy levels,
 *      with a pedometer that reads 6 % long. Truth is known exactly.
 *
 * For each (input, strategy): mean / median / p95 error to the truth (ft),
 * mean signed along-route error (negative = behind the walker = lag), the
 * error at each corner (turn beacon) and at each Mark corner tap, and
 * sanity counts (non-finite outputs, jumps > JUMP_LIMIT_FT between
 * consecutive outputs, outputs > FAR_LIMIT_FT from raw).
 *
 * Output: out/strategies_offline.json (all numbers) and
 * out/strategies_<input>.geojson (route, raw fixes, one LineString per
 * strategy, truth taps) for geojson.io. A table is printed.
 *
 * Usage: node tools/arrival_sim/strategies_offline.mts [--seeds N]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beaconAlongsFt, cumulativePolylineLengthsFt, pointAtAlongFt, projectPointOntoPolylineFt } from "../../app/src/lib/crossings.ts";
import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";
import {
  STRATEGIES, STRATEGY_ORDER, type GpsStrategy, type StrategyFix, type StrategyId,
} from "../../app/src/lib/gpsStrategy.ts";
import { DEFAULT_GPS, FT_PER_M, Rng, simulateWalk, type GpsModel } from "./sim_core.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runsDir = path.join(here, "../regression/runs");
const outDir = path.join(here, "out");
const argv = process.argv.slice(2);
const SEEDS = Number(argv[argv.indexOf("--seeds") + 1]) || 20;
export const JUMP_LIMIT_FT = 300;
export const FAR_LIMIT_FT = 500;

interface Sample {
  t: number;
  fix: StrategyFix;
  truth: LonLat | null;
  stepsFt: number | null;
  appEff?: LonLat | null;
}
interface Input {
  name: string;
  kind: "sim-recording" | "synthetic";
  route: LonLat[];
  corners: LonLat[];          // turn beacons
  samples: Sample[];
  taps: { t: number; nearest: LonLat }[];
}

// ---------------------------------------------------------------- inputs

const jsonl = (p: string) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function loadRecording(run: string): Input | null {
  const root = path.join(runsDir, run, "PharosTestLogs");
  if (!fs.existsSync(root)) return null;
  const sid = fs.readdirSync(root).find((d) => !d.startsWith("_"));
  if (!sid) return null;
  const gps = jsonl(path.join(root, sid, "gps.jsonl"));
  const an = jsonl(path.join(root, sid, "analysis.jsonl"));
  const meta = an[0];
  const route: LonLat[] = meta.trip.route.coords;
  const beacons: LonLat[] = meta.trip.tune.result.beacons;
  const turns: ({ kind: string } | null)[] = meta.derived?.beaconTurns ?? [];
  const corners = beacons.filter((_, i) => turns[i] && turns[i]!.kind !== "straight");
  const effBySeq = new Map<number, LonLat | null>();
  for (const r of an) if (r.k === "fix" && r.seq != null) effBySeq.set(r.seq, r.eff ?? null);
  const samples: Sample[] = gps.map((g) => ({
    t: g.t,
    fix: { position: [g.lon, g.lat], accuracyM: g.hAcc >= 0 ? g.hAcc : Infinity, timestamp: g.t },
    truth: [g.lon, g.lat] as LonLat, // the Simulator replays the track exactly
    stepsFt: null,
    appEff: effBySeq.get(g.seq),
  }));
  const taps = an.filter((r) => r.k === "truth" && !r.undone && r.nearestIdx != null)
    .map((r) => ({ t: r.t, nearest: beacons[r.nearestIdx] }));
  return { name: run, kind: "sim-recording", route, corners, samples, taps };
}

function calibrated(accM: number): GpsModel {
  const f = JSON.parse(fs.readFileSync(path.join(here, "out/fountains.json"), "utf8"));
  const b = f.calibration.best;
  return { ...DEFAULT_GPS, errScale: b.errScale, errTauS: b.errTauS, lagS: b.lagS, accMedM: accM };
}

function synthetic(name: string, route: LonLat[], corners: LonLat[], gps: GpsModel, seed: number): Input {
  const walk = simulateWalk(route, gps, new Rng(seed), { dwellS: 5 });
  const t0 = 1_800_000_000_000;
  const samples: Sample[] = walk.fixes.map((f) => {
    const tr = walk.truthAt(f.t);
    return {
      t: t0 + f.t * 1000,
      fix: { position: f.pos, accuracyM: f.accM, timestamp: t0 + f.t * 1000 },
      truth: tr.pos,
      stepsFt: tr.s * 1.06, // pedometer 6 % long
    };
  });
  return { name, kind: "synthetic", route, corners, samples, taps: [] };
}

// ---------------------------------------------------------------- run

interface Result {
  n: number; meanFt: number; medianFt: number; p95Ft: number;
  alongBiasFt: number; cornerFt: number | null; tapFt: number | null;
  nonFinite: number; jumps: number; far: number;
  appMismatch?: number; maxStepFt: number;
}

function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

/** Strategy ids plus avg-n window variants ("avg-n:3"), for tuning. */
const VARIANTS: string[] = [...STRATEGY_ORDER, "avg-n:3", "avg-n:8"];

function runOne(input: Input, variant: string): { r: Result; track: LonLat[] } {
  const [base, n] = variant.split(":") as [StrategyId, string | undefined];
  const id = base;
  const strat: GpsStrategy = STRATEGIES[base](n ? { avgN: Number(n) } : undefined);
  const cum = cumulativePolylineLengthsFt(input.route);
  let prior: number | null = null;
  let last: LonLat | null = null;
  const errs: number[] = [], along: number[] = [], track: LonLat[] = [];
  let nonFinite = 0, jumps = 0, far = 0, mismatch = 0, maxStep = 0;
  const outAt: { t: number; pos: LonLat }[] = [];
  for (const s of input.samples) {
    const rawProj = projectPointOntoPolylineFt(s.fix.position, input.route, cum, prior);
    const out = strat.process(s.fix, {
      route: input.route, cumFt: cum, priorAlongFt: prior, nowMs: s.t,
      stepsAlongFt: s.stepsFt, snapToRoute: true, rawProj,
    });
    if (rawProj.offRouteFt <= 75) prior = rawProj.distanceAlongRouteFt;
    const p = out.pos;
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) { nonFinite++; continue; }
    if (last) {
      const step = haversineFt(last, p);
      maxStep = Math.max(maxStep, step);
      if (step > JUMP_LIMIT_FT) jumps++;
    }
    if (haversineFt(p, s.fix.position) > FAR_LIMIT_FT) far++;
    last = p;
    track.push(p);
    outAt.push({ t: s.t, pos: p });
    if (id === "snap-blend" && s.appEff !== undefined && s.appEff !== null) {
      if (p[0] !== s.appEff[0] || p[1] !== s.appEff[1]) mismatch++;
    }
    if (s.truth) {
      errs.push(haversineFt(p, s.truth));
      const a = projectPointOntoPolylineFt(p, input.route, cum, null).distanceAlongRouteFt;
      const b = projectPointOntoPolylineFt(s.truth, input.route, cum, null).distanceAlongRouteFt;
      along.push(a - b);
    }
  }
  // Error when the walker is AT each corner: the output whose truth is
  // nearest that corner.
  const cornerErrs: number[] = [];
  for (const c of input.corners) {
    let best = Infinity, at = -1;
    input.samples.forEach((s, i) => {
      if (!s.truth) return;
      const d = haversineFt(s.truth, c);
      if (d < best) { best = d; at = i; }
    });
    if (at >= 0 && best < 30 && track[at]) cornerErrs.push(haversineFt(track[at], c));
  }
  // Error at each Mark corner tap: the output at the tap time vs the corner.
  const tapErrs = input.taps.map((tap) => {
    let bestI = 0;
    outAt.forEach((o, i) => { if (Math.abs(o.t - tap.t) < Math.abs(outAt[bestI].t - tap.t)) bestI = i; });
    return haversineFt(outAt[bestI].pos, tap.nearest);
  });
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  return {
    r: {
      n: input.samples.length, meanFt: mean(errs), medianFt: quantile(errs, 0.5), p95Ft: quantile(errs, 0.95),
      alongBiasFt: mean(along.slice(5)), cornerFt: cornerErrs.length ? mean(cornerErrs) : null,
      tapFt: tapErrs.length ? mean(tapErrs) : null, nonFinite, jumps, far, maxStepFt: maxStep,
      ...(id === "snap-blend" && input.kind === "sim-recording" ? { appMismatch: mismatch } : {}),
    },
    track,
  };
}

function geojson(input: Input, tracks: Record<string, LonLat[]>) {
  const feats: unknown[] = [
    { type: "Feature", properties: { name: "route", stroke: "#888" }, geometry: { type: "LineString", coordinates: input.route } },
    ...input.samples.map((s, i) => ({ type: "Feature", properties: { name: "raw", i, acc: s.fix.accuracyM, "marker-size": "small" }, geometry: { type: "Point", coordinates: s.fix.position } })),
    ...input.taps.map((t) => ({ type: "Feature", properties: { name: "truth tap", "marker-color": "#d00" }, geometry: { type: "Point", coordinates: t.nearest } })),
  ];
  for (const [id, tr] of Object.entries(tracks)) {
    feats.push({ type: "Feature", properties: { name: id }, geometry: { type: "LineString", coordinates: tr } });
  }
  return { type: "FeatureCollection", features: feats };
}

// ---------------------------------------------------------------- main

const recordings = ["cp2_main", "cp2_detour", "cp2_preset", "cp2_off_mid", "t19_sim"]
  .map(loadRecording).filter((x): x is Input => x != null);
if (!recordings.length) throw new Error("no CP2 recordings found under tools/regression/runs");
const ref = recordings[0];
const inputs: Input[] = [...recordings];
for (const [park, acc] of [["prospect", 4], ["central", 7]] as const) {
  for (let s = 1; s <= SEEDS; s++) inputs.push(synthetic(`synthetic_${park}_${s}`, ref.route, ref.corners, calibrated(acc), 1000 + s));
}

fs.mkdirSync(outDir, { recursive: true });
const all: Record<string, Record<string, Result>> = {};
let bad = 0;
for (const input of inputs) {
  all[input.name] = {};
  const tracks: Record<string, LonLat[]> = {};
  for (const id of VARIANTS) {
    const { r, track } = runOne(input, id);
    all[input.name][id] = r;
    tracks[id] = track;
    if (r.nonFinite || r.jumps || r.far || (r.appMismatch ?? 0)) bad++;
  }
  if (input.kind === "sim-recording" || input.name.endsWith("_1")) {
    fs.writeFileSync(path.join(outDir, `strategies_${input.name}.geojson`), JSON.stringify(geojson(input, tracks)));
  }
}

// Aggregate the synthetic seeds per park.
const agg = (prefix: string) => Object.fromEntries(VARIANTS.map((id) => {
  const rs = Object.entries(all).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v[id]);
  const m = (f: (r: Result) => number | null) => {
    const xs = rs.map(f).filter((x): x is number => x != null && Number.isFinite(x));
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };
  return [id, { meanFt: m((r) => r.meanFt), p95Ft: m((r) => r.p95Ft), alongBiasFt: m((r) => r.alongBiasFt), cornerFt: m((r) => r.cornerFt) }];
}));
const summary = { prospect: agg("synthetic_prospect_"), central: agg("synthetic_central_") };
fs.writeFileSync(path.join(outDir, "strategies_offline.json"), JSON.stringify({ seeds: SEEDS, summary, runs: all }, null, 1));

const f1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "  -  " : x.toFixed(1).padStart(6));
console.log("\nSimulator recordings (raw = truth: error = the strategy's own lag/bias)");
console.log("input        strategy     mean    p95  along   tap  maxStep  sanity");
for (const rec of recordings) for (const id of STRATEGY_ORDER) {
  const r = all[rec.name][id];
  console.log(`${rec.name.padEnd(12)} ${id.padEnd(11)} ${f1(r.meanFt)} ${f1(r.p95Ft)} ${f1(r.alongBiasFt)} ${f1(r.tapFt)} ${f1(r.maxStepFt)}  ` +
    `${r.nonFinite}/${r.jumps}/${r.far}${r.appMismatch != null ? ` app-mismatch ${r.appMismatch}` : ""}`);
}
for (const park of ["prospect", "central"] as const) {
  console.log(`\nCalibrated GPS model, ${park} accuracy, ${SEEDS} walks (mean over walks)`);
  console.log("strategy     mean    p95  along  corner");
  for (const id of VARIANTS) {
    const s = summary[park][id];
    console.log(`${id.padEnd(11)} ${f1(s.meanFt)} ${f1(s.p95Ft)} ${f1(s.alongBiasFt)} ${f1(s.cornerFt)}`);
  }
}
console.log(`\nsanity failures (non-finite / jumps > ${JUMP_LIMIT_FT} ft / > ${FAR_LIMIT_FT} ft from raw / app mismatch): ${bad}`);
console.log(`wrote ${path.relative(process.cwd(), outDir)}/strategies_offline.json and strategies_*.geojson`);
process.exit(bad ? 1 : 0);
