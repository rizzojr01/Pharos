/**
 * Count-constrained greedy placement, shared by run_constrained_beacons.mts
 * (research outputs) and gen_compare_page.mts (public page's "Match Russ's N"
 * mode): sweep the app's (angle x min-spacing) grid and keep the combo whose
 * beacon count is closest to targetN (exact when reachable), tie-broken by
 * smaller drift.
 */
import {
  chordDriftFt,
  enforceMinSpacing,
  placeBeacons,
  type BeaconResult,
  type LonLat,
} from "../app/src/lib/beacon.ts";

export interface ConstrainedPick {
  angleDeg: number;
  minSpacingFt: number | null;
  driftFt: number;
  beaconCount: number;
  result: BeaconResult;
}

export function constrainedPlace(
  coords: readonly LonLat[],
  targetN: number,
  stepFt = 20,
): ConstrainedPick {
  const spacings: (number | null)[] = [null];
  for (let s = 10; s <= 1200; s += 10) spacings.push(s);

  let best: ConstrainedPick | null = null;
  for (let ang = 0.5; ang <= 90; ang += 0.5) {
    const base = placeBeacons(coords, ang, stepFt, null);
    for (const ms of spacings) {
      const r = ms == null ? base : enforceMinSpacing(base, ms);
      const cand: ConstrainedPick = {
        angleDeg: ang,
        minSpacingFt: ms,
        driftFt: chordDriftFt(r.samples, r.indices),
        beaconCount: r.beacons.length,
        result: r,
      };
      if (better(cand, best, targetN)) best = cand;
      // min-spacing only ever removes beacons; once we're below target,
      // larger spacings can't help.
      if (r.beacons.length < targetN) break;
    }
  }
  return best!;
}

function better(
  a: ConstrainedPick,
  b: ConstrainedPick | null,
  targetN: number,
): boolean {
  if (!b) return true;
  const da = Math.abs(a.beaconCount - targetN);
  const db = Math.abs(b.beaconCount - targetN);
  if (da !== db) return da < db;
  return a.driftFt < b.driftFt;
}
