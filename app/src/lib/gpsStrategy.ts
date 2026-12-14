/**
 * GPS tracking methods ("strategies") for test mode (plan.md T2.1).
 *
 * Why: the fountain field test showed the app arriving 28 ft off where
 * Soundscape managed 16 ft, and the walkers' notes show turn cues firing
 * late. Before changing how the shipped app tracks position, we want to
 * compare several ways of turning raw fixes into a navigation position on
 * the SAME walk. Each strategy here takes one fix at a time and returns a
 * position plus its internal state (for the analysis log). In test mode
 * the dropdown picks one to drive navigation and the rest can run in
 * shadow (T2.2-T2.4); this module itself has no app state and no I/O.
 *
 *   raw         the fix as delivered
 *   snap-blend  today's Navigate.effectiveUserPos, moved here UNCHANGED:
 *               raw at accuracy <= SNAP_NO_SNAP_M, fully on the polyline
 *               at >= SNAP_FULL_SNAP_M, linear in between; never when the
 *               fix is > SNAP_MAX_OFFROUTE_FT off the route (a real wander
 *               must stay visible) or when the Snap setting is off
 *   snap-hard   on the polyline whenever within HARD_SNAP_MAX_OFFROUTE_FT
 *   avg-n       mean of the last N fixes (N = 3 / 5 / 8)
 *   wavg        mean of the last WAVG_SAMPLES fixes weighted 1/accuracy^2,
 *               with the pedometer's multipath gate: a fix jumping more than
 *               max(JUMP_MIN_FT, JUMP_ACC_MULT x accuracy) from the last
 *               output is dropped (accepted after WAVG_MAX_REJECTS in a row,
 *               so a real relocation is not ignored forever)
 *   kalman-cv   2-D constant-velocity Kalman filter in local metres; the
 *               measurement noise is the fix's accuracy squared, the process
 *               noise a white acceleration of KALMAN_Q_MPS2
 *   along-1d    a Kalman filter ALONG the route: state [alongFt, speed,
 *               strideScale]; GPS enters as its projected along-distance,
 *               the pedometer (when present) as distance x strideScale; off
 *               the route (> ALONG_GATE_FT) it hands back the raw fix
 *
 * Safety (plan ground rule 5): a strategy only changes what drives the
 * audio, turn cues and arrival. Off-route and backtrack detection keep
 * using the raw fix (T2.2), so smoothing can never hide a real wander.
 *
 * Coordinates are [lon, lat]; distances in feet unless a name says _M.
 * Every constant is exported and covered by app/test/gpsStrategy.test.ts.
 * Imports stay Node-safe (beacon.ts, crossings.ts only) so the offline
 * runner (tools/arrival_sim/strategies_offline.mts, CP3) can use it.
 */

import { haversineFt, type LonLat } from "./beacon.ts";
import { pointAtAlongFt, projectPointOntoPolylineFt } from "./crossings.ts";

// ------------------------------------------------------------- constants

/** snap-blend: at or below this accuracy the raw fix is used as-is. */
export const SNAP_NO_SNAP_M = 8;
/** snap-blend: at or above this accuracy the position is fully snapped. */
export const SNAP_FULL_SNAP_M = 25;
/** snap-blend (and the app's on-route gates): never snap farther off. */
export const SNAP_MAX_OFFROUTE_FT = 75;
/** snap-hard: project onto the polyline whenever within this. */
export const HARD_SNAP_MAX_OFFROUTE_FT = 75;
/** avg-n: default window; the setting offers 3 / 5 / 8. 3 since CP3: the
 *  mean runs ~(N-1)/2 fixes behind the walker (N=5: 8 ft at walking pace,
 *  worse than raw on the calibrated walks; N=3: 4 ft, about level). */
export const AVG_N_DEFAULT = 3;
export const AVG_N_CHOICES: readonly number[] = [3, 5, 8];
/** wavg: samples in the weighted mean. */
export const WAVG_SAMPLES = 3;
/** wavg spike gate (same rule and values as pedometer.ts JUMP_MIN_FT /
 *  JUMP_ACC_MULT; a test pins them equal). */
