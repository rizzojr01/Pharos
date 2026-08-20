import { describe, it, expect } from "vitest";
import {
  choosePocketHeading,
  COURSE_REPLAY_MAX_AGE_MS,
  HEAD_YAW_MAX_AGE_MS,
  HEADING_DIM_GAIN,
  HEADING_REPLAY_GAIN,
  normalizeDeg,
  type PocketHeadingInputs,
} from "../src/lib/headingPolicy";
import {
  CALIBRATION_MIN_SAMPLES,
  circularStats,
  HeadYawCalibrator,
} from "../src/lib/headTracking";
import type { HeadingFix } from "../src/lib/sensors";

const NOW = 1_000_000;

function fix(partial: Partial<HeadingFix>): HeadingFix {
  return { headingDeg: 90, source: "compass", timestamp: NOW, ...partial };
}

function inputs(partial: Partial<PocketHeadingInputs>): PocketHeadingInputs {
  return {
    incoming: fix({}),
    lastCourse: null,
    lastAccepted: null,
    headYawDeg: null,
    headYawAtMs: 0,
    headOffsetDeg: null,
    nowMs: NOW,
    ...partial,
  };
}

describe("choosePocketHeading", () => {
  it("calibrated fresh head yaw beats everything", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "gps-course", headingDeg: 10 }),
      headYawDeg: 350,
      headYawAtMs: NOW - 100,
      headOffsetDeg: 30,
    }));
    expect(c).toEqual({ headingDeg: 20, source: "head", confidence: 1 });
  });

  it("uncalibrated or stale yaw is ignored", () => {
    const stale = choosePocketHeading(inputs({
      incoming: fix({ source: "gps-course", headingDeg: 10 }),
      headYawDeg: 350,
      headYawAtMs: NOW - HEAD_YAW_MAX_AGE_MS - 1,
      headOffsetDeg: 30,
    }));
    expect(stale?.source).toBe("gps-course");
    const uncal = choosePocketHeading(inputs({
      incoming: fix({ source: "gps-course", headingDeg: 10 }),
      headYawDeg: 350,
      headYawAtMs: NOW,
      headOffsetDeg: null,
    }));
    expect(uncal?.source).toBe("gps-course");
  });

  it("walking course wins at full confidence", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "gps-course", headingDeg: 123 }),
    }));
    expect(c).toEqual({ headingDeg: 123, source: "gps-course", confidence: 1 });
  });

  it("replays a recent course after stopping, slightly softened", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 200, flat: false }),
      lastCourse: { headingDeg: 45, atMs: NOW - 3000 },
    }));
    expect(c).toEqual({
      headingDeg: 45,
      source: "course-replay",
      confidence: HEADING_REPLAY_GAIN,
    });
  });

  it("trusts the compass only when flat (pocketed compass is rejected)", () => {
    const flat = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 77, flat: true }),
    }));
    expect(flat).toEqual({ headingDeg: 77, source: "compass", confidence: 1 });

    const pocketed = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 77, flat: false }),
      lastAccepted: 260,
    }));
    expect(pocketed).toEqual({
      headingDeg: 260,
      source: "last",
      confidence: HEADING_DIM_GAIN,
    });
  });

  it("keeps legacy trust when posture is unknown", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 77 }),
    }));
    expect(c).toEqual({ headingDeg: 77, source: "compass", confidence: 1 });
  });

  it("expires the course replay window", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 200, flat: false }),
      lastCourse: { headingDeg: 45, atMs: NOW - COURSE_REPLAY_MAX_AGE_MS - 1 },
      lastAccepted: 45,
    }));
    expect(c?.source).toBe("last");
    expect(c?.confidence).toBe(HEADING_DIM_GAIN);
  });

  it("returns null before any heading was ever accepted", () => {
    const c = choosePocketHeading(inputs({
      incoming: fix({ source: "compass", headingDeg: 10, flat: false }),
    }));
    expect(c).toBeNull();
  });
});

describe("normalizeDeg", () => {
  it("wraps into [0, 360)", () => {
    expect(normalizeDeg(370)).toBe(10);
    expect(normalizeDeg(-10)).toBe(350);
    expect(normalizeDeg(0)).toBe(0);
    expect(normalizeDeg(360)).toBe(0);
  });
});

describe("circularStats", () => {
  it("handles the north wraparound correctly", () => {
    const s = circularStats([358, 2, 359, 1, 0]);
    expect(s).not.toBeNull();
    expect(Math.min(s!.meanDeg, 360 - s!.meanDeg)).toBeLessThan(2);
    expect(s!.stdevDeg).toBeLessThan(5);
  });

  it("reports high stdev for scattered samples", () => {
    const s = circularStats([0, 90, 180, 270]);
    expect(s!.stdevDeg).toBeGreaterThan(45);
  });
});

describe("HeadYawCalibrator", () => {
  it("learns a constant offset from noisy samples", () => {
    const cal = new HeadYawCalibrator();
    // True offset 40 deg; reference = yaw + 40 + small noise.
    for (let i = 0; i < CALIBRATION_MIN_SAMPLES + 5; i++) {
      const yaw = (i * 7) % 360;
      const noise = ((i % 5) - 2) * 1.5; // -3..+3 deg
      cal.addSample(normalizeDeg(yaw + 40 + noise), yaw, "course");
    }
    const off = cal.offsetDeg();
    expect(off).not.toBeNull();
    expect(Math.abs(off! - 40)).toBeLessThan(3);
  });

  it("learns across the wraparound", () => {
    const cal = new HeadYawCalibrator();
    // Offset 350 (i.e. -10): reference = yaw - 10.
    for (let i = 0; i < CALIBRATION_MIN_SAMPLES + 5; i++) {
      const yaw = (i * 11) % 360;
      cal.addSample(normalizeDeg(yaw - 10), yaw, "compass");
    }
    const off = cal.offsetDeg();
    expect(off).not.toBeNull();
    expect(Math.abs(off! - 350)).toBeLessThan(2);
  });

  it("stays uncalibrated with too few or too scattered samples", () => {
    const few = new HeadYawCalibrator();
    for (let i = 0; i < CALIBRATION_MIN_SAMPLES - 1; i++) {
      few.addSample(100, 60, "course");
    }
    expect(few.offsetDeg()).toBeNull();

    const scattered = new HeadYawCalibrator();
    for (let i = 0; i < CALIBRATION_MIN_SAMPLES + 10; i++) {
      scattered.addSample((i * 83) % 360, 0, "course");
    }
    expect(scattered.offsetDeg()).toBeNull();
  });

  it("reset clears learned state", () => {
    const cal = new HeadYawCalibrator();
    for (let i = 0; i < CALIBRATION_MIN_SAMPLES + 5; i++) {
      cal.addSample(90, 50, "course");
    }
    expect(cal.offsetDeg()).not.toBeNull();
    cal.reset();
    expect(cal.offsetDeg()).toBeNull();
  });
});
