/**
 * Arrival simulator core: a walker, a phone GPS, and the Pharos arrival
 * pipeline, so threshold choices can be compared on the same simulated walks.
 *
 * WHAT IS REAL AND WHAT IS MODELLED
 *  - Real app code (imported, not copied): route projection with continuity
 *    prior (crossings.ts projectPointOntoPolylineFt), beacon along-route
 *    positions (beaconAlongsFt), beacon placement (beacon.ts tuneDP, the same
 *    call planTrip makes, minus the Overpass fork/crossing anchors), turn
 *    phrases (turns.ts), and the 2-fix along-route confirmer (arrival.ts).
 *  - Re-implemented from Navigate.svelte (it is a component, not importable):
 *    the per-fix update() arrival path -- snap blend, adaptive radius, inner
 *    radius, approach cue, outer-bubble arming, fast-forward landing, missed-
 *    beacon skip, off-route announcement, finalArrivalAllowed and the final
 *    circle. Constants are copied with their Navigate.svelte names.
 *  - Modelled: the walker (constant pace along the route, then straight to
 *    the destination, then standing there), the phone's GPS (time lag +
 *    correlated 2-D error whose size tracks the reported accuracy, plus brief
 *    accuracy spikes), the tester's ~1 s reaction to "arrived", and Soundscape
 *    (simple Kalman position filter, sigma 3 m/s, 25 ft arrival radius around
 *    the destination itself).
 */
import {
  CORNER_ANCHOR_DEG, haversineFt, TURN_GAIN, tuneDP, type LonLat,
} from "../../app/src/lib/beacon.ts";
import {
  beaconAlongsFt, cumulativePolylineLengthsFt, projectPointOntoPolylineFt,
} from "../../app/src/lib/crossings.ts";
import { ArrivalConfirmer } from "../../app/src/lib/arrival.ts";
import { beaconTurns, sentence, type BeaconTurn } from "../../app/src/lib/turns.ts";

export const FT_PER_M = 3.28084;
const FT_PER_DEG_LAT = 364_567;

// ---- Navigate.svelte constants (names kept) -------------------------------
export const NAV = {
  MIN_ARRIVAL_FT: 15,
  MAX_ARRIVAL_FT: 50,
  ARRIVAL_ACCURACY_MULTIPLIER: 1.5,
  INNER_MIN_FT: 15,
  INNER_ACCURACY_MULTIPLIER: 1.0,
  PASSED_FT: 20,
  APPROACH_SEC: 8,
  APPROACH_MIN_FT: 80,
  DEFAULT_SPEED_MPS: 1.3,
  SNAP_NO_SNAP_M: 8,
  SNAP_FULL_SNAP_M: 25,
  SNAP_MAX_OFFROUTE_FT: 75,
  OFF_ROUTE_FT: 40,
  OFF_ROUTE_MAX_FT: 90,
  OFF_ROUTE_ACCURACY_MULTIPLIER: 1.5,
  OFF_ROUTE_FIXES: 2,
  MISSED_BEACON_FIXES: 3,
  INNER_ALONG_FT: 10,
};

// ---- small geometry ---------------------------------------------------------
export function offsetLL(p: LonLat, dxFt: number, dyFt: number): LonLat {
  return [
    p[0] + dxFt / (FT_PER_DEG_LAT * Math.cos((p[1] * Math.PI) / 180)),
    p[1] + dyFt / FT_PER_DEG_LAT,
  ];
}

export class Path {
  readonly coords: LonLat[];
  readonly cum: number[];
  readonly total: number;
  constructor(coords: LonLat[]) {
    this.coords = coords;
    this.cum = cumulativePolylineLengthsFt(coords);
    this.total = this.cum[this.cum.length - 1];
  }
  at(s: number): LonLat {
    const c = this.coords;
    if (s <= 0) return c[0];
    if (s >= this.total) return c[c.length - 1];
    let lo = 0, hi = this.cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid] <= s) lo = mid; else hi = mid;
    }
    const seg = this.cum[hi] - this.cum[lo];
    const t = seg > 0 ? (s - this.cum[lo]) / seg : 0;
    return [c[lo][0] + (c[hi][0] - c[lo][0]) * t, c[lo][1] + (c[hi][1] - c[lo][1]) * t];
  }
}

