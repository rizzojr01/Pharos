import { describe, expect, it } from "vitest";

import {
  buildLoopOptions,
  describeLengthFt,
  destinationPoint,
  insertAlongChainLabeled,
  matchContextPlace,
  outsideBounds,
  parsePlaceContext,
  placeWarnings,
  refineLoopVias,
  scaleAbout,
  targetLoopFt,
  validateIntent,
  WALK_FT_PER_MIN,
  PATH_FACTOR,
  type NamedPlace,
} from "../src/lib/nlRoute";
import { bearingDeg, haversineFt, polylineLengthFt, type LonLat } from "../src/lib/beacon";
import type { RouteResult } from "../src/lib/routing";

const START: LonLat = [-73.969, 40.782];

const BASE = {
  start_query: null,
  end_query: null,
  via_queries: [],
  amenity_stops: [],
  roundtrip: true,
  profile_hint: "none",
  spoken_gloss: "a walk",
};

describe("validateIntent: open-ended + clarify fields", () => {
  it("reads minutes/distance and tolerates their absence (older proxy)", () => {
    expect(validateIntent({ ...BASE, walk_minutes: 20 }).walk_minutes).toBe(20);
    expect(validateIntent({ ...BASE, walk_distance_ft: 5280 }).walk_distance_ft).toBe(5280);
    const i = validateIntent(BASE);
    expect(i.walk_minutes).toBeNull();
    expect(i.walk_distance_ft).toBeNull();
    expect(i.clarify).toBeNull();
  });

  it("drops non-positive or non-numeric durations", () => {
    expect(validateIntent({ ...BASE, walk_minutes: -5 }).walk_minutes).toBeNull();
    expect(validateIntent({ ...BASE, walk_minutes: "20" }).walk_minutes).toBeNull();
  });

  it("keeps a well-formed clarify and rejects junk", () => {
    const ok = validateIntent({
      ...BASE,
      clarify: { question: "Zoo or center?", options: ["Central Park Zoo", "", "the center", 3, "x", "y"] },
    });
    expect(ok.clarify).toEqual({ question: "Zoo or center?", options: ["Central Park Zoo", "the center", "x"] });
    expect(validateIntent({ ...BASE, clarify: { question: "", options: ["a"] } }).clarify).toBeNull();
    expect(validateIntent({ ...BASE, clarify: { question: "q", options: [] } }).clarify).toBeNull();
    expect(validateIntent({ ...BASE, clarify: "huh" }).clarify).toBeNull();
  });
});

describe("targetLoopFt", () => {
  it("prefers distance, then minutes, then a 20 minute default", () => {
    expect(targetLoopFt({ walk_minutes: 10, walk_distance_ft: 3000 })).toBe(3000);
    expect(targetLoopFt({ walk_minutes: 10, walk_distance_ft: null })).toBeCloseTo(10 * WALK_FT_PER_MIN, 3);
    expect(targetLoopFt({ walk_minutes: null, walk_distance_ft: null })).toBeCloseTo(20 * WALK_FT_PER_MIN, 3);
  });
  it("clamps absurd requests", () => {
    expect(targetLoopFt({ walk_minutes: 1, walk_distance_ft: null })).toBe(800);
    expect(targetLoopFt({ walk_minutes: 600, walk_distance_ft: null })).toBe(5 * 5280);
  });
});

describe("flat-earth helpers", () => {
  it("destinationPoint lands at the asked distance and bearing", () => {
    const p = destinationPoint(START, 45, 2000);
    expect(haversineFt(START, p)).toBeCloseTo(2000, -1);
    expect(bearingDeg(START, p)).toBeCloseTo(45, 0);
  });
  it("scaleAbout doubles the radius", () => {
    const p = destinationPoint(START, 90, 1000);
    expect(haversineFt(START, scaleAbout(START, p, 2))).toBeCloseTo(2000, -1);
  });
  it("describeLengthFt speaks feet for short and miles for long", () => {
    expect(describeLengthFt(1234)).toMatch(/1230 feet/);
    expect(describeLengthFt(5280)).toMatch(/1\.0 miles/);
  });
});

function place(name: string, bearing: number, distFt: number): NamedPlace {
  return { name, pos: destinationPoint(START, bearing, distFt) };
}

