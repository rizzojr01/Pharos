import { describe, expect, it } from "vitest";

import {
  chordDriftFt,
  classifyBeacons,
  cornerAnchorsAlongFt,
  haversineFt,
  placeBeaconsDP,
  TURN_GAIN,
  type LonLat,
} from "../src/lib/beacon";

// ~40.77N Manhattan-ish. 0.001 deg lon ~ 277 ft, 0.001 deg lat ~ 365 ft.
const A: LonLat = [-73.97, 40.77];
const CORNER: LonLat = [-73.966, 40.77];

/** L-shaped path: ~1,100 ft east, sharp 90-degree corner, ~1,450 ft north. */
const L_PATH: LonLat[] = [A, CORNER, [-73.966, 40.774]];

const ZIGZAG: LonLat[] = [
  [-73.97, 40.77],
  [-73.968, 40.7705],
  [-73.966, 40.77],
  [-73.965, 40.773],
  [-73.963, 40.7725],
  [-73.962, 40.775],
];

/** Closed rectangle loop (start == end), 4 right-angle corners. */
const LOOP: LonLat[] = [
  A,
  [-73.966, 40.77],
  [-73.966, 40.774],
  [-73.97, 40.774],
  A,
];

/** Gentle arc: eastward 1,600 ft bowing ~60 ft south -- radius far above
 *  the corner-anchor cutoff, no sample should qualify. */
const FT_PER_DEG_LAT = 364_000;
const FT_PER_DEG_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
const GENTLE_ARC: LonLat[] = Array.from({ length: 41 }, (_, i) => {
  const x = 40 * i;
  const t = (2 * x) / 1600 - 1;
  return [
    -73.97 + x / FT_PER_DEG_LON,
    40.77 - (60 * (1 - t * t)) / FT_PER_DEG_LAT,
  ] as LonLat;
});

describe("cornerAnchorsAlongFt (raw-vertex)", () => {
  it("finds the corner at its exact along-route position and vertex", () => {
    const anchors = cornerAnchorsAlongFt(L_PATH, 50);
    expect(anchors).toHaveLength(1);
    // The L corner is at the end of the first ~1,100 ft leg -- exact.
    const legFt = haversineFt(L_PATH[0], L_PATH[1]);
    expect(Math.abs(anchors[0].alongFt - legFt)).toBeLessThan(1);
    expect(anchors[0].pos).toEqual(CORNER);
  });

  it("finds no corners on a gentle arc", () => {
    expect(cornerAnchorsAlongFt(GENTLE_ARC, 50)).toHaveLength(0);
  });

  it("finds all three interior corners of a rectangle loop", () => {
    const anchors = cornerAnchorsAlongFt(LOOP, 50);
    expect(anchors).toHaveLength(3);
  });

  it("keeps adjacent opposite-direction corners distinct", () => {
    // Right-left jog 100 ft apart: window-based detection cancelled these;
    // raw vertices must report both.
    const FT_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
    const FT_LAT = 364_000;
    const pt = (x: number, y: number): LonLat => [
      -73.97 + x / FT_LON,
      40.77 + y / FT_LAT,
    ];
    const JOG: LonLat[] = [pt(0, 0), pt(300, 0), pt(300, 100), pt(600, 100)];
    const anchors = cornerAnchorsAlongFt(JOG, 50);
    expect(anchors).toHaveLength(2);
    expect(Math.abs(anchors[0].alongFt - 300)).toBeLessThan(1);
    expect(Math.abs(anchors[1].alongFt - 400)).toBeLessThan(1);
  });

  it("merges a router-split corner into one cluster", () => {
    // One physical 80-degree bend drawn as two 40-degree vertices 20 ft
    // apart: one corner, apex at the sharper vertex.
    const FT_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
    const FT_LAT = 364_000;
    const pt = (x: number, y: number): LonLat => [
      -73.97 + x / FT_LON,
      40.77 + y / FT_LAT,
    ];
    const SPLIT: LonLat[] = [
      pt(0, 0), pt(200, 0), pt(220, 17), pt(240, 51), pt(240, 400),
    ];
    const anchors = cornerAnchorsAlongFt(SPLIT, 50);
    expect(anchors).toHaveLength(1);
  });
});

