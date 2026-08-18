import { describe, it, expect } from "vitest";
import {
  OBSTACLE_MAX_FT,
  obstacleDistToGain,
  obstacleRate,
} from "../src/lib/audio";
import {
  OBSTACLE_OFFSET_DEG,
  obstacleDirectionToOffsetDeg,
  obstacleFromScan,
  safetyCriticalGuidance,
  type GuidanceState,
  type ScanResult,
} from "../src/lib/pathScout";

describe("obstacleDistToGain", () => {
  it("is full volume close in and silent at/past the cutoff", () => {
    expect(obstacleDistToGain(0)).toBe(1);
    expect(obstacleDistToGain(8)).toBe(1);
    expect(obstacleDistToGain(OBSTACLE_MAX_FT)).toBe(0);
    expect(obstacleDistToGain(120)).toBe(0);
  });

  it("falls monotonically with distance in between", () => {
    expect(obstacleDistToGain(10)).toBeGreaterThan(obstacleDistToGain(20));
    expect(obstacleDistToGain(20)).toBeGreaterThan(obstacleDistToGain(40));
    expect(obstacleDistToGain(29)).toBeGreaterThan(0);
    expect(obstacleDistToGain(29)).toBeLessThan(1);
  });

  it("mutes on garbage input", () => {
    expect(obstacleDistToGain(Number.NaN)).toBe(0);
    expect(obstacleDistToGain(-5)).toBe(0);
    expect(obstacleDistToGain(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("obstacleRate", () => {
  it("rises as the obstacle nears (urgency) within a narrow band", () => {
    expect(obstacleRate(5)).toBeCloseTo(1.4);
    expect(obstacleRate(OBSTACLE_MAX_FT)).toBeCloseTo(0.9);
    expect(obstacleRate(10)).toBeGreaterThan(obstacleRate(30));
    // Never approaches the beacon's alignment octave (0.8..1.6 span).
    expect(obstacleRate(0)).toBeLessThanOrEqual(1.4);
    expect(obstacleRate(999)).toBeGreaterThanOrEqual(0.9);
  });
});

describe("obstacleDirectionToOffsetDeg", () => {
  it("maps camera thirds to relative azimuth", () => {
    expect(obstacleDirectionToOffsetDeg("left")).toBe(-OBSTACLE_OFFSET_DEG);
    expect(obstacleDirectionToOffsetDeg("right")).toBe(OBSTACLE_OFFSET_DEG);
    expect(obstacleDirectionToOffsetDeg("center")).toBe(0);
    expect(obstacleDirectionToOffsetDeg("")).toBe(0);
    expect(obstacleDirectionToOffsetDeg("unknown")).toBe(0);
  });
});

function scan(partial: Partial<ScanResult>): ScanResult {
  return {
    guidance: "x",
    direction: "center",
    intensity: "strong",
    sidewalkArea: 0.5,
    roadArea: 0.1,
    curbDownAhead: false,
    curbUpAhead: false,
    curbDownDistFt: null,
    curbUpDistFt: null,
    curbDownPresent: false,
    curbUpPresent: false,
    ...partial,
  };
}

describe("obstacleFromScan", () => {
  it("prefers the ground-conditioned depth detection with its direction", () => {
    const s = obstacleFromScan(scan({
      depthObstacleDistFt: 12,
      depthObstacleDirection: "left",
      obstacleDistFt: 20,
    }));
    expect(s).toEqual({ distFt: 12, offsetDeg: -OBSTACLE_OFFSET_DEG });
  });

  it("falls back to the segmentation obstacle in the centre corridor", () => {
    const s = obstacleFromScan(scan({ obstacleDistFt: 18 }));
    expect(s).toEqual({ distFt: 18, offsetDeg: 0 });
  });

  it("returns null when the scan saw nothing solid", () => {
    expect(obstacleFromScan(scan({}))).toBeNull();
  });
});

function gState(partial: Partial<GuidanceState>): GuidanceState {
  return {
    category: "clear",
    direction: "center",
    curbUp: false,
    curbDown: false,
    curbBucket: 9,
    obstacleBucket: 9,
    depthObstacleDirection: "",
    depthObstacleBucket: 9,
    ...partial,
  };
}

describe("safetyCriticalGuidance", () => {
  it("keeps curbs, on-road, and lost-path spoken", () => {
    expect(safetyCriticalGuidance(gState({ curbUp: true }))).toBe(true);
    expect(safetyCriticalGuidance(gState({ curbDown: true }))).toBe(true);
    expect(safetyCriticalGuidance(gState({ category: "road" }))).toBe(true);
    expect(safetyCriticalGuidance(gState({ category: "lost" }))).toBe(true);
  });

  it("lets the sound channel absorb path/obstacle chatter", () => {
    expect(safetyCriticalGuidance(gState({ category: "clear" }))).toBe(false);
    expect(safetyCriticalGuidance(gState({ category: "narrow" }))).toBe(false);
    expect(safetyCriticalGuidance(gState({ category: "obstacle" }))).toBe(false);
    expect(safetyCriticalGuidance(gState({ category: "turn" }))).toBe(false);
  });
});
