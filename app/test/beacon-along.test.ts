import { describe, expect, it } from "vitest";

import {
  beaconAlongsFt,
  cumulativePolylineLengthsFt,
  pointAtAlongFt,
} from "../src/lib/crossings";
import type { LonLat } from "../src/lib/beacon";
import tripFixture from "./fixtures/cp-loop-spurs-trip.json";

// Field report (Nov 2026): beacons confirmed well before the walker reached
// them, and "Make a U-turn now" spoken ~95 ft before the turnaround, on a
// loop whose stops are out-and-back spurs. Navigate projected each beacon
// onto the route on its own, so a beacon on the way BACK along a spur took
// the along-route position of the same spot on the way OUT. Arrival, the
// arrival fast-forward and the missed-beacon heal compare the walker's
// along-route position to these values, so the return-leg beacons counted
// as reached (or skipped) while the walker was still walking out.

const CP_LOOP = tripFixture.coords as unknown as LonLat[];
const CP_BEACONS = tripFixture.beacons as unknown as LonLat[];

/** 300 ft north in 10 ft segments, back down the same vertices, then east. */
function spurRoute(): LonLat[] {
  const ftLat = 1 / 364000;
  const ftLon = 1 / (364000 * Math.cos((40.77 * Math.PI) / 180));
  const out: LonLat[] = [];
  for (let f = 0; f <= 300; f += 10) out.push([-73.97, 40.77 + f * ftLat]);
  for (let f = 290; f >= 0; f -= 10) out.push([-73.97, 40.77 + f * ftLat]);
  for (let f = 10; f <= 300; f += 10) out.push([-73.97 + f * ftLon, 40.77]);
  return out;
}

describe("beaconAlongsFt", () => {
  it("places return-leg beacons of an out-and-back spur on the return leg", () => {
    const route = spurRoute();
    const cum = cumulativePolylineLengthsFt(route);
    // A beacon every 50 ft of walking: out, turnaround, back, then east.
    const truth: number[] = [];
    for (let a = 0; a <= cum[cum.length - 1]; a += 50) truth.push(a);
    const beacons = truth.map((a) => pointAtAlongFt(route, cum, a));
    const got = beaconAlongsFt(beacons, route, cum);
    got.forEach((a, i) => expect(a).toBeCloseTo(truth[i], 0));
  });

  it("keeps the real N1 loop's beacons in walking order", () => {
    const cum = cumulativePolylineLengthsFt(CP_LOOP);
    const got = beaconAlongsFt(CP_BEACONS, CP_LOOP, cum);
    expect(got[0]).toBeLessThan(5);
    expect(got[got.length - 1]).toBeGreaterThan(cum[cum.length - 1] - 5);
    for (let i = 1; i < got.length; i++) {
      // Beacons are placed in walking order along the route.
      expect(got[i]).toBeGreaterThanOrEqual(got[i - 1] - 1);
    }
  });
});
