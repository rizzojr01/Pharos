import { describe, expect, it } from "vitest";

import type { ScanResult } from "../src/lib/pathScout";

// Depth runs unconditionally while enabled (guidance scans speak the
// distances; preview polls feed the live depth inset), so the old
// shouldRequestDepth gating is gone. What remains TS-testable is the
// result-shape contract the Navigate loop relies on.
describe("ScanResult depth fields", () => {
  it("tolerates depth-less scans (legacy / depth off)", () => {
    const r: ScanResult = {
      guidance: "Path is clear, continue straight.",
      direction: "center", intensity: "strong",
      sidewalkArea: 0.5, roadArea: 0.1,
      curbDownAhead: false, curbUpAhead: false,
      curbDownDistFt: null, curbUpDistFt: null,
      curbDownPresent: false, curbUpPresent: false,
    };
    expect(r.depthSource ?? "none").toBe("none");
    expect(r.depthObstacleDistFt ?? null).toBeNull();
  });
});

import { deriveGuidanceState, distBucket, shouldAnnounceGuidance } from "../src/lib/pathScout";

function scanOf(over: Partial<ScanResult>): ScanResult {
  return {
    guidance: "x", direction: "center", intensity: "strong",
    sidewalkArea: 0.5, roadArea: 0.05,
    curbDownAhead: false, curbUpAhead: false,
    curbDownDistFt: null, curbUpDistFt: null,
    curbDownPresent: false, curbUpPresent: false,
    ...over,
  };
}

describe("event-driven guidance policy", () => {
  it("buckets distances coarsely", () => {
    expect(distBucket(3)).toBe(0);
    expect(distBucket(7)).toBe(1);
    expect(distBucket(12)).toBe(2);
    expect(distBucket(25)).toBe(3);
    expect(distBucket(80)).toBe(4);
    expect(distBucket(null)).toBe(9);
  });

  it("always announces the first state", () => {
    const s = deriveGuidanceState(scanOf({}));
    expect(shouldAnnounceGuidance(null, s)).toBe(true);
  });

  it("stays silent on an unchanged clear path", () => {
    const a = deriveGuidanceState(scanOf({}));
    const b = deriveGuidanceState(scanOf({}));
    expect(shouldAnnounceGuidance(a, b)).toBe(false);
  });

  it("announces category transitions both ways (clear once)", () => {
    const clear = deriveGuidanceState(scanOf({}));
    const obstacle = deriveGuidanceState(
      scanOf({ direction: "right", intensity: "weak", obstacleDistFt: 12 }),
    );
    expect(shouldAnnounceGuidance(clear, obstacle)).toBe(true);
    expect(shouldAnnounceGuidance(obstacle, clear)).toBe(true); // "Path is clear" once
    expect(shouldAnnounceGuidance(clear, deriveGuidanceState(scanOf({})))).toBe(false);
  });

  it("re-announces an approaching obstacle only on bucket drops", () => {
    const at12 = deriveGuidanceState(
      scanOf({ direction: "right", intensity: "weak", obstacleDistFt: 12 }),
    );
    const at11 = deriveGuidanceState(
      scanOf({ direction: "right", intensity: "weak", obstacleDistFt: 11 }),
    );
    const at8 = deriveGuidanceState(
      scanOf({ direction: "right", intensity: "weak", obstacleDistFt: 8 }),
    );
    expect(shouldAnnounceGuidance(at12, at11)).toBe(false); // jitter in-bucket
    expect(shouldAnnounceGuidance(at12, at8)).toBe(true);   // 10-20 -> 5-10
  });

  it("announces a curb appearing and approaching, not disappearing", () => {
    const clear = deriveGuidanceState(scanOf({}));
    const curb14 = deriveGuidanceState(scanOf({ curbUpAhead: true, curbUpDistFt: 14 }));
    const curb7 = deriveGuidanceState(scanOf({ curbUpAhead: true, curbUpDistFt: 7 }));
    expect(shouldAnnounceGuidance(clear, curb14)).toBe(true);
    expect(shouldAnnounceGuidance(curb14, curb7)).toBe(true);
    expect(shouldAnnounceGuidance(curb14, clear)).toBe(false); // stepped it: silence
  });

  it("announces direction changes and depth side-object changes", () => {
    const left = deriveGuidanceState(
      scanOf({ direction: "left", intensity: "weak", obstacleDistFt: 10 }),
    );
    const right = deriveGuidanceState(
      scanOf({ direction: "right", intensity: "weak", obstacleDistFt: 10 }),
    );
    expect(shouldAnnounceGuidance(left, right)).toBe(true);
    const noSide = deriveGuidanceState(scanOf({}));
    const side = deriveGuidanceState(
      scanOf({ depthObstacleDirection: "right", depthObstacleDistFt: 6 }),
    );
    expect(shouldAnnounceGuidance(noSide, side)).toBe(true);
    expect(shouldAnnounceGuidance(side, side)).toBe(false);
  });
});

import { chooseHeadingGlasses, GLASSES_COURSE_MAX_AGE_MS } from "../src/lib/metaGlasses";

describe("chooseHeadingGlasses (pocketed-phone heading)", () => {
  const t = 100_000;
  it("passes GPS-course headings through", () => {
    const r = chooseHeadingGlasses(
      { headingDeg: 42, source: "gps-course" } as any, null, null, t,
    );
    expect(r).toEqual({ headingDeg: 42, source: "gps-course" });
  });

  it("rejects compass in favor of a recent course", () => {
    const r = chooseHeadingGlasses(
      { headingDeg: 275, source: "compass" } as any,
      { headingDeg: 90, atMs: t - 3000 }, 10, t,
    );
    expect(r).toEqual({ headingDeg: 90, source: "gps-course" });
  });

  it("falls back to the live compass when the course is stale", () => {
    // Frozen-beacon regression: standing still (stale course) must NOT
    // hold the last heading forever — turning in place has to move the
    // beacon, so the compass drives once the course goes stale.
    const r = chooseHeadingGlasses(
      { headingDeg: 275, source: "compass" } as any,
      { headingDeg: 90, atMs: t - GLASSES_COURSE_MAX_AGE_MS - 1 }, 118, t,
    );
    expect(r).toEqual({ headingDeg: 275, source: "compass" });
  });

  it("uses the compass immediately when no course was ever seen", () => {
    const r = chooseHeadingGlasses(
      { headingDeg: 275, source: "compass" } as any, null, null, t,
    );
    expect(r).toEqual({ headingDeg: 275, source: "compass" });
  });

  it("holds the last accepted heading when the incoming fix is neither course nor compass", () => {
    const r = chooseHeadingGlasses(
      { headingDeg: 275, source: "last" } as any, null, 118, t,
    );
    expect(r).toEqual({ headingDeg: 118, source: "last" });
  });
});