describe("buildLoopOptions", () => {
  const target = 20 * WALK_FT_PER_MIN; // ~5100 ft
  const side = target / PATH_FACTOR / 3; // ~1300 ft

  it("pairs landmarks at the right distance into distinct triangles", () => {
    const places = [
      place("Fountain", 0, side),
      place("Castle", 70, side * 1.1),
      place("Bridge", 180, side * 0.9),
      place("Meadow", 250, side),
      place("Far Tower", 90, side * 4), // too far: ignored
      place("Bench", 10, 50), // too near: ignored
    ];
    const opts = buildLoopOptions(START, target, places);
    expect(opts.length).toBeGreaterThanOrEqual(2);
    expect(opts.length).toBeLessThanOrEqual(3);
    for (const o of opts) {
      expect(o.synthetic).toBe(false);
      expect(o.vias).toHaveLength(2);
      expect(o.label).not.toMatch(/Far Tower|Bench/);
      // Both corners roughly a side away: a real loop, not a line.
      for (const v of o.vias) {
        const d = haversineFt(START, v);
        expect(d).toBeGreaterThan(side * 0.5);
        expect(d).toBeLessThan(side * 1.5);
      }
    }
    // Options head in genuinely different directions (>= 60 deg apart).
    const bearings = opts.map((o) => bearingDeg(START, o.vias[0]));
    for (let i = 0; i < bearings.length; i++) {
      for (let j = i + 1; j < bearings.length; j++) {
        const diff = Math.abs(((bearings[i] - bearings[j] + 540) % 360) - 180);
        expect(diff).toBeGreaterThanOrEqual(60);
      }
    }
  });

  it("invents a second corner when only one landmark fits", () => {
    const opts = buildLoopOptions(START, target, [place("Fountain", 0, side)]);
    expect(opts).toHaveLength(1);
    expect(opts[0].viaLabels).toEqual(["Fountain", null]);
    expect(opts[0].label).toMatch(/different way/);
  });

  it("falls back to three compass-spread synthetic loops", () => {
    const opts = buildLoopOptions(START, target, []);
    expect(opts).toHaveLength(3);
    for (const o of opts) {
      expect(o.synthetic).toBe(true);
      expect(o.viaLabels).toEqual([null, null]);
      expect(haversineFt(START, o.vias[0])).toBeCloseTo(side, -1);
    }
    // Straight-line perimeter approximates target / PATH_FACTOR.
    const o = opts[0];
    const perim =
      haversineFt(START, o.vias[0]) + haversineFt(o.vias[0], o.vias[1]) + haversineFt(o.vias[1], START);
    expect(perim / (target / PATH_FACTOR)).toBeCloseTo(1, 1);
  });

  it("never picks landmarks outside the park when bounds are known", () => {
    const inside = place("Lake", 0, side);
    const outside = place("Museum", 90, side);
    const park = {
      south: START[1] - 0.02,
      north: START[1] + 0.02,
      west: START[0] - 0.001,
      east: START[0] + 0.001,
    };
    expect(outsideBounds(outside.pos, park)).toBe(true);
    expect(outsideBounds(inside.pos, park)).toBe(false);
    const opts = buildLoopOptions(START, target, [inside, outside], park);
    expect(opts.every((o) => !o.label.includes("Museum"))).toBe(true);
  });
});

describe("refineLoopVias", () => {
  const fakeRouter =
    (meander: number) =>
    async (vias: LonLat[]): Promise<RouteResult> => {
      const coords: LonLat[] = [START, ...vias, START];
      return {
        coords,
        backend: "fake",
        distanceFt: polylineLengthFt(coords) * meander,
        durationSec: null,
      };
    };

  it("rescales synthetic corners toward the target length", async () => {
    const target = 5000;
    const vias = [destinationPoint(START, 0, 400), destinationPoint(START, 60, 400)];
    const { vias: out, route } = await refineLoopVias(START, vias, target, fakeRouter(1.6), {
      synthetic: true,
    });
    expect(Math.abs((route.distanceFt ?? 0) / target - 1)).toBeLessThanOrEqual(0.2);
    expect(haversineFt(START, out[0])).toBeGreaterThan(400);
  });

  it("leaves named loops alone (one routing call)", async () => {
    let calls = 0;
    const router = async (vias: LonLat[]) => {
      calls++;
      return fakeRouter(3)(vias);
    };
    const vias = [destinationPoint(START, 0, 400), destinationPoint(START, 60, 400)];
    const { vias: out } = await refineLoopVias(START, vias, 5000, router, { synthetic: false });
    expect(calls).toBe(1);
    expect(out).toEqual(vias);
  });
});