export const WAVG_JUMP_MIN_FT = 80;
export const WAVG_JUMP_ACC_MULT = 3;
/** wavg: after this many rejections in a row the next fix is accepted. */
export const WAVG_MAX_REJECTS = 3;
/** kalman-cv: white-acceleration process noise (m/s^2, 1 sigma). */
export const KALMAN_Q_MPS2 = 0.5;
/** kalman-cv / along-1d: a gap longer than this restarts the filter. */
export const FILTER_RESET_GAP_S = 30;
/** along-1d: off-route gate (beyond it the raw fix is returned). */
export const ALONG_GATE_FT = 75;
/** along-1d process noise per second: along (ft^2), speed ((ft/s)^2),
 *  stride scale (unitless^2). */
export const ALONG_Q_POS_FT2 = 4;
export const ALONG_Q_SPEED_FT2S2 = 1;
export const ALONG_Q_SCALE = 1e-4;
/** along-1d: EMA weight of the GPS-minus-filter residual reported as
 *  `alongBiasFt` (diagnostic only; see the class comment). */
export const ALONG_BIAS_EMA = 0.1;
/** Accuracy used when a fix has none (or an absurd one), metres. */
export const ACC_FALLBACK_M = 30;
export const ACC_MIN_M = 1;
export const ACC_MAX_M = 100;

const FT_PER_M = 3.28084;

/** Tunable numbers (T4.2 replay `--strategy-params`). The app always uses
 *  DEFAULT_PARAMS, which are the constants above. */
export interface StrategyParams {
  hardSnapMaxOffRouteFt: number;
  wavgSamples: number;
  wavgJumpMinFt: number;
  wavgJumpAccMult: number;
  wavgMaxRejects: number;
  kalmanQMps2: number;
  filterResetGapS: number;
  alongGateFt: number;
  alongQPosFt2: number;
  alongQSpeedFt2s2: number;
  alongQScale: number;
  alongBiasEma: number;
}

export const DEFAULT_PARAMS: Readonly<StrategyParams> = {
  hardSnapMaxOffRouteFt: HARD_SNAP_MAX_OFFROUTE_FT,
  wavgSamples: WAVG_SAMPLES,
  wavgJumpMinFt: WAVG_JUMP_MIN_FT,
  wavgJumpAccMult: WAVG_JUMP_ACC_MULT,
  wavgMaxRejects: WAVG_MAX_REJECTS,
  kalmanQMps2: KALMAN_Q_MPS2,
  filterResetGapS: FILTER_RESET_GAP_S,
  alongGateFt: ALONG_GATE_FT,
  alongQPosFt2: ALONG_Q_POS_FT2,
  alongQSpeedFt2s2: ALONG_Q_SPEED_FT2S2,
  alongQScale: ALONG_Q_SCALE,
  alongBiasEma: ALONG_BIAS_EMA,
};

// ------------------------------------------------------------- interfaces

/** The fields a strategy reads from a fix (sensors.PositionFix has them). */
export interface StrategyFix {
  position: LonLat;
  accuracyM: number;
  timestamp: number;
}

export interface StrategyCtx {
  /** Route polyline and its cumulative feet (empty = no route). */
  route: readonly LonLat[];
  cumFt: readonly number[];
  /** Continuity prior for the projection (Navigate: last on-route along). */
  priorAlongFt: number | null;
  nowMs: number;
  /** Pedometer distance walked so far this trip (ft), if any. */
  stepsAlongFt?: number | null;
  /** The app's Snap to route setting (snap-blend obeys it, as today). */
  snapToRoute?: boolean;
  /** Projection of this fix already computed by the caller (same inputs);
   *  saves a second projection and guarantees identical numbers. */
  rawProj?: Projection | null;
}

export type Projection = ReturnType<typeof projectPointOntoPolylineFt>;

export interface StrategyOut {
  pos: LonLat;
  debug: Record<string, number | null>;
}

export interface GpsStrategy {
  readonly id: StrategyId;
  readonly label: string;
  reset(): void;
  process(fix: StrategyFix, ctx: StrategyCtx): StrategyOut;
}

export type StrategyId =
  | "raw" | "snap-blend" | "snap-hard" | "avg-n" | "wavg" | "kalman-cv" | "along-1d";

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  raw: "Raw GPS",
  "snap-blend": "Snap blend (current app)",
  "snap-hard": "Hard snap to route",
  "avg-n": "Rolling average",
  wavg: "Weighted average",
  "kalman-cv": "Kalman filter",
  "along-1d": "Along-route filter",
};

