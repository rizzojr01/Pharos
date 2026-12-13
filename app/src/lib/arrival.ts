/**
 * When does a beacon count as reached? (precise turn cues, non-final beacons)
 *
 * Field report (Nov 2026): beacons -- and "Turn ... now" at corners -- were
 * confirmed well before the walker got there. The old test confirmed as soon
 * as ANY fix fell inside a circle around the beacon whose radius tracks GPS
 * accuracy (33 ft at 10 m, 49 ft at 15 m). The first fix inside a circle
 * always comes on the approach, so arrival ran about one radius early; with
 * typical city noise "Turn right now" came 40-120 ft before the corner.
 *
 * The walker's position ALONG the route (projection onto the polyline) has
 * no such bias: it drops the sideways GPS error entirely, and its along-track
 * error is as likely late as early. So while that position is usable:
 *
 *   - reached: within INNER_ALONG_FT short of the beacon, or up to one
 *     arrival radius past it;
 *   - passed:  armed (the outer bubble was entered) and now clearly past the
 *     beacon and out of its circle -- the turn happened even though no fix
 *     landed at the beacon itself;
 *
 * and either must hold on ARRIVAL_CONFIRM_FIXES consecutive fixes for the
 * same beacon, so one noisy fix that jumps ahead cannot fire it. Costs about
 * one fix (~5 ft at walking pace) of latency.
 *
 * Without a usable along-route position (no projection, or the walker is far
 * off the polyline) we fall back to the GPS circle, as before.
 */

/** "At the beacon" along the route: this far short of it counts. */
export const INNER_ALONG_FT = 10;
/** Consecutive fixes that must agree before a beacon is confirmed. */
export const ARRIVAL_CONFIRM_FIXES = 2;

export interface ArrivalFix {
  /** Along-route feet from the walker to the beacon (+ = still ahead), or
   *  null when there is no usable projection. */
  aheadFt: number | null;
  /** Straight-line feet from the walker's position to the beacon. */
  distFt: number;
  /** GPS-circle radius for the fallback test. */
  innerRadiusFt: number;
  /** Outer (arming) radius; also how far past the beacon still counts. */
  arrivalRadiusFt: number;
  /** Along-route feet past the beacon that count as "clearly past". */
  passedFt: number;
  /** The walker entered this beacon's outer bubble on the way in. */
  armed: boolean;
}

/** Per-trip state: consecutive agreeing fixes for the current target. */
export class ArrivalConfirmer {
  private idx = -1;
  private hits = 0;

  reset(): void {
    this.idx = -1;
    this.hits = 0;
  }

  /** Consecutive agreeing fixes so far, and for which beacon (read-only;
   *  test-mode fix records). */
  get state(): { idx: number; hits: number } {
    return { idx: this.idx, hits: this.hits };
  }

  /** Feed one position fix while beacon `idx` is the target; true when it
   *  counts as reached. */
  update(idx: number, f: ArrivalFix): boolean {
    if (f.aheadFt == null) return f.distFt <= f.innerRadiusFt;
    const reached = f.aheadFt <= INNER_ALONG_FT && f.aheadFt >= -f.arrivalRadiusFt;
    const passed = f.armed && f.aheadFt < -f.passedFt && f.distFt > f.arrivalRadiusFt;
    if (!reached && !passed) {
      if (idx === this.idx) this.hits = 0;
      return false;
    }
    this.hits = idx === this.idx ? this.hits + 1 : 1;
    this.idx = idx;
    return this.hits >= ARRIVAL_CONFIRM_FIXES;
  }
}
