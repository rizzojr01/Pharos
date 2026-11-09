import { describe, it, expect } from "vitest";
import {
  alignmentToLevel,
  alignmentToPitch,
  bandForOffDeg,
  beaconBand,
  clampPulseHz,
  effectivePulseHz,
  isBandSound,
  resolveBand,
} from "../src/lib/audio";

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

  it("inverted style mirrors the ramp: dead-on low, facing-away high", () => {
    expect(alignmentToPitch(1, "inverted")).toBeCloseTo(0.8);
    expect(alignmentToPitch(0, "inverted")).toBeCloseTo(1.6);
    expect(alignmentToPitch(0.5, "inverted")).toBeCloseTo(alignmentToPitch(0.5));
  });
});

describe("alignmentToLevel", () => {
  it("is identity in normal style", () => {
    expect(alignmentToLevel(0, "normal")).toBe(1);
    expect(alignmentToLevel(1, "normal")).toBe(1);
  });

  it("inverted ducks toward the floor as alignment improves, never to 0", () => {
    expect(alignmentToLevel(0, "inverted")).toBeCloseTo(1);
    const aligned = alignmentToLevel(1, "inverted");
    expect(aligned).toBeLessThan(alignmentToLevel(0.5, "inverted"));
    expect(aligned).toBeGreaterThan(0);
  });
});

describe("effectivePulseHz", () => {
  it("is the clamped base rate in normal style, regardless of alignment", () => {
    expect(effectivePulseHz(1.5, 0, "normal")).toBe(1.5);
    expect(effectivePulseHz(1.5, 1, "normal")).toBe(1.5);
  });

  it("inverted accelerates as the facing drifts off-axis", () => {
    const on = effectivePulseHz(1.5, 1, "inverted");
    const mid = effectivePulseHz(1.5, 0.5, "inverted");
    const off = effectivePulseHz(1.5, 0, "inverted");
    expect(on).toBe(1.5);           // on-path = the user's chosen base rate
    expect(mid).toBeGreaterThan(on);
    expect(off).toBeGreaterThan(mid);
  });

  it("inverted stays within the supported pulse band", () => {
    expect(effectivePulseHz(4, 0, "inverted")).toBe(4);
    expect(effectivePulseHz(0.5, 0.99, "inverted")).toBeGreaterThanOrEqual(0.5);
  });
});

describe("band sounds", () => {
  it("classifies synth vs band sounds", () => {
    expect(isBandSound("tone")).toBe(false);
    expect(isBandSound("tick")).toBe(false);
    expect(isBandSound("mallet")).toBe(true);
    expect(isBandSound("classic")).toBe(true);
  });

  it("maps off-axis angle to Soundscape bands", () => {
    expect(bandForOffDeg(0)).toBe("aplus");
    expect(bandForOffDeg(-10)).toBe("aplus");   // sign-agnostic
    expect(bandForOffDeg(15)).toBe("aplus");
    expect(bandForOffDeg(30)).toBe("a");
    expect(bandForOffDeg(80)).toBe("b");
    expect(bandForOffDeg(150)).toBe("behind");
  });

  it("resolves missing bands narrower (Soundscape widens the window instead)", () => {
    // mallet has no "b": 55-110 deg is "a"'s widened window, not "behind".
    expect(resolveBand("b", ["aplus", "a", "behind"])).toBe("a");
    // classic has only on/off-axis: everything wide lands on "a".
    expect(resolveBand("behind", ["aplus", "a"])).toBe("a");
    expect(resolveBand("aplus", ["aplus", "a"])).toBe("aplus");
  });

  it("beaconBand combines mapping + availability; null for synth sounds", () => {
    expect(beaconBand("tone", 0)).toBeNull();
    expect(beaconBand("new", 0)).toBe("aplus");
    expect(beaconBand("new", 170)).toBe("behind");
    expect(beaconBand("ping", 170)).toBe("b");      // ping ships no "behind"
    expect(beaconBand("signal", 170)).toBe("a");    // signal: aplus/a only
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

describe("bandLevelFor (front/back cue for band sounds)", () => {
  it("leaves synth tones and behind-capable sets alone", async () => {
    const { bandLevelFor } = await import("../src/lib/audio");
    expect(bandLevelFor("tone", 180)).toBe(1);
    expect(bandLevelFor("new", 180)).toBe(1);     // has its own behind track
    expect(bandLevelFor("mallet", 170)).toBe(1);
  });
  it("fades two-track sets when the beacon is behind", async () => {
    const { bandLevelFor, BAND_BEHIND_LEVEL } = await import("../src/lib/audio");
    expect(bandLevelFor("classic", 0)).toBe(1);
    expect(bandLevelFor("classic", 90)).toBe(1);
    expect(bandLevelFor("classic", 135)).toBeCloseTo((1 + BAND_BEHIND_LEVEL) / 2, 5);
    expect(bandLevelFor("classic", 180)).toBe(BAND_BEHIND_LEVEL);
    expect(bandLevelFor("ping", -180)).toBe(BAND_BEHIND_LEVEL);
  });
});