/** Route trimmed to its last `keepFt` (fountain trials only need the approach). */
export function trimToLast(coords: LonLat[], keepFt: number): LonLat[] {
  const p = new Path(coords);
  if (p.total <= keepFt) return coords;
  const s0 = p.total - keepFt;
  const out: LonLat[] = [p.at(s0)];
  for (let i = 0; i < coords.length; i++) if (p.cum[i] > s0) out.push(coords[i]);
  return out;
}

// ---- RNG ---------------------------------------------------------------------
export class Rng {
  private s: number;
  private spare: number | null = null;
  constructor(seed: number) { this.s = seed >>> 0 || 1; }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  gauss(): number {
    if (this.spare != null) { const v = this.spare; this.spare = null; return v; }
    let u = 0, v = 0;
    while (u === 0) u = this.next();
    v = this.next();
    const r = Math.sqrt(-2 * Math.log(u));
    this.spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }
}

// ---- walker + GPS model -------------------------------------------------------
export interface GpsModel {
  /** Median reported horizontal accuracy in this park (m). */
  accMedM: number;
  /** Trial-to-trial spread of the accuracy level (log sd). */
  accTrialSd: number;
  /** Within-trial wander of reported accuracy (log sd) and its time constant. */
  accWanderSd: number;
  accTauS: number;
  /** Real error size relative to what the phone reports. Error per axis has
   *  sd = errScale * accuracy / 1.515 (1.515 sd = the 68% radius of a
   *  circular 2-D Gaussian). 1.0 = the phone's accuracy is honest. */
  errScale: number;
  /** Correlation time of the position error (s). */
  errTauS: number;
  /** Delivered fixes describe where the walker was this many seconds ago. */
  lagS: number;
  /** Per-fix chance a spike starts; spikes last spikeDurS, multiply the
   *  reported accuracy by spikeMult and add white error of that size. */
  spikeP: number;
  spikeMult: number;
  spikeDurS: number;
}

export const DEFAULT_GPS: GpsModel = {
  accMedM: 8, accTrialSd: 0.3, accWanderSd: 0.25, accTauS: 20,
  errScale: 0.8, errTauS: 10, lagS: 1, spikeP: 0.02, spikeMult: 2.2, spikeDurS: 3,
};

export interface Fix {
  t: number;
  pos: LonLat;
  accM: number;
  spike: boolean;
}

export interface Walk {
  path: Path;            // what the walker actually walks
  speedFtS: number;
  tEnd: number;          // reaches the end of `path`
  fixes: Fix[];
  truthAt(t: number): { s: number; pos: LonLat };
}

export function simulateWalk(
  pathCoords: LonLat[],
  gps: GpsModel,
  rng: Rng,
  opts: { dwellS?: number; speedMps?: number } = {},
): Walk {
  const path = new Path(pathCoords);
  const speedMps = opts.speedMps ?? Math.max(0.9, 1.3 + 0.1 * rng.gauss());
  const speedFtS = speedMps * FT_PER_M;
  const tEnd = path.total / speedFtS;
  const tStop = tEnd + (opts.dwellS ?? 25);
  const truthAt = (t: number) => {
    const s = Math.max(0, Math.min(path.total, t * speedFtS));
    return { s, pos: path.at(s) };
  };
  const accLevel = gps.accMedM * Math.exp(gps.accTrialSd * rng.gauss());
  const aAcc = Math.exp(-1 / gps.accTauS);
  const aErr = Math.exp(-1 / gps.errTauS);
  let u = gps.accWanderSd * rng.gauss();
  // Start the error at its stationary distribution.
  const sd0 = (gps.errScale * accLevel * FT_PER_M) / 1.515;
  let ex = sd0 * rng.gauss(), ey = sd0 * rng.gauss();
  let spikeLeft = 0;
  const fixes: Fix[] = [];
  for (let t = 1; t <= tStop; t++) {
    u = aAcc * u + Math.sqrt(1 - aAcc * aAcc) * gps.accWanderSd * rng.gauss();
    let accM = Math.max(3, accLevel * Math.exp(u));
    if (spikeLeft <= 0 && rng.next() < gps.spikeP) spikeLeft = gps.spikeDurS;
    const spike = spikeLeft > 0;
    if (spike) { spikeLeft--; accM *= gps.spikeMult; }
    const sd = (gps.errScale * accM * FT_PER_M) / 1.515;
    ex = aErr * ex + Math.sqrt(1 - aErr * aErr) * sd * rng.gauss();
    ey = aErr * ey + Math.sqrt(1 - aErr * aErr) * sd * rng.gauss();
    let jx = 0, jy = 0;
    if (spike) { jx = sd * rng.gauss(); jy = sd * rng.gauss(); }
    const truth = truthAt(t - gps.lagS).pos;
    fixes.push({ t, pos: offsetLL(truth, ex + jx, ey + jy), accM, spike });
  }
  return { path, speedFtS, tEnd, fixes, truthAt };
}