// ------------------------------------------------------------- helpers

/** Accuracy in metres, clamped; missing / non-finite -> ACC_FALLBACK_M. */
export function accOf(fix: StrategyFix): number {
  const a = fix.accuracyM;
  if (a == null || !Number.isFinite(a) || a <= 0) return ACC_FALLBACK_M;
  return Math.min(ACC_MAX_M, Math.max(ACC_MIN_M, a));
}

function projectionOf(fix: StrategyFix, ctx: StrategyCtx): Projection | null {
  if (ctx.rawProj !== undefined) return ctx.rawProj;
  if (ctx.route.length < 2 || ctx.cumFt.length !== ctx.route.length) return null;
  return projectPointOntoPolylineFt(fix.position, ctx.route, ctx.cumFt, ctx.priorAlongFt);
}

/** Local east/north metres around an origin (equirectangular; fine over a
 *  walk's few km). */
class Enu {
  private readonly lat0: number;
  private readonly lon0: number;
  private readonly kx: number;
  private readonly ky: number;
  constructor(origin: LonLat) {
    this.lon0 = origin[0];
    this.lat0 = origin[1];
    const r = (6_371_008.8 * Math.PI) / 180;
    this.ky = r;
    this.kx = r * Math.cos((this.lat0 * Math.PI) / 180);
  }
  to(p: LonLat): [number, number] {
    return [(p[0] - this.lon0) * this.kx, (p[1] - this.lat0) * this.ky];
  }
  from(e: number, n: number): LonLat {
    return [this.lon0 + e / this.kx, this.lat0 + n / this.ky];
  }
}

// ------------------------------------------------------------- strategies

class RawStrategy implements GpsStrategy {
  readonly id = "raw" as const;
  readonly label = STRATEGY_LABELS.raw;
  reset(): void {}
  process(fix: StrategyFix): StrategyOut {
    return { pos: fix.position, debug: {} };
  }
}

/** Navigate.effectiveUserPos, unchanged (the regression test feeds both). */
export function snapBlendPos(
  raw: LonLat,
  footPos: LonLat,
  accuracyM: number | null,
  offRouteFt: number,
  snapToRoute = true,
): { pos: LonLat; t: number } {
  if (!snapToRoute) return { pos: raw, t: 0 };
  if (accuracyM == null || !Number.isFinite(accuracyM)) return { pos: raw, t: 0 };
  if (offRouteFt > SNAP_MAX_OFFROUTE_FT) return { pos: raw, t: 0 };
  if (accuracyM <= SNAP_NO_SNAP_M) return { pos: raw, t: 0 };
  const t = Math.min(1, (accuracyM - SNAP_NO_SNAP_M) / (SNAP_FULL_SNAP_M - SNAP_NO_SNAP_M));
  return {
    pos: [raw[0] + (footPos[0] - raw[0]) * t, raw[1] + (footPos[1] - raw[1]) * t],
    t,
  };
}

class SnapBlendStrategy implements GpsStrategy {
  readonly id = "snap-blend" as const;
  readonly label = STRATEGY_LABELS["snap-blend"];
  reset(): void {}
  process(fix: StrategyFix, ctx: StrategyCtx): StrategyOut {
    const proj = projectionOf(fix, ctx);
    if (!proj) return { pos: fix.position, debug: { t: null, offRouteFt: null } };
    // Same inputs as today: the fix's own accuracy (not clamped).
    const r = snapBlendPos(fix.position, proj.foot, fix.accuracyM ?? null, proj.offRouteFt, ctx.snapToRoute ?? true);
    return { pos: r.pos, debug: { t: r.t, offRouteFt: proj.offRouteFt } };
  }
}

class SnapHardStrategy implements GpsStrategy {
  readonly id = "snap-hard" as const;
  readonly label = STRATEGY_LABELS["snap-hard"];
  private readonly p: StrategyParams;
  constructor(p: StrategyParams = DEFAULT_PARAMS) { this.p = p; }
  reset(): void {}
  process(fix: StrategyFix, ctx: StrategyCtx): StrategyOut {
    const proj = projectionOf(fix, ctx);
    if (!proj || proj.offRouteFt > this.p.hardSnapMaxOffRouteFt) {
      return { pos: fix.position, debug: { snapped: 0, offRouteFt: proj?.offRouteFt ?? null } };
    }
    return { pos: proj.foot, debug: { snapped: 1, offRouteFt: proj.offRouteFt } };
  }
}

