import { describe, expect, it } from "vitest";

import { parseCoordPair, SERVICE_AREA_ANCHOR } from "../src/lib/coords";
import type { LonLat } from "../src/lib/beacon";

// N2 (field-test regression): typing coordinates latitude-first, the way
// Google Maps and Apple Maps copy them ("40.7812, -73.9665"), planned a
// route near Antarctica and failed with "outside Pharos's map coverage".
// The old parser told the two orders apart by magnitude only (a value over
// 90 must be longitude), and in New York both numbers are under 90.

const CENTRAL_PARK: LonLat = [-73.9665, 40.7812];

function expectLonLat(got: LonLat | null, want: LonLat): void {
  expect(got).not.toBeNull();
  expect(got![0]).toBeCloseTo(want[0], 6);
  expect(got![1]).toBeCloseTo(want[1], 6);
}

describe("parseCoordPair: both orders in New York (N2)", () => {
  it("reads lon,lat (the placeholder format)", () => {
    expectLonLat(parseCoordPair("-73.9665, 40.7812"), CENTRAL_PARK);
  });

  it("reads lat,lon (the Google / Apple Maps copy format)", () => {
    expectLonLat(parseCoordPair("40.7812, -73.9665"), CENTRAL_PARK);
  });

  it("reads lat lon with a space and lat;lon with a semicolon", () => {
    expectLonLat(parseCoordPair("40.7812 -73.9665"), CENTRAL_PARK);
    expectLonLat(parseCoordPair("40.7812;-73.9665"), CENTRAL_PARK);
    expectLonLat(parseCoordPair("  40.7812 ,  -73.9665  "), CENTRAL_PARK);
  });

  it("reads the same place both ways when the destination is anchored on the start", () => {
    const start = parseCoordPair("40.7812, -73.9665");
    expectLonLat(parseCoordPair("-73.9632, 40.7794", start), [-73.9632, 40.7794]);
    expectLonLat(parseCoordPair("40.7794, -73.9632", start), [-73.9632, 40.7794]);
  });

  it("defaults to the New York service area when no anchor is known", () => {
    expectLonLat(parseCoordPair("40.6602, -73.9690", null), [-73.969, 40.6602]);
    expect(SERVICE_AREA_ANCHOR[1]).toBeGreaterThan(40);
    expect(SERVICE_AREA_ANCHOR[0]).toBeLessThan(-73);
  });
});

describe("parseCoordPair: elsewhere", () => {
  it("still uses magnitude when it is decisive (|value| > 90 is longitude)", () => {
    expectLonLat(parseCoordPair("151.2093, -33.8688"), [151.2093, -33.8688]);
    expectLonLat(parseCoordPair("-33.8688, 151.2093"), [151.2093, -33.8688]);
  });

  it("uses the walker's location to decide an ambiguous pair", () => {
    const london: LonLat = [-0.1278, 51.5074];
    expectLonLat(parseCoordPair("51.5074, -0.1278", london), london);
    expectLonLat(parseCoordPair("-0.1278, 51.5074", london), london);
  });
});

describe("parseCoordPair: rejects what is not a coordinate pair", () => {
  it.each(["", "abc", "40.7812", "40.7812, -73.9665, 5", "40.78.1, -73.9"])(
    "rejects %j",
    (s) => {
      expect(parseCoordPair(s)).toBeNull();
    },
  );

  it.each(["200, 300", "95, 95", "-91, 181", "190, 40.7"])(
    "rejects out-of-range %j",
    (s) => {
      expect(parseCoordPair(s)).toBeNull();
    },
  );
});