// ---- along-route smoother (proposed) -------------------------------------------
export class AlongSmoother {
  private buf: { along: number; w: number; t: number }[] = [];
  private weighted: boolean;
  private n: number;
  constructor(weighted: boolean, n = 3) { this.weighted = weighted; this.n = n; }
  reset(): void { this.buf = []; }
  push(along: number, accM: number, t: number): number {
    const last = this.buf[this.buf.length - 1];
    if (last && (t - last.t > 3 || Math.abs(along - last.along) > 150)) this.buf = [];
    const w = this.weighted ? 1 / Math.max(3, accM) ** 2 : 1;
    this.buf.push({ along, w, t });
    if (this.buf.length > this.n) this.buf.shift();
    let sw = 0, sa = 0;
    for (const b of this.buf) { sw += b.w; sa += b.w * b.along; }
    return sa / sw;
  }
}

// ---- Pharos navigation (arrival path of Navigate.update) ---------------------
export interface NavConfig {
  id: string;
  label: string;
  /** Outer/arrival radius: Navigate's 1.5x accuracy clamped 15-50, or fixed. */
  radius: "adaptive" | "fixed" | "gap";
  fixedRadiusFt: number;
  /** Non-final beacons: "along" = current precise mode (arrival.ts);
   *  "circle" = standard mode / pre-November builds (d <= radius). */
  intermediate: "along" | "circle";
  /** Final beacon: "circle" = today (d <= radius && finalArrivalAllowed);
   *  "along" = proposed (along-route reached, 2 fixes). */
  final: "circle" | "along";
  /** Proposed: extend the navigation polyline from the route end to the
   *  destination itself, final beacon at the destination. */
  destLeg: boolean;
  smoothing: "none" | "sma3" | "wsma3";
  /** "Reached" when within this many feet short of the beacon along the route. */
  innerAlongFt: number;
  /** Final beacon's "reached" window, if different from turns (lead that
   *  absorbs GPS lag + confirm fix + the walker's reaction). */
  finalInnerAlongFt?: number;
  /** Proposed safety net for the final beacon: also confirm when within this
   *  straight-line distance (2 fixes) -- catches route ends that hook back,
   *  where the along-route position never gets close enough. */
  finalBackupCircleFt?: number;
  /** Proposed spike gate: ignore a fix (for arrival decisions) whose route
   *  position moved faster than this many ft/s since the last accepted one,
   *  allowing for the reported accuracy; at most 3 in a row. */
  jumpGateFtPerS?: number;
  /** Two-stage: early heads-up this far out along the route (final only). */
  headsUpFt?: number;
}

export interface NavEvent {
  t: number;
  kind: "approach" | "arm" | "beacon" | "missed" | "offroute" | "backonroute" | "headsup" | "arrived";
  say: string;
  rule: string;
  values: Record<string, number | string | boolean | null>;
  beaconIdx: number;
}

export interface Plan {
  route: LonLat[];          // as planned (route.coords)
  destination: LonLat;      // trip.end
  beacons: LonLat[];
}

export function planBeacons(route: LonLat[]): LonLat[] {
  const tune = tuneDP(route, 5, { stepFt: 20, turnGain: TURN_GAIN, cornerThresholdDeg: CORNER_ANCHOR_DEG });
  return tune.result.beacons as LonLat[];
}

export class PharosNav {
  readonly cfg: NavConfig;
  readonly navCoords: LonLat[];
  readonly cum: number[];
  readonly total: number;
  readonly beacons: LonLat[];
  readonly beaconAlong: number[];
  readonly turns: BeaconTurn[];
  readonly events: NavEvent[] = [];
  readonly trace: Record<string, number | null>[] = [];
  beaconIdx = 1;
  arrived = false;
  arrivedAt: number | null = null;
  private lastProjAlong: number | null = null;
  private maxAlong = 0;
  private armedIdx = -1;
  private approachIdx = -1;
  private confirmer = new ArrivalConfirmer();
  private finalHits = 0;
  private offCount = 0;
  private lastOffAnnounce = -1e9;
  private missedCount = 0;
  private headsUpDone = false;
  private synced = false;
  private smoother: AlongSmoother | null;
  private gateAlong: number | null = null;
  private gateT = 0;
  private gateRejects = 0;
  rejectedFixes = 0;

