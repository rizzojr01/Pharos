import { describe, expect, it } from "vitest";

import { ArrivalConfirmer, type ArrivalFix } from "../src/lib/arrival";
import { haversineFt, type LonLat } from "../src/lib/beacon";
import {
  cumulativePolylineLengthsFt,
  pointAtAlongFt,
  projectPointOntoPolylineFt,
} from "../src/lib/crossings";

// Field report (Nov 2026): beacons -- and "Turn ... now" at corners --
// confirmed well before the walker got there. A beacon counted as reached
// as soon as ANY fix fell inside a circle whose radius is the GPS accuracy
// (33 ft at 10 m, 49 ft at 15 m), and the first fix inside a circle always
// comes on the approach: arrival ran ~one radius early, more with noise.

/** Typical city GPS: reported accuracy 10 m. Radii as Navigate derives them. */
const ACC_FT = 10 * 3.28084;
const RADII = {
  innerRadiusFt: Math.max(15, ACC_FT),
  arrivalRadiusFt: Math.min(50, Math.max(15, ACC_FT * 1.5)),
  passedFt: 20,
};

function fix(aheadFt: number | null, distFt: number, armed = true): ArrivalFix {
  return { aheadFt, distFt, armed, ...RADII };
}

describe("ArrivalConfirmer: one fix at a time", () => {
  it("does not confirm on the GPS circle alone while still short along the route", () => {
    // 25 ft short of the corner along the path, but inside the 33 ft circle.
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(25, 25))).toBe(false);
    expect(c.update(5, fix(24, 24))).toBe(false);
  });

  it("confirms on the second consecutive fix at the beacon", () => {
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(8, 12))).toBe(false);
    expect(c.update(5, fix(3, 6))).toBe(true);
  });

  it("ignores a single noisy fix that jumps to the beacon", () => {
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(2, 10))).toBe(false); // noise spike
    expect(c.update(5, fix(40, 40))).toBe(false); // back where we were
    expect(c.update(5, fix(5, 9))).toBe(false); // counting starts over
    expect(c.update(5, fix(1, 4))).toBe(true);
  });

  it("does not carry hits over to the next beacon", () => {
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(4, 6))).toBe(false);
    expect(c.update(6, fix(4, 6))).toBe(false);
  });

  it("uses the GPS circle when the walker is off the route (no along-route position)", () => {
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(null, 20))).toBe(true);
    expect(c.update(6, fix(null, 60))).toBe(false);
  });

  it("confirms an armed beacon the walker is clearly past, after two fixes", () => {
    const c = new ArrivalConfirmer();
    expect(c.update(5, fix(-60, 55))).toBe(false);
    expect(c.update(5, fix(-65, 60))).toBe(true);
  });
});

// A walk toward a corner with realistic GPS noise: east 600 ft, then north.
// Each fix is projected onto the route (as Navigate does) and fed to the
// confirmer; we record how far before the corner the walker really was.
const ftLat = 1 / 364000;
const ftLon = 1 / (364000 * Math.cos((40.77 * Math.PI) / 180));
const L_ROUTE: LonLat[] = [];
for (let f = 0; f <= 600; f += 20) L_ROUTE.push([-73.97 + f * ftLon, 40.77]);
for (let f = 20; f <= 400; f += 20) L_ROUTE.push([-73.97 + 600 * ftLon, 40.77 + f * ftLat]);
const CORNER_ALONG = 600;

function earlyAtConfirm(noiseM: number, seed: number): number {
  const cum = cumulativePolylineLengthsFt(L_ROUTE);
  const corner = pointAtAlongFt(L_ROUTE, cum, CORNER_ALONG);
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  let nx = 0;
  let ny = 0;
  let prior: number | null = 0;
  let armed = false;
  const c = new ArrivalConfirmer();
  for (let along = 300; along <= 900; along += 4.6) {
    const t = pointAtAlongFt(L_ROUTE, cum, along);
    nx = 0.8 * nx + 0.6 * gauss() * noiseM;
    ny = 0.8 * ny + 0.6 * gauss() * noiseM;
    const pos: LonLat = [t[0] + nx / (111320 * Math.cos((t[1] * Math.PI) / 180)), t[1] + ny / 111320];
    const p = projectPointOntoPolylineFt(pos, L_ROUTE, cum, prior);
    prior = p.distanceAlongRouteFt;
    const aheadFt = CORNER_ALONG - p.distanceAlongRouteFt;
    const distFt = haversineFt(pos, corner);
    if (distFt <= RADII.arrivalRadiusFt || Math.abs(aheadFt) <= RADII.arrivalRadiusFt) armed = true;
    if (c.update(1, { aheadFt, distFt, armed, ...RADII })) return CORNER_ALONG - along;
  }
  return -Infinity;
}

describe("ArrivalConfirmer: walking to a corner with ~5 m GPS noise", () => {
  const early = Array.from({ length: 30 }, (_, i) => earlyAtConfirm(5, i + 1));
  const sorted = early.slice().sort((a, b) => a - b);

  it("always confirms the corner", () => {
    expect(Math.min(...early)).toBeGreaterThan(-Infinity);
  });

  // Over these 30 walks the old rules confirmed a median 33 ft early (one
  // circle radius), 52 ft at the 90th percentile, and never later than 10 ft
  // BEFORE the corner. The single worst case is left unasserted: a fix pushed
  // to the inside of the turn projects onto the next leg, which no rule can
  // tell from having turned.
  it("is not biased early: median at most 15 ft early", () => {
    expect(sorted[15]).toBeLessThanOrEqual(15);
  });

  it("keeps 9 in 10 confirmations within 25 ft early", () => {
    expect(sorted[26]).toBeLessThanOrEqual(25);
  });

  it("is never more than 15 ft late", () => {
    expect(sorted[0]).toBeGreaterThanOrEqual(-15);
  });
});
