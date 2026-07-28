import { describe, expect, it } from "vitest";

import {
  cumulativePolylineLengthsFt,
  projectPointOntoPolylineFt,
} from "../src/lib/crossings";
import type { LonLat } from "../src/lib/beacon";

// ~40.77N Manhattan-ish. 0.001 deg lon ~ 277 ft, 0.001 deg lat ~ 365 ft.
const A: LonLat = [-73.97, 40.77];
const B: LonLat = [-73.966, 40.77]; // ~1,100 ft east of A

/** Out-and-back: the A-B pavement appears twice (outbound + return). */
const FOLD: LonLat[] = [A, B, A];
const FOLD_CUM = cumulativePolylineLengthsFt(FOLD);
const FOLD_TOTAL = FOLD_CUM[FOLD_CUM.length - 1];

/** A point ~35 ft north of the midpoint of the A-B pavement: equidistant
 *  from the outbound and return copies. */
const MID_OFF: LonLat = [-73.968, 40.7701];

describe("projectPointOntoPolylineFt continuity prior", () => {
  it("defaults to the first (outbound) copy without a prior", () => {
    const p = projectPointOntoPolylineFt(MID_OFF, FOLD, FOLD_CUM);
    expect(p.distanceAlongRouteFt).toBeLessThan(FOLD_TOTAL / 2);
  });

  it("stays on the outbound copy with an outbound prior", () => {
    const p = projectPointOntoPolylineFt(MID_OFF, FOLD, FOLD_CUM, 400);
    expect(p.distanceAlongRouteFt).toBeLessThan(FOLD_TOTAL / 2);
  });

  it("follows the return copy with a return-leg prior", () => {
    const prior = FOLD_TOTAL - 400;
    const p = projectPointOntoPolylineFt(MID_OFF, FOLD, FOLD_CUM, prior);
    expect(p.distanceAlongRouteFt).toBeGreaterThan(FOLD_TOTAL / 2);
    // Same pavement: the offset must be identical to the outbound pick.
    const noPrior = projectPointOntoPolylineFt(MID_OFF, FOLD, FOLD_CUM);
    expect(p.offRouteFt).toBeCloseTo(noPrior.offRouteFt, 6);
    // And the two copies mirror around the turnaround.
    expect(p.distanceAlongRouteFt).toBeCloseTo(
      FOLD_TOTAL - noPrior.distanceAlongRouteFt,
      0,
    );
  });

  it("tracks a walk through the turnaround monotonically", () => {
    // Walk A -> B -> A in 11 steps, feeding each projection's along back
    // in as the next prior (as Navigate does). The along must strictly
    // increase through the fold instead of reflecting back down.
    const alongs: number[] = [];
    let prior: number | null = null;
    const leg = [0, 0.25, 0.5, 0.75, 1, 0.75, 0.5, 0.25, 0];
    for (const t of leg) {
      const pt: LonLat = [A[0] + t * (B[0] - A[0]), 40.77005];
      const p = projectPointOntoPolylineFt(pt, FOLD, FOLD_CUM, prior);
      prior = p.distanceAlongRouteFt;
      alongs.push(p.distanceAlongRouteFt);
    }
    for (let i = 1; i < alongs.length; i++) {
      expect(alongs[i]).toBeGreaterThanOrEqual(alongs[i - 1] - 1);
    }
    expect(alongs[alongs.length - 1]).toBeGreaterThan(FOLD_TOTAL * 0.9);
  });

  it("still reports genuine backtracking on the same leg", () => {
    // Reverse a few steps early in the outbound leg: with the prior at the
    // farthest point reached, the projection must follow along back DOWN on
    // the outbound copy (the return copy is ~1,800 ft forward and loses even
    // against the penalized backward step), so backtrack detection still sees
    // genuine regression.
    const p1 = projectPointOntoPolylineFt(
      [-73.969, 40.77005],
      FOLD,
      FOLD_CUM,
      null,
    );
    const p2 = projectPointOntoPolylineFt(
      [-73.9695, 40.77005],
      FOLD,
      FOLD_CUM,
      p1.distanceAlongRouteFt,
    );
    expect(p2.distanceAlongRouteFt).toBeLessThan(p1.distanceAlongRouteFt);
    expect(p2.distanceAlongRouteFt).toBeLessThan(FOLD_TOTAL / 2);
  });

  it("never lets the prior override a clearly nearer segment", () => {
    // L-shaped route: east leg then north leg. A point 5 ft off the east
    // leg must project there even when the prior sits on the north leg --
    // the offsets differ by far more than the tolerance.
    const L: LonLat[] = [A, B, [-73.966, 40.774]];
    const cum = cumulativePolylineLengthsFt(L);
    const nearEastLeg: LonLat = [-73.968, 40.770014]; // ~5 ft north of leg 1
    const priorOnNorthLeg = cum[1] + 900;
    const p = projectPointOntoPolylineFt(nearEastLeg, L, cum, priorOnNorthLeg);
    expect(p.segmentIdx).toBe(0);
    expect(p.distanceAlongRouteFt).toBeLessThan(cum[1]);
  });
});