describe("placeBeaconsDP mandatory anchors", () => {
  it("places a beacon at a sharp corner the drift budget would skip", () => {
    // The field bug: at a huge drift budget classic DP keeps only the
    // endpoints, sailing straight past the 90-degree corner.
    const without = placeBeaconsDP(L_PATH, { maxDriftFt: 2000, turnGain: TURN_GAIN });
    const nearestWithout = Math.min(
      ...without.beacons.map((b) => haversineFt(b, CORNER)),
    );
    expect(nearestWithout).toBeGreaterThan(100); // budget alone misses it
    const withAnchors = placeBeaconsDP(L_PATH, {
      maxDriftFt: 2000,
      turnGain: TURN_GAIN,
      cornerThresholdDeg: 50,
    });
    const nearestWith = Math.min(
      ...withAnchors.beacons.map((b) => haversineFt(b, CORNER)),
    );
    // EXACTLY at the corner vertex, not the nearest resample position.
    expect(nearestWith).toBeLessThan(0.1);
  });

  it("is a no-op on corner-free geometry", () => {
    const plain = placeBeaconsDP(GENTLE_ARC, { maxDriftFt: 30 });
    const anchored = placeBeaconsDP(GENTLE_ARC, {
      maxDriftFt: 30,
      cornerThresholdDeg: 50,
    });
    expect(anchored.indices).toEqual(plain.indices);
  });

  it("keeps default behavior byte-identical when options are unset", () => {
    const before = placeBeaconsDP(ZIGZAG, { maxDriftFt: 5, turnGain: 2 });
    const after = placeBeaconsDP(ZIGZAG, {
      maxDriftFt: 5,
      turnGain: 2,
      anchorsAlongFt: [],
    });
    expect(after.indices).toEqual(before.indices);
    expect(after.beacons).toEqual(before.beacons);
  });

  it("anchors every corner of a loop and still meets the drift budget", () => {
    const r = placeBeaconsDP(LOOP, {
      maxDriftFt: 30,
      turnGain: TURN_GAIN,
      cornerThresholdDeg: 50,
    });
    for (const corner of LOOP.slice(1, 4)) {
      const nearest = Math.min(...r.beacons.map((b) => haversineFt(b, corner)));
      expect(nearest).toBeLessThan(30);
    }
    expect(chordDriftFt(r.samples, r.indices)).toBeLessThanOrEqual(30);
  });

  it("places fork anchors at the requested along-route distance", () => {
    // Straight east line, no corners: a fork anchor at 500 ft must become
    // a beacon at sample 25 even though drift is zero everywhere.
    const STRAIGHT: LonLat[] = [A, [-73.964, 40.77]];
    const r = placeBeaconsDP(STRAIGHT, {
      maxDriftFt: 30,
      anchorsAlongFt: [500],
    });
    expect(r.indices).toContain(25);
    expect(chordDriftFt(r.samples, r.indices)).toBeLessThanOrEqual(30);
  });

  it("dedupes a fork within 40 ft of a corner apex (apex wins)", () => {
    const apex = Math.round(cornerAnchorsAlongFt(L_PATH, 50)[0].alongFt / 20);
    const r = placeBeaconsDP(L_PATH, {
      maxDriftFt: 2000,
      cornerThresholdDeg: 50,
      anchorsAlongFt: [(apex + 1) * 20], // 20 ft past the apex
    });
    // One beacon for the junction, at the apex, not two.
    const nearApex = r.indices.filter((i) => Math.abs(i - apex) <= 2);
    expect(nearApex).toEqual([apex]);
  });

  it("places a mandatory beacon at a street crossing and classifies it", () => {
    // Straight route, crossing at 500 ft: drift alone would never place a
    // beacon there, but the crossing anchor forces one, and classifyBeacons
    // marks exactly that beacon as "crossing".
    const STRAIGHT: LonLat[] = [A, [-73.964, 40.77]];
    const crossingAlongFt = [500];
    const r = placeBeaconsDP(STRAIGHT, {
      maxDriftFt: 30,
      anchorsAlongFt: crossingAlongFt,
    });
    const kinds = classifyBeacons(r.indices, 20, crossingAlongFt);
    expect(kinds.filter((k) => k === "crossing")).toHaveLength(1);
    expect(kinds[r.indices.indexOf(25)]).toBe("crossing");
    expect(kinds[0]).toBe("normal");
    expect(kinds[kinds.length - 1]).toBe("normal");
  });

  it("classifies a crossing merged into a nearby corner apex", () => {
    // A crossing anchor within the 40 ft dedupe window of a corner loses
    // the anchor slot to the apex, but the apex beacon must still be
    // classified as a crossing (the classifier works on along-route
    // distance, not anchor identity).
    const apex = Math.round(cornerAnchorsAlongFt(L_PATH, 50)[0].alongFt / 20);
    const crossingAlongFt = [(apex + 1) * 20];
    const r = placeBeaconsDP(L_PATH, {
      maxDriftFt: 2000,
      cornerThresholdDeg: 50,
      anchorsAlongFt: crossingAlongFt,
    });
    const kinds = classifyBeacons(r.indices, 20, crossingAlongFt);
    expect(kinds[r.indices.indexOf(apex)]).toBe("crossing");
  });

  it("drops anchors adjacent to the endpoints", () => {
    const STRAIGHT: LonLat[] = [A, [-73.964, 40.77]];
    const r = placeBeaconsDP(STRAIGHT, {
      maxDriftFt: 30,
      anchorsAlongFt: [10, 20, 1640],
    });
    // All requested anchors are within 2 samples of an endpoint: none added.
    expect(r.indices).toEqual([0, r.samples.length - 1]);
  });
});