  constructor(plan: Plan, cfg: NavConfig) {
    this.cfg = cfg;
    const routeEnd = plan.route[plan.route.length - 1];
    const gap = haversineFt(routeEnd, plan.destination);
    this.navCoords = cfg.destLeg && gap > 1 ? [...plan.route, plan.destination] : plan.route;
    this.cum = cumulativePolylineLengthsFt(this.navCoords);
    this.total = this.cum[this.cum.length - 1];
    // Destination rules (proposed): a leg shorter than LEG_REPLACE_FT
    // REPLACES the route-end beacon (two beacons a few feet apart only
    // delay the final one); a longer leg keeps the route-end beacon as the
    // "leave the path here" point.
    const LEG_REPLACE_FT = 40;
    this.beacons = !(cfg.destLeg && gap > 1) ? plan.beacons
      : gap < LEG_REPLACE_FT ? [...plan.beacons.slice(0, -1), plan.destination]
      : [...plan.beacons, plan.destination];
    this.beaconAlong = beaconAlongsFt(this.beacons, this.navCoords, this.cum);
    this.turns = beaconTurns(this.navCoords, this.cum, this.beaconAlong);
    this.smoother = cfg.smoothing === "none" ? null : new AlongSmoother(cfg.smoothing === "wsma3");
  }

  get last(): number { return this.beacons.length - 1; }

  radiusFt(accM: number): number {
    if (this.cfg.radius === "fixed") return this.cfg.fixedRadiusFt;
    if (this.cfg.radius === "gap") {
      // Two-stage proposal: flat outer radius on long gaps, shrinking to
      // half the gap to the nearest neighbouring beacon on tight zigzags so
      // neighbouring bubbles never overlap.
      const i = this.beaconIdx, a = this.beaconAlong;
      const prev = i > 0 ? a[i] - a[i - 1] : Infinity;
      const next = i < a.length - 1 ? a[i + 1] - a[i] : Infinity;
      return Math.max(8, Math.min(this.cfg.fixedRadiusFt, 0.5 * Math.min(prev, next)));
    }
    const a = accM * FT_PER_M * NAV.ARRIVAL_ACCURACY_MULTIPLIER;
    return Math.max(NAV.MIN_ARRIVAL_FT, Math.min(NAV.MAX_ARRIVAL_FT, a));
  }

  private emit(e: Omit<NavEvent, "beaconIdx">): void {
    this.events.push({ ...e, beaconIdx: this.beaconIdx });
  }

