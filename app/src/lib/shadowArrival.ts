/**
 * Shadow arrival confirmers for test mode (plan.md T2.3).
 *
 * Why: the dropdown (T2.2/T2.4) lets ONE GPS strategy drive navigation per
 * walk, but the question the field tests ask is "where would each method
 * have fired 'Turn left now'?". In shadow mode every strategy already runs
 * on every fix; this module gives each non-selected one its own copy of
 * the arrival logic (its own target beacon, armed state and
 * lib/arrival.ts ArrivalConfirmer), fed from that strategy's position, and
 * reports when it WOULD confirm a beacon. Navigate logs that as a
 * `shadow_confirm` event (strategy, beaconIdx, aheadFt), so one walk yields
 * turn-trigger distances for all seven methods.
 *
 * It never affects navigation: no speech, audio, haptics or beacon index.
 *
 * The rules mirror Navigate.svelte's confirm path (checkTurnBubbles,
 * finalArrivalAllowed, the fast-forward landing), with Navigate's numbers
 * passed in per fix so they can't drift:
 *   - precise turn cues: outer bubble arms (approach from behind only),
 *     then ArrivalConfirmer (reached along the route, or armed and clearly
 *     past, on 2 consecutive fixes; GPS circle without a usable projection);
 *   - standard cues: inside the arrival radius;
 *   - final beacon: inside the arrival radius and near the end along the
 *     route (loops: after walking LOOP_MIN_PROGRESS of it);
 *   - after a confirm the target fast-forwards past beacons the walker is
 *     already at, as Navigate does.
 * Each tracker follows its own target, so a lagging method confirms a
 * beacon after navigation has moved on, which is exactly the delay we want
 * to see. When navigation's target moves back (backtrack) the tracker
 * follows it; on a re-route Navigate starts fresh trackers.
 */

import { ArrivalConfirmer, INNER_ALONG_FT } from "./arrival.ts";
import { haversineFt, type LonLat } from "./beacon.ts";

/** What Navigate knows this fix, shared by every tracker. */
export interface ShadowEnv {
  beacons: readonly LonLat[];
  beaconAlongFts: readonly number[];
  arrivalRadiusFt: number;
  innerRadiusFt: number;
  passedFt: number;
  /** Navigate's SNAP_MAX_OFFROUTE_FT: beyond it the projection is a guess. */
  maxOffRouteFt: number;
  routeTotalFt: number;
  /** Loop-like route and the share of it that must be walked first. */
  loopLike: boolean;
  loopMinProgress: number;
  precise: boolean;
  /** Navigation's current target (for resync). */
  navIdx: number;
}

/** One strategy's view this fix. */
export interface ShadowInput {
  pos: LonLat;
  /** The strategy position's projection onto the route, or null. */
  proj: { alongFt: number; offRouteFt: number } | null;
}

export interface ShadowConfirm {
  beaconIdx: number;
  aheadFt: number | null;
  distFt: number;
  rule: "along" | "circle" | "final";
}

export class ShadowArrivalTracker {
  private idx: number;
  private armedIdx = -1;
  private maxAlongFt = 0;
  private lastNavIdx: number;
  private readonly confirmer = new ArrivalConfirmer();

  constructor(startIdx: number) {
    this.idx = startIdx;
    this.lastNavIdx = startIdx;
  }

  get targetIdx(): number {
    return this.idx;
  }

  /** Back to navigation's target (re-route, backtrack). */
  resync(idx: number): void {
    this.idx = idx;
    this.armedIdx = -1;
    this.confirmer.reset();
  }

  /** Feed one fix; returns the confirm this fix would have caused. */
  update(input: ShadowInput, env: ShadowEnv): ShadowConfirm | null {
    const total = env.beacons.length;
    if (!total) return null;
    // Navigation's target moved BACK (backtrack): follow it. A tracker that
    // is merely ahead of (or behind) navigation keeps its own target.
    const wentBack = env.navIdx < this.lastNavIdx;
    this.lastNavIdx = env.navIdx;
    if (wentBack && env.navIdx < this.idx) this.resync(env.navIdx);
    if (this.idx >= total) return null; // arrived in this tracker's view
    const target = env.beacons[this.idx];
    const d = haversineFt(input.pos, target);
    const onRoute = input.proj != null && input.proj.offRouteFt <= env.maxOffRouteFt;
    if (onRoute) this.maxAlongFt = Math.max(this.maxAlongFt, input.proj!.alongFt);
    const along = env.beaconAlongFts[this.idx];
    const aheadFt = onRoute && along != null ? along - input.proj!.alongFt : null;
    const isFinal = this.idx === total - 1;

    let confirmed: boolean;
    let rule: ShadowConfirm["rule"];
    if (isFinal) {
      rule = "final";
      confirmed = d <= env.arrivalRadiusFt && this.finalAllowed(input.proj, env);
    } else if (!env.precise) {
      rule = "circle";
      confirmed = d <= env.arrivalRadiusFt;
    } else {
      rule = aheadFt == null ? "circle" : "along";
      const inOuter = d <= env.arrivalRadiusFt || (aheadFt != null && Math.abs(aheadFt) <= env.arrivalRadiusFt);
      if (inOuter && this.armedIdx !== this.idx && (aheadFt == null || aheadFt >= -env.passedFt)) {
        this.armedIdx = this.idx;
      }
      confirmed = this.confirmer.update(this.idx, {
        aheadFt,
        distFt: d,
        innerRadiusFt: env.innerRadiusFt,
        arrivalRadiusFt: env.arrivalRadiusFt,
        passedFt: env.passedFt,
        armed: this.armedIdx === this.idx,
      });
    }
    if (!confirmed) return null;
    const out: ShadowConfirm = { beaconIdx: this.idx, aheadFt, distFt: d, rule };
    if (isFinal) {
      this.idx = total; // done; resyncs only if navigation goes back
      return out;
    }
    // Fast-forward landing, as Navigate: first beacon the walker isn't at.
    let landed = this.idx + 1;
    const userAlong = onRoute ? input.proj!.alongFt : null;
    if (userAlong != null) {
      while (landed < total - 1 && env.beaconAlongFts[landed] <= userAlong + INNER_ALONG_FT) landed++;
    }
    this.idx = landed;
    this.armedIdx = -1;
    return out;
  }

  private finalAllowed(proj: ShadowInput["proj"], env: ShadowEnv): boolean {
    if (!proj || env.routeTotalFt <= 0) return true;
    if (proj.offRouteFt > env.maxOffRouteFt) return !env.loopLike;
    const nearEnd = env.routeTotalFt - proj.alongFt <= Math.max(2 * env.arrivalRadiusFt, 100);
    if (!nearEnd) return false;
    if (env.loopLike && this.maxAlongFt < env.loopMinProgress * env.routeTotalFt) return false;
    return true;
  }
}
