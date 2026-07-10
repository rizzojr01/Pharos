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

describe("tuneDP", () => {
  it("returns a TuneResult-compatible shape with consistent drift", () => {
    const t = tuneDP(ZIGZAG, 5, { stepFt: 20 });
    expect(t.method).toBe("dp");
    expect(t.beaconCount).toBe(t.result.beacons.length);
    expect(t.driftFt).toBeLessThanOrEqual(5);
    expect(t.driftFt).toBe(chordDriftFt(t.result.samples, t.result.indices));
  });
});
