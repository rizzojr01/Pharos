import { describe, expect, it } from "vitest";

import { type LonLat } from "../src/lib/beacon";
import { beaconAlongsFt, cumulativePolylineLengthsFt, pointAtAlongFt, projectPointOntoPolylineFt } from "../src/lib/crossings";
import { ShadowArrivalTracker, type ShadowEnv } from "../src/lib/shadowArrival";

// Straight route east, 600 ft, beacons every 100 ft.
const M = 111_195 * Math.cos((40.66 * Math.PI) / 180);
const pt = (ft: number): LonLat => [-73.97 + ft / 3.28084 / M, 40.66];
const ROUTE = [pt(0), pt(600)];
const CUM = cumulativePolylineLengthsFt(ROUTE);
const BEACONS = [0, 100, 200, 300, 400, 500, 600].map(pt);
const ALONG = beaconAlongsFt(BEACONS, ROUTE, CUM);

const env = (navIdx: number, over: Partial<ShadowEnv> = {}): ShadowEnv => ({
  beacons: BEACONS, beaconAlongFts: ALONG, arrivalRadiusFt: 20, innerRadiusFt: 15, passedFt: 20,
  maxOffRouteFt: 75, routeTotalFt: 600, loopLike: false, loopMinProgress: 0.5, precise: true, navIdx, ...over,
});
const at = (ft: number) => {
  const pos = pointAtAlongFt(ROUTE, CUM, ft);
  const p = projectPointOntoPolylineFt(pos, ROUTE, CUM, null);
  return { pos, proj: { alongFt: p.distanceAlongRouteFt, offRouteFt: p.offRouteFt } };
};

/** Walk 0 -> 600 ft in 5 ft steps (lagFt behind the walker); returns the
 *  confirms with the walker's true position at that moment. */
function walk(lagFt: number, over: Partial<ShadowEnv> = {}) {
  const t = new ShadowArrivalTracker(1);
  const out: { idx: number; walkerFt: number; aheadFt: number | null; rule: string }[] = [];
  for (let ft = 0; ft <= 640; ft += 5) {
    const c = t.update(at(Math.max(0, Math.min(600, ft - lagFt))), env(1, over));
    if (c) out.push({ idx: c.beaconIdx, walkerFt: ft, aheadFt: c.aheadFt, rule: c.rule });
  }
  return out;
}

describe("ShadowArrivalTracker", () => {
  it("confirms every beacon once, in order, near the beacon (precise cues)", () => {
    const c = walk(0);
    expect(c.map((x) => x.idx)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const x of c.slice(0, -1)) {
      expect(x.rule).toBe("along");
      expect(x.aheadFt!).toBeLessThanOrEqual(10); // INNER_ALONG_FT
      expect(Math.abs(x.walkerFt - ALONG[x.idx])).toBeLessThanOrEqual(10);
    }
    expect(c.at(-1)!.rule).toBe("final");
  });

  it("a lagging method confirms later by about its lag", () => {
    const now = walk(0), late = walk(15);
    for (let i = 0; i < 5; i++) {
      expect(late[i].idx).toBe(now[i].idx);
      expect(late[i].walkerFt - now[i].walkerFt).toBeGreaterThanOrEqual(10);
      expect(late[i].walkerFt - now[i].walkerFt).toBeLessThanOrEqual(20);
    }
  });

  it("standard cues confirm inside the arrival radius", () => {
    const c = walk(0, { precise: false });
    expect(c.map((x) => x.idx)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(c.slice(0, -1).every((x) => x.rule === "circle" && ALONG[x.idx] - x.walkerFt <= 20)).toBe(true);
  });

  it("never re-confirms the final beacon, and resyncs when navigation goes back", () => {
    const t = new ShadowArrivalTracker(5);
    let finals = 0;
    for (let ft = 480; ft <= 600; ft += 5) if (t.update(at(ft), env(5))?.beaconIdx === 6) finals++;
    for (let i = 0; i < 10; i++) if (t.update(at(600), env(6))) finals++;
    expect(finals).toBe(1);
    // Navigation backtracks to beacon 3: the tracker follows.
    t.update(at(290), env(3));
    expect(t.targetIdx).toBe(3);
    // A tracker merely ahead of navigation keeps its own target.
    const ahead = new ShadowArrivalTracker(2);
    for (let ft = 150; ft <= 410; ft += 5) ahead.update(at(ft), env(2)); // navigation stays at 2
    expect(ahead.targetIdx).toBe(5);
    expect(t.targetIdx).toBe(3);
  });

  it("does nothing without beacons", () => {
    expect(new ShadowArrivalTracker(0).update(at(10), env(0, { beacons: [], beaconAlongFts: [] }))).toBeNull();
  });
});