describe("parsePlaceContext", () => {
  const elements = [
    {
      type: "relation", id: 1, tags: { leisure: "park", name: "Central Park" },
      bounds: { minlat: 40.764, minlon: -73.981, maxlat: 40.800, maxlon: -73.949 },
    },
    {
      type: "way", id: 2, tags: { leisure: "park", name: "Strawberry Fields" },
      bounds: { minlat: 40.775, minlon: -73.976, maxlat: 40.777, maxlon: -73.974 },
    },
    { // bigger than Central Park but the user is not inside it: ignored
      type: "relation", id: 7, tags: { leisure: "park", name: "Riverside Park" },
      bounds: { minlat: 40.77, minlon: -73.995, maxlat: 40.83, maxlon: -73.98 },
    },
    { type: "node", id: 3, lat: 40.7735, lon: -73.9709, tags: { tourism: "attraction", name: "Bethesda Fountain" } },
    { type: "way", id: 4, center: { lat: 40.7756, lon: -73.9718 }, tags: { man_made: "bridge", name: "Bow Bridge" } },
    { type: "way", id: 5, center: { lat: 40.7757, lon: -73.9719 }, tags: { bridge: "yes", name: "Bow Bridge" } },
    { type: "node", id: 6, lat: 40.78, lon: -73.96, tags: { tourism: "viewpoint" } }, // unnamed: dropped
  ];
  const ctx = parsePlaceContext(elements as unknown as Parameters<typeof parsePlaceContext>[0], [-73.971, 40.774]);

  it("picks the largest park that contains the user, ignoring others", () => {
    expect(ctx.parkName).toBe("Central Park");
    expect(ctx.parkBounds?.south).toBeCloseTo(40.764, 3);
  });
  it("uses no area queries (self-hosted Overpass has areas disabled)", async () => {
    const { placeContextQuery } = await import("../src/lib/nlRoute");
    const q = placeContextQuery(START);
    expect(q).not.toMatch(/is_in|area\./);
    expect(q).toMatch(/out bb tags/);
  });
  it("dedupes places by name and sorts nearest first", () => {
    expect(ctx.places.map((p) => p.name)).toEqual(["Bethesda Fountain", "Bow Bridge"]);
  });
  it("is empty-safe", () => {
    const empty = parsePlaceContext([], START);
    expect(empty.parkName).toBeNull();
    expect(empty.places).toEqual([]);
  });

  it("matchContextPlace finds names ignoring the locality suffix", () => {
    expect(matchContextPlace("Bow Bridge, Central Park", ctx.places)?.name).toBe("Bow Bridge");
    expect(matchContextPlace("bethesda", ctx.places)?.name).toBe("Bethesda Fountain");
    expect(matchContextPlace("Wollman Rink", ctx.places)).toBeNull();
  });

  it("placeWarnings flags leaving the park and far destinations", () => {
    const inPark: LonLat = [-73.965, 40.78];
    const farOut: LonLat = [-73.90, 40.70];
    expect(placeWarnings("The Lake", inPark, [-73.971, 40.774], ctx)).toEqual([]);
    const w = placeWarnings("Prospect Park", farOut, [-73.971, 40.774], ctx);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/outside Central Park/);
    expect(w[0]).toMatch(/miles/);
    // No park known: only the distance heads-up, and only when far.
    expect(placeWarnings("X", inPark, [-73.971, 40.774], null)).toEqual([]);
    expect(placeWarnings("X", farOut, [-73.971, 40.774], null)[0]).toMatch(/about .* miles away/);
  });
});

describe("insertAlongChainLabeled", () => {
  it("keeps labels attached to their points in walking order", () => {
    const a = destinationPoint(START, 0, 1000);
    const b = destinationPoint(START, 0, 2000);
    const end = destinationPoint(START, 0, 3000);
    const fountain = destinationPoint(START, 2, 1500);
    const merged = insertAlongChainLabeled([START, a, b, end], ["A", null], [
      { pos: fountain, label: "a water fountain" },
    ]);
    expect(merged.vias).toEqual([a, fountain, b]);
    expect(merged.labels).toEqual(["A", "a water fountain", null]);
  });
});

describe("withTimeout", () => {
  it("returns the value when it settles in time", async () => {
    const { withTimeout } = await import("../src/lib/nlRoute");
    expect(await withTimeout(Promise.resolve(7), 50, 0)).toBe(7);
  });
  it("falls back when the promise hangs or rejects", async () => {
    const { withTimeout } = await import("../src/lib/nlRoute");
    const hang = new Promise<number>(() => {});
    expect(await withTimeout(hang, 20, -1)).toBe(-1);
    expect(await withTimeout(Promise.reject(new Error("x")), 20, -2)).toBe(-2);
  });
});

describe("tooFarMessage", () => {
  it("states the distance and how to phrase a walk that starts there", async () => {
    const { tooFarMessage } = await import("../src/lib/nlRoute");
    const m = tooFarMessage("Central Park", 40 * 5280);
    expect(m).toMatch(/Central Park is about 40\.0 miles from you/);
    expect(m).toMatch(/from Columbus Circle around Central Park/);
  });
});

describe("loopOverlapFraction", () => {
  it("is near 1 for an out-and-back and near 0 for a triangle", async () => {
    const { loopOverlapFraction } = await import("../src/lib/nlRoute");
    const far = destinationPoint(START, 0, 2000);
    const outAndBack: LonLat[] = [START, destinationPoint(START, 0, 1000), far, destinationPoint(START, 0, 1000), START];
    expect(loopOverlapFraction(outAndBack)).toBeGreaterThan(0.9);
    const tri: LonLat[] = [START, destinationPoint(START, 0, 2000), destinationPoint(START, 60, 2000), START];
    expect(loopOverlapFraction(tri)).toBeLessThan(0.15);
    expect(loopOverlapFraction([START, far])).toBe(0);
  });
});
