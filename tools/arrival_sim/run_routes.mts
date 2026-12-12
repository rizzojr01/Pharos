/**
 * Turn-beacon timing on the October field-test routes, plus recorded
 * "journeys" (every cue, the rule that fired it, and the truth) for the
 * report's good/poor examples.
 *
 * Routes: app/public/presets/routes.json -- the exact polylines the testers
 * walked. Beacons: the app's tuneDP placement (without Overpass anchors).
 * GPS: the model calibrated by run_fountains.mts (Central Park / Prospect
 * Park accuracy levels).
 *
 * Usage: node tools/arrival_sim/run_routes.mts
 * Output: tools/arrival_sim/out/routes.json, out/journeys.json
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";
import {
  DEFAULT_GPS, PharosNav, Rng, planBeacons, simulateWalk, trimToLast,
  type GpsModel, type NavConfig, type Plan, type Walk,
} from "./sim_core.mts";

const here = dirname(fileURLToPath(import.meta.url));
const cal = JSON.parse(await readFile(join(here, "out/fountains.json"), "utf8")).calibration.best;
const gpsFor = (park: string): GpsModel => ({
  ...DEFAULT_GPS, errScale: cal.errScale, errTauS: cal.errTauS, lagS: cal.lagS,
  accMedM: park === "central_park" ? cal.accCP : cal.accPP,
});

const base: NavConfig = {
  id: "current", label: "", radius: "adaptive", fixedRadiusFt: 25, intermediate: "along",
  final: "circle", destLeg: false, smoothing: "none", innerAlongFt: 10,
};
const VARIANTS: NavConfig[] = [
  { ...base, id: "old_circle", label: "Pre-November / standard mode: circle at 1.5x accuracy", intermediate: "circle" },
  { ...base, id: "current", label: "Today (precise mode): along-route, 10 ft, 2 fixes; adaptive outer radius" },
  { ...base, id: "current_wsma", label: "Today + 3-sample weighted average", smoothing: "wsma3" },
  { ...base, id: "lead15", label: "Along-route, 15 ft lead", innerAlongFt: 15 },
  { ...base, id: "fixed25", label: "Along-route, fixed 25 ft outer radius", radius: "fixed", fixedRadiusFt: 25 },
  { ...base, id: "two_stage", label: "Two-stage: 20 ft heads-up, 5 ft confirm (fixed)", radius: "fixed", fixedRadiusFt: 20, innerAlongFt: 5 },
  { ...base, id: "two_stage_gap", label: "Two-stage, outer shrinks to half the beacon gap below 40 ft", radius: "gap", fixedRadiusFt: 20, innerAlongFt: 5 },
  { ...base, id: "proposed", label: "Proposed: turns as today + weighted average; final along-route with 15 ft lead", smoothing: "wsma3", finalInnerAlongFt: 15, finalBackupCircleFt: 10, final: "along", destLeg: true },
  { ...base, id: "proposed_gate", label: "Proposed + spike gate", smoothing: "wsma3", finalInnerAlongFt: 15, finalBackupCircleFt: 10, final: "along", destLeg: true, jumpGateFtPerS: 10 },
];

interface Preset { name: string; park: string; coords: LonLat[] }
const presets: Preset[] = (JSON.parse(await readFile(join(here, "../../app/public/presets/routes.json"), "utf8")).routes as Preset[]);

function overshootPath(coords: LonLat[], ft = 60): LonLat[] {
  const a = coords[coords.length - 2], b = coords[coords.length - 1];
  const len = haversineFt(a, b) || 1;
  const k = ft / len;
  return [...coords, [b[0] + (b[0] - a[0]) * k, b[1] + (b[1] - a[1]) * k]];
}

interface BeaconResult { idx: number; turn: string; errFt: number | null; how: "confirmed" | "collapsed" | "missed" | "never" }

function runOne(plan: Plan, walk: Walk, cfg: NavConfig) {
  const nav = new PharosNav(plan, cfg);
  for (const f of walk.fixes) { nav.update(f); if (nav.arrived) break; }
  const res: BeaconResult[] = [];
  const confirmedAt = new Map<number, number>();
  const missed = new Set<number>();
  for (const e of nav.events) {
    if (e.kind === "beacon") confirmedAt.set(e.beaconIdx, e.t);
    if (e.kind === "missed") missed.add(e.beaconIdx);
  }
  // Truth: where the walker really was (along the walked path) when the cue fired.
  for (let i = 1; i < nav.last; i++) {
    const t = confirmedAt.get(i);
    const turn = nav.turns[i];
    if (t != null) res.push({ idx: i, turn: turn.kind, errFt: walk.truthAt(t).s - nav.beaconAlong[i], how: "confirmed" });
    else if (missed.has(i)) res.push({ idx: i, turn: turn.kind, errFt: null, how: "missed" });
    else res.push({ idx: i, turn: turn.kind, errFt: null, how: nav.events.some((e) => e.kind === "beacon" && Number(e.values.landedOn) > i) ? "collapsed" : "never" });
  }
  const finalErr = nav.arrivedAt != null ? walk.truthAt(nav.arrivedAt + 1).s - nav.total : null;
  if (finalErr == null && cfg.id === "proposed" && process.env.DIAG) {
    const last = nav.trace[nav.trace.length - 1];
    console.log("final miss", plan.beacons.length, "idx", nav.beaconIdx, "last", nav.last, JSON.stringify(last), "tailGap", (nav.beaconAlong[nav.last] - nav.beaconAlong[nav.last - 1]).toFixed(1));
  }
  return { nav, res, finalErr };
}

const N = 40;
const perRoute: Record<string, Record<string, { turnAbs: number; turnSigned: number; nTurn: number; missRate: number; finalErr: number | null }>> = {};
const pooled: Record<string, { turn: number[]; straight: number[]; missed: number; total: number; turnTotal: number; turnMissed: number; final: number[]; finalMiss: number; early25: number }> = {};
for (const c of VARIANTS) pooled[c.id] = { turn: [], straight: [], missed: 0, total: 0, turnTotal: 0, turnMissed: 0, final: [], finalMiss: 0, early25: 0 };

const plans = presets.map((p) => ({ p, plan: { route: p.coords, destination: p.coords[p.coords.length - 1], beacons: planBeacons(p.coords) } as Plan }));
for (const [ri, { p, plan }] of plans.entries()) {
  perRoute[p.name] = {};
  const acc: Record<string, { abs: number[]; signed: number[]; miss: number; tot: number; fin: number[] }> = {};
  for (const c of VARIANTS) acc[c.id] = { abs: [], signed: [], miss: 0, tot: 0, fin: [] };
  for (let k = 0; k < N; k++) {
    const walk = simulateWalk(overshootPath(p.coords), gpsFor(p.park), new Rng(5_000_011 + ri * 7919 + k), { dwellS: 5 });
    for (const c of VARIANTS) {
      const { res, finalErr } = runOne(plan, walk, c);
      const P = pooled[c.id];
      for (const b of res) {
        P.total++;
        const isTurn = b.turn !== "straight";
        if (isTurn) P.turnTotal++;
        if (b.errFt != null) {
          (isTurn ? P.turn : P.straight).push(b.errFt);
          if (b.errFt < -25) P.early25++;
          if (isTurn) { acc[c.id].abs.push(Math.abs(b.errFt)); acc[c.id].signed.push(b.errFt); }
        } else if (b.how === "missed" || b.how === "never") {
          P.missed++;
          if (isTurn) { P.turnMissed++; acc[c.id].miss++; }
        }
        if (isTurn) acc[c.id].tot++;
      }
      if (finalErr != null) { P.final.push(finalErr); acc[c.id].fin.push(Math.abs(finalErr)); } else P.finalMiss++;
    }
  }
  for (const c of VARIANTS) {
    const a = acc[c.id];
    const m = (x: number[]) => x.length ? x.reduce((s, v) => s + v, 0) / x.length : NaN;
    perRoute[p.name][c.id] = { turnAbs: +m(a.abs).toFixed(1), turnSigned: +m(a.signed).toFixed(1), nTurn: a.tot / N, missRate: a.tot ? +(a.miss / a.tot).toFixed(3) : 0, finalErr: a.fin.length ? +m(a.fin).toFixed(1) : null };
  }
}

const q = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const summary: Record<string, unknown> = {};
console.log(`turn beacons on ${presets.length} October routes, ${N} walks each (error = true position when the cue fired minus the beacon; - = early)`);
for (const c of VARIANTS) {
  const P = pooled[c.id];
  const absT = P.turn.map(Math.abs);
  const s = {
    turnMeanSigned: +mean(P.turn).toFixed(1), turnMeanAbs: +mean(absT).toFixed(1), turnMedianAbs: +q(absT, 0.5).toFixed(1), turnP90Abs: +q(absT, 0.9).toFixed(1),
    turnP10: +q(P.turn, 0.1).toFixed(1), turnP90: +q(P.turn, 0.9).toFixed(1),
    within10: +(P.turn.filter((x) => Math.abs(x) <= 10).length / P.turnTotal).toFixed(3),
    turnMissRate: +(P.turnMissed / P.turnTotal).toFixed(3), allMissRate: +(P.missed / P.total).toFixed(3),
    early25Rate: +(P.early25 / P.total).toFixed(3),
    finalMeanAbs: +mean(P.final.map(Math.abs)).toFixed(1), finalMiss: P.finalMiss,
    hist: (() => { const h = new Array(16).fill(0); for (const v of P.turn) h[Math.max(0, Math.min(15, Math.floor((v + 80) / 10)))]++; return h; })(),
  };
  summary[c.id] = s;
  console.log(`${c.id.padEnd(14)} turn signed ${String(s.turnMeanSigned).padStart(6)}  |err| ${String(s.turnMeanAbs).padStart(5)}  p90 ${String(s.turnP90Abs).padStart(5)}  <=10ft ${(100 * s.within10).toFixed(0).padStart(3)}%  turn-miss ${(100 * s.turnMissRate).toFixed(1).padStart(4)}%  >25ft-early ${(100 * s.early25Rate).toFixed(1).padStart(4)}%  final |err| ${s.finalMeanAbs} (miss ${s.finalMiss})`);
}

// ---- journeys --------------------------------------------------------------
const ranked = Object.entries(perRoute).filter(([, v]) => v.current.nTurn >= 3).sort((a, b) => a[1].current.turnAbs - b[1].current.turnAbs);
const goodName = ranked[0][0], poorName = ranked[ranked.length - 1][0];
console.log(`\ngood route: ${goodName} (${ranked[0][1].current.turnAbs} ft)  poor route: ${poorName} (${ranked[ranked.length - 1][1].current.turnAbs} ft)`);

function journey(title: string, plan: Plan, walkCoords: LonLat[], gps: GpsModel, seed: number, cfgs: NavConfig[], dwellS: number) {
  const walk = simulateWalk(walkCoords, gps, new Rng(seed), { dwellS, speedMps: 1.3 });
  const runs = cfgs.map((cfg) => {
    const nav = new PharosNav(plan, cfg);
    for (const f of walk.fixes) { nav.update(f); if (nav.arrived) break; }
    const events = nav.events.map((e) => {
      const tr = walk.truthAt(e.t);
      const target = nav.beacons[e.beaconIdx];
      return { ...e, truthAheadFt: +(nav.beaconAlong[e.beaconIdx] - tr.s).toFixed(1), truthDistFt: +haversineFt(tr.pos, target).toFixed(1) };
    });
    return { id: cfg.id, label: cfg.label, events, trace: nav.trace, beacons: nav.beacons, beaconAlong: nav.beaconAlong, turns: nav.turns.map((t) => t.kind), arrivedAt: nav.arrivedAt };
  });
  return {
    title, route: plan.route, destination: plan.destination, speedFtS: walk.speedFtS,
    fixes: walk.fixes.map((f) => ({ t: f.t, lon: +f.pos[0].toFixed(7), lat: +f.pos[1].toFixed(7), acc: +f.accM.toFixed(1), spike: f.spike })),
    truth: walk.fixes.map((f) => { const p = walk.truthAt(f.t).pos; return [+p[0].toFixed(7), +p[1].toFixed(7)]; }),
    runs,
  };
}
const routeCfgs = [VARIANTS.find((c) => c.id === "current")!, VARIANTS.find((c) => c.id === "proposed_gate")!];
const byName = (n: string) => plans.find((x) => x.p.name === n)!;

// Pick a typical walk (median-ish |turn error| under today's rule) for each route.
function typicalSeed(name: string): number {
  const { p, plan } = byName(name);
  const ri = plans.findIndex((x) => x.p.name === name);
  const scored = [];
  for (let k = 0; k < N; k++) {
    const seed = 5_000_011 + ri * 7919 + k;
    const walk = simulateWalk(overshootPath(p.coords), gpsFor(p.park), new Rng(seed), { dwellS: 5 });
    const { res } = runOne(plan, walk, routeCfgs[0]);
    const e = res.filter((b) => b.turn !== "straight" && b.errFt != null).map((b) => Math.abs(b.errFt!));
    scored.push({ seed, m: e.length ? mean(e) : 999 });
  }
  scored.sort((a, b) => a.m - b.m);
  return scored[Math.floor(scored.length / 2)].seed;
}

const journeys = [];
for (const [tag, name] of [["good", goodName], ["poor", poorName]] as const) {
  const { p, plan } = byName(name);
  const seed = typicalSeed(name);
  journeys.push({ tag, kind: "route", name, park: p.park, ...journey(name, plan, overshootPath(p.coords), { ...gpsFor(p.park) }, seed, routeCfgs, 5) });
}

// Fountain journeys: the field's best and worst Pharos fountains.
const fr = JSON.parse(await readFile(join(here, "data/fountain_routes.json"), "utf8"));
const fCfgs: NavConfig[] = [
  { ...base, id: "current", label: "Today" },
  { ...base, id: "proposed_gate", label: "Proposed", smoothing: "wsma3", finalInnerAlongFt: 15, finalBackupCircleFt: 10, final: "along", destLeg: true, jumpGateFtPerS: 10 },
];
for (const [tag, id] of [["good", "prospect_park_13"], ["poor", "central_park_7"]] as const) {
  const r = fr.find((x: { id: string }) => x.id === id);
  const route = trimToLast(r.coords, 700);
  const dest: LonLat = [r.lon, r.lat];
  const plan: Plan = { route, destination: dest, beacons: planBeacons(route) };
  const from = haversineFt(route[route.length - 1], dest) > 5 ? route[route.length - 1] : route[route.length - 2];
  const k = 80 / (haversineFt(from, dest) || 1);
  const walkCoords: LonLat[] = [...route, dest, [dest[0] + (dest[0] - from[0]) * k, dest[1] + (dest[1] - from[1]) * k]];
  // Choose the walk whose today-rule error is closest to the field value.
  let best = { seed: 1, d: Infinity };
  for (let s = 1; s <= 300; s++) {
    const walk = simulateWalk(walkCoords, gpsFor(r.park), new Rng(9_000_000 + s), { dwellS: 10, speedMps: 1.3 });
    const nav = new PharosNav(plan, fCfgs[0]);
    for (const f of walk.fixes) { nav.update(f); if (nav.arrived) break; }
    if (nav.arrivedAt == null) continue;
    const e = haversineFt(walk.truthAt(nav.arrivedAt + 1).pos, dest);
    if (Math.abs(e - r.pharosFt) < best.d) best = { seed: 9_000_000 + s, d: Math.abs(e - r.pharosFt) };
  }
  const j = journey(id, plan, walkCoords, gpsFor(r.park), best.seed, fCfgs, 10);
  const errs = j.runs.map((run) => run.arrivedAt == null ? null : +haversineFt(simulateWalk(walkCoords, gpsFor(r.park), new Rng(best.seed), { dwellS: 10, speedMps: 1.3 }).truthAt(run.arrivedAt + 1).pos, dest).toFixed(1));
  journeys.push({ tag, kind: "fountain", name: id, park: r.park, fieldPharosFt: r.pharosFt, fieldSoundscapeFt: r.soundscapeFt, stopErrFt: errs, ...j });
  console.log(`fountain journey ${id}: field ${r.pharosFt} ft; simulated today ${errs[0]} ft, proposed ${errs[1]} ft`);
}

await writeFile(join(here, "out/routes.json"), JSON.stringify({ variants: VARIANTS.map(({ id, label }) => ({ id, label })), summary, perRoute, good: goodName, poor: poorName, nWalks: N, nRoutes: presets.length }, null, 1));
await writeFile(join(here, "out/journeys.json"), JSON.stringify(journeys));