class AvgNStrategy implements GpsStrategy {
  readonly id = "avg-n" as const;
  readonly label: string;
  private buf: LonLat[] = [];
  private readonly n: number;
  constructor(n = AVG_N_DEFAULT) {
    this.n = n;
    this.label = `${STRATEGY_LABELS["avg-n"]} (${n})`;
  }
  reset(): void {
    this.buf = [];
  }
  process(fix: StrategyFix): StrategyOut {
    this.buf.push(fix.position);
    if (this.buf.length > this.n) this.buf.shift();
    let lon = 0, lat = 0;
    for (const p of this.buf) { lon += p[0]; lat += p[1]; }
    const k = this.buf.length;
    return { pos: [lon / k, lat / k], debug: { n: this.n, samples: k } };
  }
}

class WavgStrategy implements GpsStrategy {
  readonly id = "wavg" as const;
  readonly label = STRATEGY_LABELS.wavg;
  private readonly p: StrategyParams;
  constructor(p: StrategyParams = DEFAULT_PARAMS) { this.p = p; }
  private buf: { p: LonLat; w: number }[] = [];
  private last: LonLat | null = null;
  private rejects = 0;
  reset(): void {
    this.buf = [];
    this.last = null;
    this.rejects = 0;
  }
  process(fix: StrategyFix): StrategyOut {
    const acc = accOf(fix);
    let rejected = 0;
    if (this.last) {
      const jump = haversineFt(this.last, fix.position);
      const gate = Math.max(this.p.wavgJumpMinFt, this.p.wavgJumpAccMult * acc * FT_PER_M);
      if (jump > gate && this.rejects < this.p.wavgMaxRejects) {
        this.rejects++;
        return { pos: this.last, debug: { rejected: 1, rejects: this.rejects, jumpFt: jump, gateFt: gate } };
      }
      if (jump > gate) {
        // Too many rejections in a row: the walker really moved. Restart.
        this.buf = [];
        rejected = -1;
      }
    }
    this.rejects = 0;
    this.buf.push({ p: fix.position, w: 1 / (acc * acc) });
    if (this.buf.length > this.p.wavgSamples) this.buf.shift();
    let lon = 0, lat = 0, ws = 0;
    for (const s of this.buf) { lon += s.p[0] * s.w; lat += s.p[1] * s.w; ws += s.w; }
    this.last = [lon / ws, lat / ws];
    return { pos: this.last, debug: { rejected, rejects: 0, samples: this.buf.length } };
  }
}

