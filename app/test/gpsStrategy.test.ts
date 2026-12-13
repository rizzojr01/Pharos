import { describe, expect, it } from "vitest";

import { haversineFt, type LonLat } from "../src/lib/beacon";
import { cumulativePolylineLengthsFt, pointAtAlongFt, projectPointOntoPolylineFt } from "../src/lib/crossings";
import {
  SNAP_FULL_SNAP_M,
  SNAP_MAX_OFFROUTE_FT,
  SNAP_NO_SNAP_M,
  STRATEGIES,
  STRATEGY_LABELS,
  STRATEGY_ORDER,
  WAVG_JUMP_ACC_MULT,
  WAVG_JUMP_MIN_FT,
  snapBlendPos,
  type StrategyCtx,
  type StrategyFix,
  type StrategyId,
} from "../src/lib/gpsStrategy";
import { JUMP_ACC_MULT, JUMP_MIN_FT } from "../src/lib/pedometer";
import { STRATEGY_IDS } from "../src/lib/testMode";

// ---- fixtures

/** Deterministic PRNG + Gaussian, so the noise test never flakes. */
function rng(seed: number) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(u() || 1e-12)) * Math.cos(2 * Math.PI * u());
}

const M_PER_DEG_LAT = 111_195;
const LAT0 = 40.66;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);
const offset = (p: LonLat, eM: number, nM: number): LonLat =>
  [p[0] + eM / M_PER_DEG_LON, p[1] + nM / M_PER_DEG_LAT];

// A straight 600 m route going east.
const START: LonLat = [-73.97, LAT0];
const ROUTE: LonLat[] = Array.from({ length: 13 }, (_, i) => offset(START, i * 50, 0));
const CUM = cumulativePolylineLengthsFt(ROUTE);

/** Walk the route at 1.4 m/s, 1 Hz, with AR(1)-correlated noise. */
function noisyWalk(seed: number, sigmaM: number, rho: number, accM: number, n = 300) {
  const g = rng(seed);
  let ne = 0, nn = 0;
  const k = Math.sqrt(1 - rho * rho);
  const out: { truth: LonLat; fix: StrategyFix; stepsFt: number }[] = [];
  for (let i = 0; i < n; i++) {
    ne = rho * ne + k * sigmaM * g();
    nn = rho * nn + k * sigmaM * g();
    const truth = offset(START, 1.4 * i, 0);
    out.push({
      truth,
      fix: { position: offset(truth, ne, nn), accuracyM: accM, timestamp: 1_000_000 + i * 1000 },
      stepsFt: 1.4 * i * 3.28084 * 1.08, // pedometer 8 % long: stride scale to learn
    });
  }
  return out;
}

function runAll(id: StrategyId, walk: ReturnType<typeof noisyWalk>, withRoute = true) {
  const s = STRATEGIES[id]();
  let prior: number | null = null;
  const errs: number[] = [];
  for (const w of walk) {
    const ctx: StrategyCtx = {
      route: withRoute ? ROUTE : [],
      cumFt: withRoute ? CUM : [],
      priorAlongFt: prior,
      nowMs: w.fix.timestamp,
      stepsAlongFt: w.stepsFt,
    };
    const out = s.process(w.fix, ctx);
    if (withRoute) prior = projectPointOntoPolylineFt(w.fix.position, ROUTE, CUM, prior).distanceAlongRouteFt;
    expect(Number.isFinite(out.pos[0]) && Number.isFinite(out.pos[1])).toBe(true);
    errs.push(haversineFt(out.pos, w.truth));
  }
  return errs.slice(10).reduce((a, b) => a + b, 0) / (errs.length - 10); // skip warm-up
}

// ---- tests