  update(fix: Fix): void {
    if (this.arrived) return;
    const t = fix.t;
    const accM = fix.accM;
    const R = this.radiusFt(accM);
    const innerR = Math.max(NAV.INNER_MIN_FT, Math.min(R, accM * FT_PER_M * NAV.INNER_ACCURACY_MULTIPLIER));

    if (!this.synced) {
      this.synced = true;
      const p0 = projectPointOntoPolylineFt(fix.pos, this.navCoords, this.cum, 0);
      if (p0.offRouteFt <= NAV.SNAP_MAX_OFFROUTE_FT) {
        let idx = 0;
        while (idx < this.last && this.beaconAlong[idx] < p0.distanceAlongRouteFt - NAV.PASSED_FT) idx++;
        if (idx > this.beaconIdx) { this.beaconIdx = idx; this.maxAlong = p0.distanceAlongRouteFt; }
      }
    }

    const prior = this.lastProjAlong ?? this.beaconAlong[this.beaconIdx] ?? null;
    const proj = projectPointOntoPolylineFt(fix.pos, this.navCoords, this.cum, prior);
    // effectiveUserPos: blend toward the polyline as accuracy degrades.
    let eff = fix.pos;
    if (proj.offRouteFt <= NAV.SNAP_MAX_OFFROUTE_FT && accM > NAV.SNAP_NO_SNAP_M) {
      const k = Math.min(1, (accM - NAV.SNAP_NO_SNAP_M) / (NAV.SNAP_FULL_SNAP_M - NAV.SNAP_NO_SNAP_M));
      eff = [fix.pos[0] + (proj.foot[0] - fix.pos[0]) * k, fix.pos[1] + (proj.foot[1] - fix.pos[1]) * k];
    }
    const onRoute = proj.offRouteFt <= NAV.SNAP_MAX_OFFROUTE_FT;
    if (this.cfg.jumpGateFtPerS != null && onRoute) {
      const a = proj.distanceAlongRouteFt;
      if (this.gateAlong != null) {
        const allow = this.cfg.jumpGateFtPerS * (t - this.gateT) + accM * FT_PER_M;
        if (Math.abs(a - this.gateAlong) > allow && this.gateRejects < 3) {
          this.gateRejects++;
          this.rejectedFixes++;
          this.trace.push({ t, accM, R, d: null, rawAlong: a, alongUsed: null, off: proj.offRouteFt, beaconIdx: this.beaconIdx, aheadFt: null, rejected: 1 });
          return;
        }
      }
      this.gateAlong = a;
      this.gateT = t;
      this.gateRejects = 0;
    }
    if (onRoute) {
      this.maxAlong = Math.max(this.maxAlong, proj.distanceAlongRouteFt);
      this.lastProjAlong = proj.distanceAlongRouteFt;
    }
    let alongUsed: number | null = onRoute ? proj.distanceAlongRouteFt : null;
    if (onRoute && this.smoother) alongUsed = this.smoother.push(proj.distanceAlongRouteFt, accM, t);

    const target = this.beacons[this.beaconIdx];
    const d = haversineFt(eff, target);
    const isFinal = this.beaconIdx === this.last;
    const along = this.beaconAlong[this.beaconIdx];
    const aheadFt = alongUsed != null ? along - alongUsed : null;

    this.trace.push({
      t, accM, R, d, rawAlong: proj.distanceAlongRouteFt, alongUsed, off: proj.offRouteFt,
      beaconIdx: this.beaconIdx, aheadFt,
    });

    this.checkOffRoute(t, proj.offRouteFt, accM);

    let confirmed = false;
    if (isFinal) {
      confirmed = this.checkFinal(t, d, R, aheadFt, proj, accM);
    } else {
      confirmed = this.checkTurn(t, d, R, innerR, aheadFt);
    }
    if (confirmed && !isFinal) {
      const confirmedIdx = this.beaconIdx;
      const turn = this.turns[confirmedIdx];
      let landed = this.beaconIdx + 1;
      const userAlong = onRoute ? proj.distanceAlongRouteFt : null;
      if (userAlong != null) {
        while (landed < this.last && this.beaconAlong[landed] <= userAlong + NAV.INNER_ALONG_FT) landed++;
      }
      const turnNow = this.cfg.intermediate === "along" && turn && turn.kind !== "straight"
        ? `${sentence(turn.phrase)} now. ` : "";
      this.beaconIdx = landed;
      this.armedIdx = -1;
      this.events.push({
        t, kind: "beacon", beaconIdx: confirmedIdx,
        say: `${turnNow}chime (beacon ${confirmedIdx} reached)`,
        rule: this.cfg.intermediate === "along"
          ? (aheadFt != null ? `along-route: ahead <= ${this.cfg.innerAlongFt} ft (or passed) on 2 fixes` : `fallback circle: d <= inner ${innerR.toFixed(0)} ft on 2 fixes`)
          : `circle: d <= radius ${R.toFixed(0)} ft`,
        values: { aheadFt: aheadFt == null ? null : +aheadFt.toFixed(1), dFt: +d.toFixed(1), radiusFt: +R.toFixed(1), accM: +accM.toFixed(1), landedOn: landed },
      });
    } else if (!isFinal) {
      this.checkMissed(t, proj, R, onRoute);
    }
  }

  private checkOffRoute(t: number, off: number, accM: number): void {
    const thr = Math.max(NAV.OFF_ROUTE_FT, Math.min(NAV.OFF_ROUTE_MAX_FT, accM * FT_PER_M * NAV.OFF_ROUTE_ACCURACY_MULTIPLIER));
    if (off > thr) {
      this.offCount++;
      if (this.offCount === NAV.OFF_ROUTE_FIXES && t - this.lastOffAnnounce > 30) {
        this.lastOffAnnounce = t;
        this.emit({ t, kind: "offroute", say: `You appear to be off route. ${Math.round(off)} feet from the path.`,
          rule: `off-route: offset > max(40, min(90, 1.5 x acc)) = ${thr.toFixed(0)} ft on 2 fixes`,
          values: { offFt: +off.toFixed(1), thresholdFt: +thr.toFixed(1), accM: +accM.toFixed(1) } });
      }
    } else {
      if (this.offCount >= NAV.OFF_ROUTE_FIXES) {
        this.emit({ t, kind: "backonroute", say: "Back on route.", rule: `offset <= ${thr.toFixed(0)} ft`, values: { offFt: +off.toFixed(1) } });
      }
      this.offCount = 0;
    }
  }