class KalmanCvStrategy implements GpsStrategy {
  readonly id = "kalman-cv" as const;
  readonly label = STRATEGY_LABELS["kalman-cv"];
  private readonly p: StrategyParams;
  constructor(p: StrategyParams = DEFAULT_PARAMS) { this.p = p; }
  private enu: Enu | null = null;
  private x = [0, 0, 0, 0]; // e, n, ve, vn (m, m/s)
  private P: number[][] = [];
  private tPrev = 0;
  reset(): void {
    this.enu = null;
  }
  process(fix: StrategyFix): StrategyOut {
    const acc = accOf(fix);
    const R = acc * acc;
    const dt = (fix.timestamp - this.tPrev) / 1000;
    if (!this.enu || !(dt >= 0) || dt > this.p.filterResetGapS) {
      this.enu = new Enu(fix.position);
      this.x = [0, 0, 0, 0];
      // Position as uncertain as the fix; speed up to ~2 m/s either way.
      this.P = [
        [R, 0, 0, 0],
        [0, R, 0, 0],
        [0, 0, 4, 0],
        [0, 0, 0, 4],
      ];
      this.tPrev = fix.timestamp;
      return { pos: fix.position, debug: this.debug(0, true) };
    }
    this.tPrev = fix.timestamp;
    // Predict (per axis: [pos, vel], F = [[1, dt], [0, 1]]).
    const q = this.p.kalmanQMps2 * this.p.kalmanQMps2;
    const q11 = (q * dt ** 3) / 3, q12 = (q * dt ** 2) / 2, q22 = q * dt;
    for (const [ip, iv] of [[0, 2], [1, 3]] as const) {
      this.x[ip] += dt * this.x[iv];
      const Ppp = this.P[ip][ip], Ppv = this.P[ip][iv], Pvv = this.P[iv][iv];
      this.P[ip][ip] = Ppp + 2 * dt * Ppv + dt * dt * Pvv + q11;
      this.P[ip][iv] = this.P[iv][ip] = Ppv + dt * Pvv + q12;
      this.P[iv][iv] = Pvv + q22;
    }
    // Update with the position (axes independent: P stays block-diagonal).
    const z = this.enu.to(fix.position);
    let innov2 = 0;
    for (const [ip, iv, k] of [[0, 2, 0], [1, 3, 1]] as const) {
      const y = z[k] - this.x[ip];
      innov2 += y * y;
      const S = this.P[ip][ip] + R;
      const Kp = this.P[ip][ip] / S, Kv = this.P[iv][ip] / S;
      this.x[ip] += Kp * y;
      this.x[iv] += Kv * y;
      const Ppp = this.P[ip][ip], Ppv = this.P[ip][iv], Pvv = this.P[iv][iv];
      this.P[ip][ip] = (1 - Kp) * Ppp;
      this.P[ip][iv] = this.P[iv][ip] = (1 - Kp) * Ppv;
      this.P[iv][iv] = Pvv - Kv * Ppv;
    }
    return { pos: this.enu.from(this.x[0], this.x[1]), debug: this.debug(Math.sqrt(innov2), false) };
  }
  private debug(innovM: number, reset: boolean): Record<string, number | null> {
    return {
      ve: this.x[2], vn: this.x[3], speedMps: Math.hypot(this.x[2], this.x[3]),
      pTrace: this.P[0][0] + this.P[1][1] + this.P[2][2] + this.P[3][3],
      innovM, reset: reset ? 1 : 0,
    };
  }
}

/**
 * Along-route Kalman filter. State x = [alongFt, speedFtS, strideScale].
 *   predict: with a pedometer delta dp since the last fix,
 *              along += scale * dp, speed = scale * dp / dt;
 *            without one, constant speed: along += speed * dt.
 *   update:  z = the fix's projected along-distance, variance (acc ft)^2.
 * `alongBiasFt` in the debug output is an EMA of z - along: how far GPS
 * runs ahead (+) or behind (-) the filter. It is reported, not fed back:
 * with GPS as the only absolute reference a bias state is not observable
 * (Yongqing's IMU work is the place to add a second reference).
 * Off the route (> ALONG_GATE_FT) or with no route the raw fix is returned
 * and the filter holds its state; back on the route it resumes.
 */