describe("gpsStrategy registry", () => {
  it("has the seven ids testMode offers, each with a label", () => {
    expect([...STRATEGY_ORDER].sort()).toEqual([...STRATEGY_IDS].sort());
    for (const id of STRATEGY_ORDER) {
      const s = STRATEGIES[id]();
      expect(s.id).toBe(id);
      expect(s.label.startsWith(STRATEGY_LABELS[id])).toBe(true);
    }
    expect(STRATEGIES["avg-n"]({ avgN: 8 }).label).toBe("Rolling average (8)");
    expect(STRATEGIES["avg-n"]({ avgN: 7 }).label).toBe("Rolling average (3)"); // not a choice: default
  });

  it("wavg uses the pedometer's spike rule", () => {
    expect(WAVG_JUMP_MIN_FT).toBe(JUMP_MIN_FT);
    expect(WAVG_JUMP_ACC_MULT).toBe(JUMP_ACC_MULT);
  });
});

describe("accuracy on a noisy straight walk (8 m correlated noise)", () => {
  const walk = noisyWalk(7, 8, 0.6, 12);
  const raw = runAll("raw", walk);
  for (const id of STRATEGY_ORDER.filter((x) => x !== "raw")) {
    it(`${id} has lower mean error than raw`, () => {
      const e = runAll(id, walk);
      expect(e).toBeLessThan(raw);
    });
  }
  it("raw error is the noise level (sanity)", () => {
    expect(raw).toBeGreaterThan(20); // ~8 m * sqrt(pi/2) * ... in feet
    expect(raw).toBeLessThan(60);
  });
});

describe("spike rejection", () => {
  const fix = (eM: number, t: number, acc = 5): StrategyFix =>
    ({ position: offset(START, eM, 0), accuracyM: acc, timestamp: 1_000_000 + t * 1000 });
  const ctx = (t: number): StrategyCtx => ({ route: [], cumFt: [], priorAlongFt: null, nowMs: t });

  it("wavg drops a 150 m jump, then accepts a real relocation after WAVG_MAX_REJECTS", () => {
    const s = STRATEGIES.wavg();
    for (let i = 0; i < 5; i++) s.process(fix(i * 1.4, i), ctx(i));
    const before = s.process(fix(7, 5), ctx(5)).pos;
    const spike = s.process(fix(150, 6), ctx(6));
    expect(spike.debug.rejected).toBe(1);
    expect(spike.pos).toEqual(before);
    // Three more far fixes: two still rejected, the third restarts there.
    expect(s.process(fix(151, 7), ctx(7)).debug.rejected).toBe(1);
    expect(s.process(fix(152, 8), ctx(8)).debug.rejected).toBe(1);
    const moved = s.process(fix(153, 9), ctx(9));
    expect(moved.debug.rejected).toBe(-1);
    expect(haversineFt(moved.pos, offset(START, 153, 0))).toBeLessThan(1);
  });

  it("the gate widens with poor accuracy (3 x accuracy)", () => {
    const s = STRATEGIES.wavg();
    s.process(fix(0, 0, 40), ctx(0));
    // 100 m jump with 40 m accuracy: gate = max(80 ft, 3 * 131 ft) -> accepted.
    expect(s.process(fix(100, 1, 40), ctx(1)).debug.rejected).toBe(0);
  });
});

describe("reset()", () => {
  it("clears every stateful strategy", () => {
    for (const id of ["avg-n", "wavg", "kalman-cv", "along-1d"] as const) {
      const s = STRATEGIES[id]();
      const c = (t: number): StrategyCtx => ({ route: ROUTE, cumFt: CUM, priorAlongFt: null, nowMs: t });
      for (let i = 0; i < 6; i++) {
        s.process({ position: offset(START, i * 1.4, 0), accuracyM: 5, timestamp: 1_000_000 + i * 1000 }, c(i));
      }
      s.reset();
      // After reset the first fix comes back unchanged (on the route for along-1d).
      const far = offset(START, 400, 0);
      const out = s.process({ position: far, accuracyM: 5, timestamp: 2_000_000 }, c(99));
      expect(haversineFt(out.pos, far)).toBeLessThan(0.5);
    }
  });
});