describe("corner anchors are never merged into each other", () => {
  // Regression (field screenshot, zoo S-bend): two genuine 75-80 degree
  // corners ~100 ft apart lost one beacon to the greedy anchor merge.
  const FT_LAT = 364_000;
  const FT_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
  const pt = (x: number, y: number): LonLat => [
    -73.97 + x / FT_LON,
    40.77 + y / FT_LAT,
  ];
  // East 100 ft, sharp left (north) 100 ft, sharp right (east) 400 ft.
  const S_BEND: LonLat[] = [pt(0, 0), pt(100, 0), pt(100, 100), pt(500, 100)];

  it("keeps both corners of a tight S-bend", () => {
    const r = placeBeaconsDP(S_BEND, {
      maxDriftFt: 200,
      turnGain: TURN_GAIN,
      cornerThresholdDeg: 50,
    });
    for (const corner of [pt(100, 0), pt(100, 100)]) {
      const nearest = Math.min(...r.beacons.map((b) => haversineFt(b, corner)));
      expect(nearest).toBeLessThan(45);
    }
  });

  it("still drops a fork within 100 ft of a corner", () => {
    // Single-corner route so the window contains exactly one apex.
    const apex = Math.round(cornerAnchorsAlongFt(L_PATH, 50)[0].alongFt / 20);
    const r = placeBeaconsDP(L_PATH, {
      maxDriftFt: 2000,
      cornerThresholdDeg: 50,
      anchorsAlongFt: [(apex + 4) * 20], // fork 80 ft past the apex
    });
    const near = r.indices.filter((i) => Math.abs(i - apex) <= 5 && i !== 0);
    expect(near).toEqual([apex]);
  });
});

describe("micro-jog merge and slight-corner snapping", () => {
  const FT_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
  const FT_LAT = 364_000;
  const pt = (x: number, y: number): LonLat => [
    -73.97 + x / FT_LON,
    40.77 + y / FT_LAT,
  ];

  it("merges a street-corner curb jog into one anchor", () => {
    // Two ~34-degree bends 15 ft apart (curb cut): one physical corner.
    const JOGGY: LonLat[] = [pt(0, 0), pt(200, 0), pt(212, 8), pt(230, 8), pt(500, 8)];
    const anchors = cornerAnchorsAlongFt(JOGGY, 30);
    expect(anchors).toHaveLength(1);
  });

  it("snaps a drift-placed beacon onto a slight (sub-threshold) corner", () => {
    // A ~23-degree kink: no mandatory anchor, but with a tight budget the
    // splitter places a beacon nearby -- it must land ON the kink vertex.
    const KINK = pt(300, 0);
    const SLIGHT: LonLat[] = [pt(0, 0), KINK, pt(600, 128)]; // ~23 deg bend
    const r = placeBeaconsDP(SLIGHT, {
      maxDriftFt: 10,
      turnGain: TURN_GAIN,
      cornerThresholdDeg: 30,
    });
    const nearest = Math.min(...r.beacons.map((b) => haversineFt(b, KINK)));
    expect(nearest).toBeLessThan(0.1);
  });
});