  private checkTurn(t: number, d: number, R: number, innerR: number, aheadFt: number | null): boolean {
    if (this.cfg.intermediate === "circle") return d <= R;
    const idx = this.beaconIdx;
    const turn = this.turns[idx];
    const speaksTurn = turn != null && turn.kind !== "straight";
    if (speaksTurn && this.approachIdx !== idx && aheadFt != null) {
      const approachFt = Math.max(NAV.APPROACH_MIN_FT, NAV.DEFAULT_SPEED_MPS * FT_PER_M * NAV.APPROACH_SEC);
      if (aheadFt > R && aheadFt <= approachFt) {
        this.approachIdx = idx;
        this.emit({ t, kind: "approach", say: `${sentence(turn.phrase)} in about ${Math.round(aheadFt / 5) * 5} feet.`,
          rule: `approach cue: radius < ahead <= ${approachFt.toFixed(0)} ft`,
          values: { aheadFt: +aheadFt.toFixed(1), radiusFt: +R.toFixed(1) } });
      }
    }
    const inOuter = d <= R || (aheadFt != null && Math.abs(aheadFt) <= R);
    if (inOuter && this.armedIdx !== idx && (aheadFt == null || aheadFt >= -NAV.PASSED_FT)) {
      this.armedIdx = idx;
      if (speaksTurn) {
        this.emit({ t, kind: "arm", say: turn.kind === "uturn" ? "U-turn coming up." : `${sentence(turn.side!)} turn coming up.`,
          rule: `outer bubble: d or |ahead| <= radius ${R.toFixed(0)} ft (1.5 x acc, 15-50)`,
          values: { dFt: +d.toFixed(1), aheadFt: aheadFt == null ? null : +aheadFt.toFixed(1), radiusFt: +R.toFixed(1) } });
      }
    }
    // arrival.ts with the configured "reached" window.
    if (aheadFt != null) {
      const reached = aheadFt <= this.cfg.innerAlongFt && aheadFt >= -R;
      const passed = this.armedIdx === idx && aheadFt < -NAV.PASSED_FT && d > R;
      if (this.cfg.innerAlongFt === NAV.INNER_ALONG_FT) {
        return this.confirmer.update(idx, { aheadFt, distFt: d, innerRadiusFt: innerR, arrivalRadiusFt: R, passedFt: NAV.PASSED_FT, armed: this.armedIdx === idx });
      }
      // Same logic as ArrivalConfirmer with a different inner window.
      const fake = reached || passed ? -1e9 : 1e9;
      return this.confirmer.update(idx, { aheadFt: fake, distFt: d, innerRadiusFt: innerR, arrivalRadiusFt: 1e12, passedFt: NAV.PASSED_FT, armed: false });
    }
    return this.confirmer.update(idx, { aheadFt: null, distFt: d, innerRadiusFt: innerR, arrivalRadiusFt: R, passedFt: NAV.PASSED_FT, armed: this.armedIdx === idx });
  }

  private checkMissed(t: number, proj: { distanceAlongRouteFt: number; offRouteFt: number }, R: number, onRoute: boolean): void {
    if (!onRoute) { this.missedCount = 0; return; }
    const userAlong = proj.distanceAlongRouteFt;
    if (userAlong - this.beaconAlong[this.beaconIdx] <= R) { this.missedCount = 0; return; }
    if (++this.missedCount < NAV.MISSED_BEACON_FIXES) return;
    this.missedCount = 0;
    const missed = this.beaconIdx;
    let landed = this.beaconIdx + 1;
    while (landed < this.last && this.beaconAlong[landed] <= userAlong + R) landed++;
    this.beaconIdx = landed;
    this.emit({ t, kind: "missed", say: `Passed beacon ${missed}. Continuing to beacon ${landed}.`,
      rule: `missed: walker > radius ${R.toFixed(0)} ft past the beacon on 3 fixes`,
      values: { pastFt: +(userAlong - this.beaconAlong[missed]).toFixed(1) } });
  }

