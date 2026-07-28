import { describe, expect, it } from "vitest";

import {
  choosePosition,
  chooseHeading,
  safeGeoFixAvailable,
  VPS_HEADING_MAX_AGE_MS,
  VPS_POSITION_MAX_AGE_MS,
  type VpsFix,
} from "../src/lib/geoFix";
import type { HeadingFix, PositionFix } from "../src/lib/sensors";

const NOW = 1_000_000;

const GPS: PositionFix = {
  position: [-73.955, 40.785],
  accuracyM: 18,
  speedMps: 1.2,
  courseDeg: 90,
  timestamp: NOW,
};

const COMPASS: HeadingFix = { headingDeg: 200, source: "compass", timestamp: NOW };

const GOOD_VPS: VpsFix = {
  pos: [-73.9551, 40.7851],
  headingDeg: 172,
  horizontalAccuracyM: 0.8,
  headingAccuracyDeg: 2,
  at: NOW - 500,
};

describe("choosePosition", () => {
  it("substitutes a fresh accurate VPS fix and its accuracy", () => {
    const { fix, vps } = choosePosition(GPS, GOOD_VPS, NOW);
    expect(vps).toBe(true);
    expect(fix.position).toEqual(GOOD_VPS.pos);
    expect(fix.accuracyM).toBe(0.8);
    // Non-positional fields ride along untouched.
    expect(fix.speedMps).toBe(1.2);
    expect(fix.timestamp).toBe(NOW);
  });

  it("falls through to GPS when there is no VPS fix", () => {
    const { fix, vps } = choosePosition(GPS, null, NOW);
    expect(vps).toBe(false);
    expect(fix).toBe(GPS);
  });

  it("rejects stale fixes (user has walked on)", () => {
    const stale = { ...GOOD_VPS, at: NOW - VPS_POSITION_MAX_AGE_MS - 1 };
    expect(choosePosition(GPS, stale, NOW).vps).toBe(false);
  });

  it("rejects fixes that are no better than urban GPS", () => {
    const sloppy = { ...GOOD_VPS, horizontalAccuracyM: 12 };
    expect(choosePosition(GPS, sloppy, NOW).vps).toBe(false);
    const nan = { ...GOOD_VPS, horizontalAccuracyM: NaN };
    expect(choosePosition(GPS, nan, NOW).vps).toBe(false);
  });
});

describe("chooseHeading", () => {
  it("substitutes a fresh accurate VPS heading", () => {
    const { fix, vps } = chooseHeading(COMPASS, GOOD_VPS, NOW);
    expect(vps).toBe(true);
    expect(fix.headingDeg).toBe(172);
    expect(fix.source).toBe("compass");
  });

  it("uses a tighter freshness window than position", () => {
    expect(VPS_HEADING_MAX_AGE_MS).toBeLessThan(VPS_POSITION_MAX_AGE_MS);
    const aging = { ...GOOD_VPS, at: NOW - VPS_HEADING_MAX_AGE_MS - 1 };
    expect(chooseHeading(COMPASS, aging, NOW).vps).toBe(false);
    // The same fix can still be fresh enough for position.
    expect(choosePosition(GPS, aging, NOW).vps).toBe(true);
  });

  it("rejects imprecise headings (compass is comparable)", () => {
    const vague = { ...GOOD_VPS, headingAccuracyDeg: 25 };
    expect(chooseHeading(COMPASS, vague, NOW).vps).toBe(false);
  });
});

describe("safeGeoFixAvailable", () => {
  it("degrades to unavailable when the native plugin is absent (web)", async () => {
    expect(await safeGeoFixAvailable()).toBe(false);
  });
});
