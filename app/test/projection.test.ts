import { describe, expect, it } from "vitest";

import {
  cumulativePolylineLengthsFt,
  pointAtAlongFt,
  projectPointOntoPolylineFt,
} from "../src/lib/crossings";
import type { LonLat } from "../src/lib/beacon";
import spurFixture from "./fixtures/cp-loop-spurs.json";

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

// --------------------------------------------------------------------------
// N1 (field-test regression): "Returning to beacon 41... 38... 36" and
// "Passed beacon 26, continuing to 60" on a loop the walker never turned
// back on. Root cause: ranking near-tie candidates by along-route distance
// from the prior ALONE made the clamped end of the segment just walked win
// every time (it sits exactly at the prior), so on OSM's short segments the
// projection crept ~20 ft behind the walker. At an out-and-back spur that
// lag put the outbound copy inside the tie window, and the projection slid
// backwards down it, tripping backtrack and then missed-beacon self-heal.
// These walks feed each projection back in as the next prior, exactly as
// Navigate's update() does, and check the projection keeps up.
// --------------------------------------------------------------------------

/** The N1 route itself (see the fixture's _note). */
const CP_LOOP = spurFixture.coords as unknown as LonLat[];
const CP_STOPS = spurFixture.waypoints as unknown as LonLat[];

const STEP_FT = 1.4 * 3.28084; // one fix per second at walking pace

interface WalkStats {
  maxLagFt: number;
  maxLeadFt: number;
  /** Fixes whose projection sat more than 30 ft behind peak progress --
   *  the regression Navigate's backtrack check acts on. */
  behindPeakFixes: number;
}

/** Walk `coords` start to end at STEP_FT per fix, optionally with seeded,
 *  temporally correlated GPS noise (AR(1), roughly `noiseM` metres). */
function walkRoute(coords: LonLat[], noiseM = 0, seed = 1): WalkStats {
  const cum = cumulativePolylineLengthsFt(coords);
  const total = cum[cum.length - 1];
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () =>
    Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  let nx = 0;
  let ny = 0;
  // Navigate's prior before the first projection is beacon 0, at along 0.
  let prior: number | null = 0;
  let peak = 0;
  const stats: WalkStats = { maxLagFt: 0, maxLeadFt: 0, behindPeakFixes: 0 };
  for (let along = 0; along <= total; along += STEP_FT) {
    const truth = pointAtAlongFt(coords, cum, along);
    nx = 0.8 * nx + 0.6 * gauss() * noiseM;
    ny = 0.8 * ny + 0.6 * gauss() * noiseM;
    const pt: LonLat = [
      truth[0] + nx / (111320 * Math.cos((truth[1] * Math.PI) / 180)),
      truth[1] + ny / 111320,
    ];
    const p = projectPointOntoPolylineFt(pt, coords, cum, prior);
    const err = p.distanceAlongRouteFt - along;
    stats.maxLagFt = Math.max(stats.maxLagFt, -err);
    stats.maxLeadFt = Math.max(stats.maxLeadFt, err);
    peak = Math.max(peak, p.distanceAlongRouteFt);
    if (peak - p.distanceAlongRouteFt > 30) stats.behindPeakFixes++;
    prior = p.distanceAlongRouteFt;
  }
  return stats;
}

/** OSM-style out-and-back spur: 300 ft north in 10 ft segments, back down
 *  the identical vertices, then 300 ft east. */
function spurRoute(): LonLat[] {
  const ftLat = 1 / 364000;
  const ftLon = 1 / (364000 * Math.cos((40.77 * Math.PI) / 180));
  const out: LonLat[] = [];
  for (let f = 0; f <= 300; f += 10) out.push([-73.97, 40.77 + f * ftLat]);
  for (let f = 290; f >= 0; f -= 10) out.push([-73.97, 40.77 + f * ftLat]);
  for (let f = 10; f <= 300; f += 10) out.push([-73.97 + f * ftLon, 40.77]);
  return out;
}

describe("projection keeps up with a walker (N1)", () => {
  it("does not lag behind on short segments", () => {
    const stats = walkRoute(spurRoute());
    expect(stats.maxLagFt).toBeLessThan(10);
    expect(stats.maxLeadFt).toBeLessThan(10);
  });

  it("follows the return leg of an out-and-back spur", () => {
    expect(walkRoute(spurRoute()).behindPeakFixes).toBe(0);
  });

  it("tracks the real Central Park loop from the N1 report", () => {
    const stats = walkRoute(CP_LOOP);
    expect(stats.maxLagFt).toBeLessThan(10);
    expect(stats.behindPeakFixes).toBe(0);
  });

  it("stays on the real loop under ~4 m of correlated GPS noise", () => {
    for (const seed of [11, 22, 33]) {
      const stats = walkRoute(CP_LOOP, 4, seed);
      // Noise moves the projection around, but it must never latch onto a
      // far copy of the pavement (a jump of hundreds of feet).
      expect(stats.maxLagFt).toBeLessThan(100);
      expect(stats.maxLeadFt).toBeLessThan(100);
      expect(stats.behindPeakFixes).toBeLessThanOrEqual(5);
    }
  });

  it("keeps the loop's named stops in walking order", () => {
    const cum = cumulativePolylineLengthsFt(CP_LOOP);
    let prior: number | null = 0;
    const alongs = CP_STOPS.map((w) => {
      // Stops are place centroids, so they can sit tens of feet off the path.
      const p = projectPointOntoPolylineFt(w, CP_LOOP, cum, prior);
      prior = p.distanceAlongRouteFt;
      return prior;
    });
    expect(alongs[1]).toBeGreaterThan(alongs[0]);
  });
});