  private checkFinal(t: number, d: number, R: number, aheadFt: number | null, proj: { distanceAlongRouteFt: number; offRouteFt: number }, accM: number): boolean {
    const fire = (rule: string, values: NavEvent["values"]) => {
      this.arrived = true;
      this.arrivedAt = t;
      this.emit({ t, kind: "arrived", say: "You have arrived at your destination.", rule, values });
      return true;
    };
    if (this.cfg.headsUpFt != null && !this.headsUpDone && aheadFt != null && aheadFt <= this.cfg.headsUpFt) {
      this.headsUpDone = true;
      this.emit({ t, kind: "headsup", say: `Destination ahead, about ${Math.max(5, Math.round(aheadFt / 5) * 5)} feet.`,
        rule: `two-stage heads-up: ahead <= ${this.cfg.headsUpFt} ft`, values: { aheadFt: +aheadFt.toFixed(1) } });
    }
    if (this.cfg.final === "circle") {
      // finalArrivalAllowed (non-loop)
      let allowed = true;
      if (proj.offRouteFt <= NAV.SNAP_MAX_OFFROUTE_FT) {
        allowed = this.total - proj.distanceAlongRouteFt <= Math.max(2 * R, 100);
      }
      if (d <= R && allowed) {
        return fire(`final circle: d <= radius ${R.toFixed(0)} ft (${this.cfg.radius === "adaptive" ? `1.5 x ${accM.toFixed(1)} m, clamped 15-50` : "fixed"}) and within max(2R,100) ft of the route end`,
          { dFt: +d.toFixed(1), radiusFt: +R.toFixed(1), accM: +accM.toFixed(1) });
      }
      return false;
    }
    // Proposed along-route final.
    if (aheadFt == null) {
      // Far off the polyline: fixed 25 ft circle fallback.
      if (d <= 25) return fire("final fallback circle: d <= 25 ft (no usable route position)", { dFt: +d.toFixed(1) });
      return false;
    }
    // Sideways guard on the open last leg -- except at/after the end of the
    // polyline, where "offset" is really distance PAST the end (the walker
    // overshot), which must count as reached, not as off to the side.
    const atEnd = proj.distanceAlongRouteFt >= this.total - 1;
    const lateralOk = proj.offRouteFt <= 30 || atEnd;
    const win = this.cfg.finalInnerAlongFt ?? this.cfg.innerAlongFt;
    const backup = this.cfg.finalBackupCircleFt != null && d <= this.cfg.finalBackupCircleFt;
    if ((aheadFt <= win && lateralOk) || backup) this.finalHits++;
    else this.finalHits = 0;
    if (this.finalHits >= 2) {
      return fire(`final along-route: ahead <= ${win} ft and offset <= 30 ft${this.cfg.finalBackupCircleFt != null ? ` (or d <= ${this.cfg.finalBackupCircleFt} ft)` : ""} on 2 fixes${this.cfg.smoothing !== "none" ? ` (${this.cfg.smoothing} smoothed)` : ""}`,
        { aheadFt: +aheadFt.toFixed(1), offFt: +proj.offRouteFt.toFixed(1), accM: +accM.toFixed(1) });
    }
    return false;
  }
}

// ---- Soundscape reference model -----------------------------------------------
/** Soundscape-style arrival: a simple per-fix Kalman filter on position
 *  (process noise sigma 3 m/s, measurement noise = reported accuracy), and
 *  "arrived" when the filtered position is within 25 ft (7.62 m, the radius
 *  used in the test) of the destination itself. */
export function soundscapeArrival(fixes: Fix[], dest: LonLat, radiusFt = 25, sigmaMps = 3): number | null {
  let est: LonLat | null = null;
  let varM2 = 0;
  for (const f of fixes) {
    if (!est) { est = f.pos; varM2 = f.accM ** 2; }
    else {
      varM2 += sigmaMps ** 2;
      const k = varM2 / (varM2 + f.accM ** 2);
      est = [est[0] + k * (f.pos[0] - est[0]), est[1] + k * (f.pos[1] - est[1])];
      varM2 = (1 - k) * varM2;
    }
    if (haversineFt(est, dest) <= radiusFt) return f.t;
  }
  return null;
}
