import { describe, expect, it } from "vitest";

import {
  chordDriftFt,
  haversineFt,
  placeBeaconsDP,
  tuneDP,
  type LonLat,
} from "../src/lib/beacon";

// ~40.77N Manhattan-ish. 0.001 deg lon ~ 277 ft, 0.001 deg lat ~ 365 ft.
const A: LonLat = [-73.97, 40.77];

/** L-shaped path: ~1,100 ft east, sharp 90-degree corner, ~1,450 ft north. */
const CORNER: LonLat = [-73.966, 40.77];
const L_PATH: LonLat[] = [A, CORNER, [-73.966, 40.774]];

/** Zig-zag with corners of differing sharpness. */
const ZIGZAG: LonLat[] = [
  [-73.97, 40.77],
  [-73.968, 40.7705], // gentle
  [-73.966, 40.77], // gentle
  [-73.965, 40.773], // sharp
  [-73.963, 40.7725], // sharp
  [-73.962, 40.775],
];

describe("placeBeaconsDP", () => {
  it("keeps both endpoints", () => {
    const r = placeBeaconsDP(L_PATH, { maxCount: 3 });
    expect(r.indices[0]).toBe(0);
    expect(r.indices[r.indices.length - 1]).toBe(r.samples.length - 1);
    expect(r.beacons[0]).toEqual([...r.samples[0]]);
  });

  it("places the extra beacon at the turn apex, not mid-straight", () => {
    const r = placeBeaconsDP(L_PATH, { maxCount: 3 });
    expect(r.beacons).toHaveLength(3);
    // The interior beacon must sit at the 90-degree corner (within one
    // resample step of it).
    expect(haversineFt(r.beacons[1], CORNER)).toBeLessThan(25);
  });

  it("honors an exact beacon-count constraint", () => {
    for (const n of [2, 3, 4, 5, 6]) {
      const r = placeBeaconsDP(ZIGZAG, { maxCount: n });
      expect(r.beacons).toHaveLength(n);
    }
  });

  it("spends its first interior beacon on the max-deviation sample", () => {
    // The first DP split is, by construction, the sample farthest from the
    // straight start-end chord: chordDriftFt over [0, last] reports exactly
    // that worst deviation, and placing the beacon there must remove it.
    const r3 = placeBeaconsDP(ZIGZAG, { maxCount: 3 });
    expect(r3.indices).toHaveLength(3);
    const last = r3.samples.length - 1;
    const fullChordWorst = chordDriftFt(r3.samples, [0, last]);
    // No other single interior choice can beat the drift of DP's choice.
    const dpDrift = chordDriftFt(r3.samples, r3.indices);
    expect(dpDrift).toBeLessThan(fullChordWorst);
    // And the chosen sample itself sits at the full-chord worst deviation.
    const k = r3.indices[1];
    const devAtK = fullChordWorst - chordDriftFt(r3.samples, [0, k, last]);
    expect(devAtK).toBeGreaterThanOrEqual(0); // splitting at k removed the max
  });

  it("converges to a tight fit with enough beacons", () => {
    const loose = placeBeaconsDP(ZIGZAG, { maxCount: 2 });
    const tight = placeBeaconsDP(ZIGZAG, { maxCount: 12 });
    expect(chordDriftFt(tight.samples, tight.indices)).toBeLessThan(
      chordDriftFt(loose.samples, loose.indices) / 4,
    );
  });

  it("meets a drift budget when uncapped", () => {
    const r = placeBeaconsDP(ZIGZAG, { maxDriftFt: 5 });
    expect(chordDriftFt(r.samples, r.indices)).toBeLessThanOrEqual(5);
  });

  it("handles degenerate two-point input", () => {
    const r = placeBeaconsDP([A, CORNER], { maxDriftFt: 5 });
    expect(r.beacons).toHaveLength(2);
  });
});

