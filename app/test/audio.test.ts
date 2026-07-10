import { describe, it, expect } from "vitest";
import { alignmentToPitch, clampPulseHz } from "../src/lib/audio";

describe("alignmentToPitch", () => {
  it("rises monotonically with alignment", () => {
    expect(alignmentToPitch(0)).toBeLessThan(alignmentToPitch(0.5));
    expect(alignmentToPitch(0.5)).toBeLessThan(alignmentToPitch(1));
  });

  it("maps facing-away low and dead-on high (~octave span)", () => {
    expect(alignmentToPitch(0)).toBeCloseTo(0.8);
    expect(alignmentToPitch(1)).toBeCloseTo(1.6);
    // Playback rate 1.6/0.8 = 2x = one octave.
    expect(alignmentToPitch(1) / alignmentToPitch(0)).toBeCloseTo(2);
  });

  it("clamps out-of-range alignment", () => {
    expect(alignmentToPitch(-3)).toBeCloseTo(0.8);
    expect(alignmentToPitch(5)).toBeCloseTo(1.6);
  });
});

describe("clampPulseHz", () => {
  it("passes through in-band values", () => {
    expect(clampPulseHz(1.5)).toBe(1.5);
    expect(clampPulseHz(0.5)).toBe(0.5);
    expect(clampPulseHz(4)).toBe(4);
  });

  it("clamps out-of-band values to the supported rate range", () => {
    expect(clampPulseHz(0.1)).toBe(0.5);
    expect(clampPulseHz(99)).toBe(4);
  });

  it("falls back to the default for non-finite input", () => {
    expect(clampPulseHz(Number.NaN)).toBe(1.5);
    expect(clampPulseHz(Number.POSITIVE_INFINITY)).toBe(1.5);
  });
});