describe("snap-blend = today's effectiveUserPos", () => {
  // The function as it was in Navigate.svelte before T2.1 (verbatim logic).
  function effectiveUserPosBefore(raw: LonLat, foot: LonLat, acc: number | null, off: number, snap: boolean): LonLat {
    if (!snap) return raw;
    if (acc == null || !Number.isFinite(acc)) return raw;
    if (off > 75) return raw;
    if (acc <= 8) return raw;
    const t = Math.min(1, (acc - 8) / (25 - 8));
    return [raw[0] + (foot[0] - raw[0]) * t, raw[1] + (foot[1] - raw[1]) * t];
  }

  it("keeps the old constants", () => {
    expect([SNAP_NO_SNAP_M, SNAP_FULL_SNAP_M, SNAP_MAX_OFFROUTE_FT]).toEqual([8, 25, 75]);
  });

  it("gives bit-identical positions over a sweep of accuracies and offsets", () => {
    const s = STRATEGIES["snap-blend"]();
    for (const acc of [NaN, Infinity, 0, 3, 8, 8.01, 12, 16.5, 25, 40]) {
      for (const offM of [0, 5, 15, 22.8, 23, 40]) {
        for (const snap of [true, false]) {
          const raw = offset(START, 123.4, offM);
          const proj = projectPointOntoPolylineFt(raw, ROUTE, CUM, null);
          const want = effectiveUserPosBefore(raw, proj.foot, acc, proj.offRouteFt, snap);
          expect(snapBlendPos(raw, proj.foot, acc, proj.offRouteFt, snap).pos).toEqual(want);
          const got = s.process({ position: raw, accuracyM: acc, timestamp: 0 },
            { route: ROUTE, cumFt: CUM, priorAlongFt: null, nowMs: 0, snapToRoute: snap, rawProj: proj });
          expect(got.pos).toEqual(want);
        }
      }
    }
  });
});

describe("off the route and with no route", () => {
  const far = offset(START, 200, 60); // 60 m = 197 ft off a 0-north route
  const c: StrategyCtx = { route: ROUTE, cumFt: CUM, priorAlongFt: null, nowMs: 0 };

  it("snap strategies and along-1d return the raw fix when far off the route", () => {
    for (const id of ["snap-blend", "snap-hard", "along-1d"] as const) {
      const out = STRATEGIES[id]().process({ position: far, accuracyM: 20, timestamp: 0 }, c);
      expect(out.pos).toEqual(far);
    }
  });

  it("snap-hard puts a near fix on the polyline", () => {
    const near = offset(START, 200, 10);
    const out = STRATEGIES["snap-hard"]().process({ position: near, accuracyM: 5, timestamp: 0 }, c);
    expect(out.debug.snapped).toBe(1);
    const back = projectPointOntoPolylineFt(out.pos, ROUTE, CUM, null);
    expect(back.offRouteFt).toBeLessThan(0.01);
  });

  it("every strategy runs without a route", () => {
    const walk = noisyWalk(3, 5, 0.5, 8, 40);
    for (const id of STRATEGY_ORDER) {
      expect(Number.isFinite(runAll(id, walk, false))).toBe(true);
    }
  });

  it("along-1d resumes after an off-route stretch", () => {
    const s = STRATEGIES["along-1d"]();
    const fx = (eM: number, nM: number, t: number): StrategyFix =>
      ({ position: offset(START, eM, nM), accuracyM: 5, timestamp: 1_000_000 + t * 1000 });
    for (let t = 0; t < 10; t++) s.process(fx(t * 1.4, 0, t), c);
    expect(s.process(fx(15, 60, 10), c).debug.gated).toBe(1);
    const back = s.process(fx(16.8, 1, 12), c);
    expect(back.debug.gated).toBe(0);
    // Back on the route, near where the walker is.
    expect(haversineFt(back.pos, pointAtAlongFt(ROUTE, CUM, 16.8 * 3.28084))).toBeLessThan(15);
  });
});
