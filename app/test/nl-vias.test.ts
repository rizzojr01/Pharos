import { describe, expect, it } from "vitest";

import { deriveLoopVias, ringFromGeometry } from "../src/lib/nlRoute";
import { haversineFt, type LonLat } from "../src/lib/beacon";

// Local-feet fixture builder (~40.78N, matches routing-pick.test.ts style).
const FT_PER_DEG_LAT = 364_000;
const FT_PER_DEG_LON = 364_000 * Math.cos((40.78 * Math.PI) / 180);
const pt = (xFt: number, yFt: number): LonLat => [
  -73.96 + xFt / FT_PER_DEG_LON,
  40.78 + yFt / FT_PER_DEG_LAT,
];

/** 2000 ft x 2000 ft closed square ring, counter-clockwise, 50 ft steps. */
function squareRing(): LonLat[] {
  const ring: LonLat[] = [];
  for (let x = 0; x <= 2000; x += 50) ring.push(pt(x, 0));
  for (let y = 50; y <= 2000; y += 50) ring.push(pt(2000, y));
  for (let x = 1950; x >= 0; x -= 50) ring.push(pt(x, 2000));
  for (let y = 1950; y >= 50; y -= 50) ring.push(pt(0, y));
  ring.push(pt(0, 0)); // closed
  return ring;
}

describe("deriveLoopVias", () => {
  const ring = squareRing();
  const start = pt(-100, -100); // user stands just off the SW corner

  it("returns three vias ordered along the perimeter", () => {
    const vias = deriveLoopVias(start, ring);
    expect(vias).toHaveLength(3);
    // Perimeter is 8000 ft; from the SW corner the 25/50/75% marks are the
    // other three corners (within a step of interpolation).
    const corners = [pt(2000, 0), pt(2000, 2000), pt(0, 2000)];
    vias.forEach((v, i) => {
      expect(haversineFt(v, corners[i])).toBeLessThan(120);
    });
  });

  it("places the middle via roughly antipodal to the start", () => {
    const [, mid] = deriveLoopVias(start, ring);
    // Antipode of the SW corner on a square is the NE corner, ~2830 ft away.
    expect(haversineFt(start, mid)).toBeGreaterThan(2500);
  });

  it("keeps no via near the start", () => {
    for (const v of deriveLoopVias(start, ring)) {
      expect(haversineFt(start, v)).toBeGreaterThan(500);
    }
  });

  it("handles an unclosed ring the same way", () => {
    const open = ring.slice(0, -1);
    const a = deriveLoopVias(start, ring);
    const b = deriveLoopVias(start, open);
    a.forEach((v, i) => expect(haversineFt(v, b[i])).toBeLessThan(1));
  });

  it("returns [] for degenerate rings", () => {
    expect(deriveLoopVias(start, [])).toEqual([]);
    expect(deriveLoopVias(start, [pt(0, 0), pt(1, 1), pt(0, 0)])).toEqual([]);
  });
});

describe("ringFromGeometry", () => {
  const coords = squareRing().map((p) => [p[0], p[1]]);

  it("extracts a Polygon exterior ring", () => {
    const ring = ringFromGeometry({ type: "Polygon", coordinates: [coords] });
    expect(ring).toHaveLength(coords.length);
  });

  it("picks the largest MultiPolygon ring", () => {
    const small = coords.slice(0, 5);
    const ring = ringFromGeometry({
      type: "MultiPolygon",
      coordinates: [[small], [coords]],
    });
    expect(ring).toHaveLength(coords.length);
  });

  it("accepts a LineString and rejects Points", () => {
    expect(ringFromGeometry({ type: "LineString", coordinates: coords })).not.toBeNull();
    expect(
      ringFromGeometry({ type: "Point", coordinates: [-73.96, 40.78] }),
    ).toBeNull();
    expect(ringFromGeometry(undefined)).toBeNull();
  });
});
