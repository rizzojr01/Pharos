import { describe, it, expect } from "vitest";
import {
  OBSTACLE_MAX_FT,
  obstacleDistToGain,
  obstacleRate,
} from "../src/lib/audio";
import {
  OBSTACLE_OFFSET_DEG,
  SIDE_OBSTACLE_MAX_FT,
  composeSafetySpeech,
  obstacleDirectionToOffsetDeg,
  obstacleFromScan,
  quantizeFeetForSpeech,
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
    expect(obstacleDistToGain(20)).toBeGreaterThan(obstacleDistToGain(30));
    expect(obstacleDistToGain(29)).toBeGreaterThan(0);
    expect(obstacleDistToGain(29)).toBeLessThan(1);
  });

  it("uses a perceptual (squared) curve: quiet far, steep near", () => {
    // Midpoint of the 8..40 ft band is linear 0.5 -> squared 0.25.
    expect(obstacleDistToGain(24)).toBeCloseTo(0.25);
    // The far half of the range stays near the noise floor.
    expect(obstacleDistToGain(35)).toBeLessThan(0.05);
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

  it("gates side-third detections to the shoulder range", () => {
    // A hedge/fence/parked car 20 ft off to the side is streetscape,
    // not a path obstacle.
    expect(obstacleFromScan(scan({
      depthObstacleDistFt: SIDE_OBSTACLE_MAX_FT + 5,
      depthObstacleDirection: "right",
    }))).toBeNull();
    // The same distance dead ahead IS worth sonifying.
    expect(obstacleFromScan(scan({
      depthObstacleDistFt: SIDE_OBSTACLE_MAX_FT + 5,
      depthObstacleDirection: "center",
    }))).toEqual({ distFt: SIDE_OBSTACLE_MAX_FT + 5, offsetDeg: 0 });
  });

  it("gates centre detections to the sonify cutoff", () => {
    expect(obstacleFromScan(scan({
      depthObstacleDistFt: OBSTACLE_MAX_FT + 5,
      depthObstacleDirection: "center",
    }))).toBeNull();
    expect(obstacleFromScan(scan({ obstacleDistFt: OBSTACLE_MAX_FT + 5 })))
      .toBeNull();
  });

  it("falls back to the centre segmentation obstacle past an out-of-gate side object", () => {
    const s = obstacleFromScan(scan({
      depthObstacleDistFt: 30,
      depthObstacleDirection: "left",
      obstacleDistFt: 22,
    }));
    expect(s).toEqual({ distFt: 22, offsetDeg: 0 });
  });
});

describe("quantizeFeetForSpeech", () => {
  it("mirrors the native quantizer bands", () => {
    expect(quantizeFeetForSpeech(3.4)).toBe(3);      // <8: nearest 1
    expect(quantizeFeetForSpeech(0.2)).toBe(1);      // floor at 1
    expect(quantizeFeetForSpeech(13)).toBe(14);      // <=20: nearest 2
    expect(quantizeFeetForSpeech(37)).toBe(35);      // else: nearest 5
    expect(quantizeFeetForSpeech(61)).toBeNull();    // too far to say
    expect(quantizeFeetForSpeech(null)).toBeNull();
    expect(quantizeFeetForSpeech(Number.NaN)).toBeNull();
  });
});

describe("composeSafetySpeech", () => {
  it("keeps curb warnings, with curb distance only", () => {
    const text = composeSafetySpeech(
      scan({ curbUpAhead: true, curbUpDistFt: 6, depthObstacleDistFt: 12 }),
      gState({ curbUp: true }),
    );
    expect(text).toBe("Curb up 6 feet ahead, step up cautiously.");
    expect(text).not.toContain("about");
  });

  it("keeps the on-road warning", () => {
    expect(composeSafetySpeech(scan({}), gState({ category: "road" })))
      .toBe("You appear to be on the road. Step back to the sidewalk.");
  });

  it("strips the object clause from the lost-path sentence", () => {
    const text = composeSafetySpeech(
      scan({ sidewalkArea: 0, roadArea: 0, depthObstacleDistFt: 10 }),
      gState({ category: "lost" }),
    );
    expect(text).toBe("No clear path.");
  });

  it("keeps the point-the-phone hint when nothing was detected at all", () => {
    expect(composeSafetySpeech(
      scan({ sidewalkArea: 0, roadArea: 0 }),
      gState({ category: "lost" }),
    )).toBe("No path detected. Point the phone forward and try again.");
  });

  it("returns null for states the buzz absorbs", () => {
    expect(composeSafetySpeech(scan({}), gState({ category: "clear" }))).toBeNull();
    expect(composeSafetySpeech(scan({}), gState({ category: "obstacle" }))).toBeNull();
    expect(composeSafetySpeech(scan({}), gState({ category: "narrow" }))).toBeNull();
    expect(composeSafetySpeech(scan({}), gState({ category: "turn" }))).toBeNull();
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
