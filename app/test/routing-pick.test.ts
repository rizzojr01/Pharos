import { describe, expect, it } from "vitest";

import { pickSmoothestRoute } from "../src/lib/routing";
import type { LonLat } from "../src/lib/beacon";

// Local-feet fixture builder (~40.77N).
const FT_PER_DEG_LAT = 364_000;
const FT_PER_DEG_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
const pt = (xFt: number, yFt: number): LonLat => [
  -73.97 + xFt / FT_PER_DEG_LON,
  40.77 + yFt / FT_PER_DEG_LAT,
];

/** ~1600 ft straight line with a square jog: two 90-degree corners. */
const JOGGY: LonLat[] = [
  pt(0, 0),
  pt(700, 0),
  pt(700, 80),
  pt(780, 80),
  pt(780, 0),
  pt(1600, 0),
];

/** Gentle parabolic arc between the same endpoints, ~4% longer, no corner
 *  sharper than ~15 degrees. */
const ARC: LonLat[] = Array.from({ length: 41 }, (_, i) => {
  const x = 40 * i;
  const t = (2 * x) / 1600 - 1;
  return pt(x, 180 * (1 - t * t));
});

/** Perfectly straight detour, but way outside the +10% length cap. */
const LONG_STRAIGHT: LonLat[] = [pt(0, 0), pt(0, 600), pt(1600, 600), pt(1600, 0)];

describe("pickSmoothestRoute", () => {
  it("returns 0 for a single candidate", () => {
    expect(pickSmoothestRoute([JOGGY])).toBe(0);
  });

  it("prefers a slightly longer route with fewer hard bends", () => {
    expect(pickSmoothestRoute([JOGGY, ARC])).toBe(1);
    expect(pickSmoothestRoute([ARC, JOGGY])).toBe(0);
  });

  it("ignores smooth candidates beyond the +10% length cap", () => {
    // LONG_STRAIGHT has no mid-route hard bends near its ends but is ~75%
    // longer, so the joggy direct route must win.
    expect(pickSmoothestRoute([JOGGY, LONG_STRAIGHT])).toBe(0);
  });

  it("breaks bend ties by length", () => {
    const shorterArc = ARC;
    const longerArc: LonLat[] = Array.from({ length: 41 }, (_, i) => {
      const x = 40 * i;
      const t = (2 * x) / 1600 - 1;
      return pt(x, 320 * (1 - t * t));
    });
    expect(pickSmoothestRoute([longerArc, shorterArc])).toBe(1);
  });
});