class Along1dStrategy implements GpsStrategy {
  readonly id = "along-1d" as const;
  readonly label = STRATEGY_LABELS["along-1d"];
  private readonly p: StrategyParams;
  constructor(p: StrategyParams = DEFAULT_PARAMS) { this.p = p; }
  private x = [0, 0, 1];
  private P: number[][] = [];
  private started = false;
  private tPrev = 0;
  private stepsPrev: number | null = null;
  private bias = 0;
  reset(): void {
    this.started = false;
    this.stepsPrev = null;
    this.bias = 0;
  }
  process(fix: StrategyFix, ctx: StrategyCtx): StrategyOut {
    const proj = ctx.route.length >= 2
      ? projectionOf(fix, { ...ctx, priorAlongFt: this.started ? this.x[0] : ctx.priorAlongFt })
      : null;
    // Projection with our own along as the prior, unless the caller's
    // precomputed raw projection is given (it used the app's prior).
    if (!proj || proj.offRouteFt > this.p.alongGateFt) {
      return { pos: fix.position, debug: this.debug(proj?.offRouteFt ?? null, null, 1) };
    }
    const accFt = accOf(fix) * FT_PER_M;
    const R = accFt * accFt;
    const z = proj.distanceAlongRouteFt;
    const steps = ctx.stepsAlongFt ?? null;
    const dt = (fix.timestamp - this.tPrev) / 1000;
    if (!this.started || !(dt >= 0) || dt > this.p.filterResetGapS) {
      this.started = true;
      this.x = [z, 0, 1];
      this.P = [[R, 0, 0], [0, 9, 0], [0, 0, 0.04]];
      this.tPrev = fix.timestamp;
      this.stepsPrev = steps;
      this.bias = 0;
      return { pos: pointAtAlongFt(ctx.route, ctx.cumFt, z), debug: this.debug(proj.offRouteFt, 0, 0) };
    }
    this.tPrev = fix.timestamp;
    // Predict. F depends on whether the pedometer moved.
    const dp = steps != null && this.stepsPrev != null ? Math.max(0, steps - this.stepsPrev) : null;
    this.stepsPrev = steps;
    let F: number[][];
    if (dp != null && dt > 0) {
      F = [[1, 0, dp], [0, 0, dp / dt], [0, 0, 1]];
    } else {
      F = [[1, dt, 0], [0, 1, 0], [0, 0, 1]];
    }
    this.x = mulMV(F, this.x);
    this.P = addM(mulM(mulM(F, this.P), transpose(F)), [
      [this.p.alongQPosFt2 * dt, 0, 0],
      [0, this.p.alongQSpeedFt2s2 * dt, 0],
      [0, 0, this.p.alongQScale * dt],
    ]);
    // Update with H = [1, 0, 0].
    const y = z - this.x[0];
    const S = this.P[0][0] + R;
    const K = [this.P[0][0] / S, this.P[1][0] / S, this.P[2][0] / S];
    this.x = this.x.map((v, i) => v + K[i] * y);
    const row0 = [...this.P[0]];
    this.P = this.P.map((row, i) => row.map((v, j) => v - K[i] * row0[j]));
    this.x[2] = Math.min(2, Math.max(0.5, this.x[2])); // stride scale stays sane
    this.bias = (1 - this.p.alongBiasEma) * this.bias + this.p.alongBiasEma * y;
    return {
      pos: pointAtAlongFt(ctx.route, ctx.cumFt, this.x[0]),
      debug: this.debug(proj.offRouteFt, y, 0),
    };
  }
  private debug(offRouteFt: number | null, innovFt: number | null, gated: number): Record<string, number | null> {
    return {
      alongFt: this.started ? this.x[0] : null,
      speedFtS: this.started ? this.x[1] : null,
      strideScale: this.started ? this.x[2] : null,
      alongBiasFt: this.started ? this.bias : null,
      pAlongFt2: this.started ? this.P[0][0] : null,
      innovFt, offRouteFt, gated,
    };
  }
}

// ------------------------------------------------------------- small matrices

function mulM(a: number[][], b: number[][]): number[][] {
  return a.map((r) => b[0].map((_, j) => r.reduce((s, v, k) => s + v * b[k][j], 0)));
}
function mulMV(a: number[][], v: number[]): number[] {
  return a.map((r) => r.reduce((s, x, k) => s + x * v[k], 0));
}
function transpose(a: number[][]): number[][] {
  return a[0].map((_, j) => a.map((r) => r[j]));
}
function addM(a: number[][], b: number[][]): number[][] {
  return a.map((r, i) => r.map((v, j) => v + b[i][j]));
}

// ------------------------------------------------------------- registry

export interface StrategyOptions {
  avgN?: number;
  /** Overrides of DEFAULT_PARAMS (offline tuning only). */
  params?: Partial<StrategyParams>;
}

export const STRATEGIES: Record<StrategyId, (opts?: StrategyOptions) => GpsStrategy> = {
  raw: () => new RawStrategy(),
  "snap-blend": () => new SnapBlendStrategy(),
  "snap-hard": (o) => new SnapHardStrategy({ ...DEFAULT_PARAMS, ...o?.params }),
  "avg-n": (o) => new AvgNStrategy(o?.avgN && AVG_N_CHOICES.includes(o.avgN) ? o.avgN : AVG_N_DEFAULT),
  wavg: (o) => new WavgStrategy({ ...DEFAULT_PARAMS, ...o?.params }),
  "kalman-cv": (o) => new KalmanCvStrategy({ ...DEFAULT_PARAMS, ...o?.params }),
  "along-1d": (o) => new Along1dStrategy({ ...DEFAULT_PARAMS, ...o?.params }),
};

export const STRATEGY_ORDER: readonly StrategyId[] = [
  "raw", "snap-blend", "snap-hard", "avg-n", "wavg", "kalman-cv", "along-1d",
];
