import { describe, expect, it } from "vitest";

import { cumulativePolylineLengthsFt, pointAtAlongFt } from "../src/lib/crossings";
import {
  ANCHOR_MAX_OFFROUTE_FT,
  GPS_BAD_ACC_M,
  GPS_STALE_MS,
  JUMP_MIN_FT,
  MISTRUST_MAX_MS,
  STEPS_MAX_FT,
  STEPS_MAX_MS,
  fuseAlongRoute,
  initialStepsState,
  type GpsProj,
} from "../src/lib/pedometer";
import type { LonLat } from "../src/lib/beacon";

const T0 = 1_000_000;

function gps(over: Partial<GpsProj> = {}): GpsProj {
  return { alongFt: 100, offRouteFt: 10, accuracyM: 8, atMs: T0, ...over };
}

describe("fuseAlongRoute", () => {
  it("fresh accurate fix wins and re-anchors", () => {
    const r = fuseAlongRoute(initialStepsState(), gps(), 50, T0);
    expect(r.source).toBe("gps");
    expect(r.state.anchorAlongFt).toBe(100);
    expect(r.state.anchorPedoFt).toBe(50);
  });

  it("no anchor and no GPS reports none", () => {
    const r = fuseAlongRoute(initialStepsState(), null, 50, T0);
    expect(r.source).toBe("none");
  });

  it("dropout substitutes anchor + walked distance", () => {
    let s = fuseAlongRoute(initialStepsState(), gps(), 50, T0).state;
    // GPS goes silent; user walks 120 ft.
    const r = fuseAlongRoute(s, gps(), 170, T0 + GPS_STALE_MS + 1000);
    expect(r.source).toBe("steps");
    expect(r.alongFt).toBe(220); // 100 + 120
  });

  it("stationary dropout holds position (zero walked)", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 50, T0).state;
    const r = fuseAlongRoute(s, gps(), 50, T0 + 10_000);
    expect(r.source).toBe("steps");
    expect(r.alongFt).toBe(100);
  });

  it("inaccurate fix is treated like a dropout", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 50, T0).state;
    const bad = gps({ accuracyM: GPS_BAD_ACC_M + 20, atMs: T0 + 2000, alongFt: 400 });
    const r = fuseAlongRoute(s, bad, 80, T0 + 2000);
    expect(r.source).toBe("steps");
    expect(r.alongFt).toBe(130); // 100 + 30 walked
  });

  it("substitution degrades to none past the distance bound", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    const r = fuseAlongRoute(s, gps(), STEPS_MAX_FT + 50, T0 + 30_000);
    expect(r.source).toBe("none");
  });

  it("substitution degrades to none past the time bound", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    const r = fuseAlongRoute(s, gps(), 100, T0 + STEPS_MAX_MS + 1);
    expect(r.source).toBe("none");
  });

  it("multipath jump is overridden by steps", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    // Walked 30 ft but GPS claims +300 ft along: implausible.
    const jump = gps({ alongFt: 400, atMs: T0 + 2000 });
    const r = fuseAlongRoute(s, jump, 30, T0 + 2000);
    expect(r.source).toBe("steps");
    expect(r.alongFt).toBe(130);
    expect(r.state.mistrustSinceMs).not.toBeNull();
  });

  it("small disagreement within threshold trusts GPS", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    const near = gps({ alongFt: 100 + JUMP_MIN_FT - 10, atMs: T0 + 2000 });
    const r = fuseAlongRoute(s, near, 30, T0 + 2000);
    expect(r.source).toBe("gps");
  });

  it("persistent disagreement hands back to GPS", () => {
    let s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    const jump = (at: number) => gps({ alongFt: 500, atMs: at });
    let r = fuseAlongRoute(s, jump(T0 + 2000), 10, T0 + 2000);
    expect(r.source).toBe("steps");
    r = fuseAlongRoute(r.state, jump(T0 + 2000 + MISTRUST_MAX_MS + 1), 10,
      T0 + 2000 + MISTRUST_MAX_MS + 1);
    expect(r.source).toBe("gps");
    expect(r.state.anchorAlongFt).toBe(500); // re-anchored to reality
  });

  it("clean intervals teach the stride scale toward the true ratio", () => {
    // Walker's true gps/pedometer ratio is 0.7 (short strides): every
    // 100 raw pedometer ft covers only 70 route ft.
    let s = fuseAlongRoute(initialStepsState(), gps({ alongFt: 0 }), 0, T0).state;
    let pedo = 0;
    let along = 0;
    for (let i = 1; i <= 30; i++) {
      pedo += 100;
      along += 70;
      const at = T0 + i * 2000;
      s = fuseAlongRoute(s, gps({ alongFt: along, atMs: at }), pedo, at).state;
    }
    expect(s.strideScale).toBeGreaterThan(0.65);
    expect(s.strideScale).toBeLessThan(0.78);
  });

  it("learned scale is applied during substitution", () => {
    let s = initialStepsState(0.7);
    s = fuseAlongRoute(s, gps({ alongFt: 100 }), 0, T0).state;
    const r = fuseAlongRoute(s, gps({ alongFt: 100 }), 100, T0 + GPS_STALE_MS + 1000);
    expect(r.source).toBe("steps");
    expect(r.alongFt).toBeCloseTo(170, 5); // 100 + 100*0.7
  });

  it("garbage ratios and tiny intervals do not teach", () => {
    let s = fuseAlongRoute(initialStepsState(), gps({ alongFt: 0 }), 0, T0).state;
    // Tiny interval (below CALIB_MIN_INTERVAL_FT):
    s = fuseAlongRoute(s, gps({ alongFt: 5, atMs: T0 + 2000 }), 5, T0 + 2000).state;
    expect(s.strideScale).toBe(1);
    // Absurd ratio (pedometer stalled: 25 ft GPS on 5... use big gps delta,
    // small pedo delta -> ratio 10, outside window):
    s = fuseAlongRoute(s, gps({ alongFt: 255, atMs: T0 + 4000 }), 30, T0 + 4000).state;
    expect(s.strideScale).toBe(1);
  });

  it("mistrusted intervals do not teach the scale", () => {
    let s = fuseAlongRoute(initialStepsState(), gps({ alongFt: 100 }), 0, T0).state;
    const jump = (at: number) => gps({ alongFt: 500, atMs: at });
    let r = fuseAlongRoute(s, jump(T0 + 2000), 10, T0 + 2000);
    expect(r.source).toBe("steps");
    r = fuseAlongRoute(r.state, jump(T0 + 2000 + MISTRUST_MAX_MS + 1), 10,
      T0 + 2000 + MISTRUST_MAX_MS + 1);
    expect(r.source).toBe("gps");
    expect(r.state.strideScale).toBe(1); // contaminated interval skipped
  });

  it("far-off-route fix wins but does not re-anchor", () => {
    const s = fuseAlongRoute(initialStepsState(), gps(), 0, T0).state;
    const off = gps({ offRouteFt: ANCHOR_MAX_OFFROUTE_FT + 50, alongFt: 120, atMs: T0 + 2000 });
    const r = fuseAlongRoute(s, off, 20, T0 + 2000);
    expect(r.source).toBe("gps");
    expect(r.state.anchorAlongFt).toBe(100); // unchanged
  });
});

describe("pointAtAlongFt", () => {
  // ~1 degree lon at equator ≈ 364,000 ft; use tiny offsets.
  const coords: LonLat[] = [
    [0, 0],
    [0.001, 0],
    [0.001, 0.001],
  ];
  const cum = cumulativePolylineLengthsFt(coords);

  it("clamps at the ends", () => {
    expect(pointAtAlongFt(coords, cum, -5)).toEqual(coords[0]);
    expect(pointAtAlongFt(coords, cum, cum[2] + 100)).toEqual(coords[2]);
  });

  it("interpolates mid-segment", () => {
    const p = pointAtAlongFt(coords, cum, cum[1] / 2);
    expect(p[0]).toBeCloseTo(0.0005, 6);
    expect(p[1]).toBeCloseTo(0, 6);
  });

  it("round-trips a segment boundary", () => {
    const p = pointAtAlongFt(coords, cum, cum[1]);
    expect(p[0]).toBeCloseTo(0.001, 6);
  });
});