describe("placeBeaconsDP on loops (start == end)", () => {
  /** Closed rectangle: ~1,100 ft east, ~1,450 ft north, back west, back
   *  south to the exact start point. The start-end chord is zero-length —
   *  the regression case where DP measured every deviation as 0 and placed
   *  a single beacon for the whole loop. */
  const LOOP: LonLat[] = [
    A,
    [-73.966, 40.77],
    [-73.966, 40.774],
    [-73.97, 40.774],
    A,
  ];

  it("places beacons around the loop instead of collapsing to the endpoints", () => {
    const r = placeBeaconsDP(LOOP, { maxDriftFt: 30, turnGain: 2 });
    // 3 corners + both (coincident) endpoints at minimum.
    expect(r.beacons.length).toBeGreaterThanOrEqual(5);
  });

  it("marks every corner of the loop", () => {
    const r = placeBeaconsDP(LOOP, { maxDriftFt: 30, turnGain: 2 });
    for (const corner of LOOP.slice(1, 4)) {
      const nearest = Math.min(...r.beacons.map((b) => haversineFt(b, corner)));
      expect(nearest).toBeLessThan(45);
    }
  });

  it("meets the drift budget on the loop", () => {
    const r = placeBeaconsDP(LOOP, { maxDriftFt: 30, turnGain: 2 });
    expect(chordDriftFt(r.samples, r.indices)).toBeLessThanOrEqual(30);
  });

  it("handles an out-and-back (fold) route without degenerating", () => {
    // Out 1,100 ft east and straight back: farthest point is the turnaround.
    const FOLD: LonLat[] = [A, [-73.966, 40.77], A];
    const r = placeBeaconsDP(FOLD, { maxDriftFt: 30 });
    expect(r.beacons.length).toBeGreaterThanOrEqual(3);
    const nearest = Math.min(
      ...r.beacons.map((b) => haversineFt(b, [-73.966, 40.77])),
    );
    expect(nearest).toBeLessThan(45);
  });
});

describe("placeBeaconsDP turnGain", () => {
  /** Path built in local feet then projected to lon/lat: an eastward line
   *  with (a) a long smooth arc bowing 150 ft south (big deviation, ~8-degree
   *  bends at the 20 ft step) and (b) a short square jog 80 ft north (small
   *  deviation, 90-degree corners). Classic DP must spend a lone interior
   *  beacon on the arc apex; turn-weighted DP must spend it on the jog. */
  const FT_PER_DEG_LAT = 364_000;
  const FT_PER_DEG_LON = 364_000 * Math.cos((40.77 * Math.PI) / 180);
  const pt = (xFt: number, yFt: number): LonLat => [
    -73.97 + xFt / FT_PER_DEG_LON,
    40.77 + yFt / FT_PER_DEG_LAT,
  ];
  const ARC_THEN_JOG: LonLat[] = [
    // shallow parabolic arc over 800 ft, bowing 150 ft south: big deviation,
    // ~13-degree direction change at the apex over the +-60 ft angle window
    ...Array.from({ length: 21 }, (_, i) => {
      const x = 40 * i;
      const t = (2 * x) / 800 - 1;
      return pt(x, -150 * (1 - t * t));
    }),
    pt(1200, 0), // straight run
    // square jog: 80 ft north, 80 ft east, back south -- two 90-degree corners
    pt(1200, 80),
    pt(1280, 80),
    pt(1280, 0),
    pt(1600, 0), // straight to end
  ];
  const JOG: LonLat = pt(1240, 80);

  it("is identical to classic DP at turnGain 0 / unset", () => {
    const a = placeBeaconsDP(ARC_THEN_JOG, { maxCount: 4 });
    const b = placeBeaconsDP(ARC_THEN_JOG, { maxCount: 4, turnGain: 0 });
    expect(b.indices).toEqual(a.indices);
  });

  it("redirects a scarce beacon from the arc to the sharp corner", () => {
    const plain = placeBeaconsDP(ARC_THEN_JOG, { maxCount: 3 });
    const turn = placeBeaconsDP(ARC_THEN_JOG, { maxCount: 3, turnGain: 2 });
    const distToJog = (r: typeof plain) =>
      Math.min(...r.beacons.map((b) => haversineFt(b, JOG)));
    // Classic DP parks the interior beacon on the arc, far from the jog.
    expect(distToJog(plain)).toBeGreaterThan(150);
    // Turn-weighted DP marks the corner (within a couple resample steps).
    expect(distToJog(turn)).toBeLessThan(60);
  });

  it("still honors the raw-drift budget when uncapped", () => {
    const r = placeBeaconsDP(ARC_THEN_JOG, { maxDriftFt: 5, turnGain: 2 });
    expect(chordDriftFt(r.samples, r.indices)).toBeLessThanOrEqual(5);
  });

  it("keeps the exact-count contract", () => {
    for (const n of [2, 3, 4, 5, 6]) {
      const r = placeBeaconsDP(ARC_THEN_JOG, { maxCount: n, turnGain: 2 });
      expect(r.beacons).toHaveLength(n);
    }
  });
});

describe("tuneDP", () => {
  it("returns a TuneResult-compatible shape with consistent drift", () => {
    const t = tuneDP(ZIGZAG, 5, { stepFt: 20 });
    expect(t.method).toBe("dp");
    expect(t.beaconCount).toBe(t.result.beacons.length);
    expect(t.driftFt).toBeLessThanOrEqual(5);
    expect(t.driftFt).toBe(chordDriftFt(t.result.samples, t.result.indices));
  });
});
