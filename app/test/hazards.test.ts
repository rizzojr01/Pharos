import { describe, expect, it } from "vitest";

import { buildHazardQuery, classifyHazard, hazardsFromElements } from "../src/lib/hazards";
import type { LonLat } from "../src/lib/beacon";

const FT_PER_DEG_LAT = 364_000;
const route: LonLat[] = [
  [-73.97, 40.78],
  [-73.97, 40.78 + 2000 / FT_PER_DEG_LAT],
];

describe("hazards", () => {
  it("classifies construction and closures, ignores the rest", () => {
    expect(classifyHazard({ highway: "construction" })?.kind).toBe("construction");
    expect(classifyHazard({ highway: "footway", construction: "minor" })?.kind).toBe("construction");
    expect(classifyHazard({ landuse: "construction" })?.kind).toBe("construction");
    expect(classifyHazard({ highway: "footway", access: "no" })?.kind).toBe("closed");
    expect(classifyHazard({ highway: "footway" })).toBeNull();
  });

  it("projects hazard geometry onto the route and drops far ones", () => {
    const near = {
      type: "way", id: 1, tags: { highway: "construction" },
      geometry: [
        { lat: 40.78 + 500 / FT_PER_DEG_LAT, lon: -73.97 + 0.00002 },
        { lat: 40.78 + 600 / FT_PER_DEG_LAT, lon: -73.97 + 0.00002 },
      ],
    };
    const far = {
      type: "way", id: 2, tags: { highway: "construction" },
      geometry: [{ lat: 40.78 + 500 / FT_PER_DEG_LAT, lon: -73.96 }],
    };
    const dupClosed = {
      type: "node", id: 3, tags: { barrier: "fence", access: "no" },
      lat: 40.78 + 560 / FT_PER_DEG_LAT, lon: -73.97,
    };
    const h = hazardsFromElements([far, dupClosed, near], route);
    expect(h).toHaveLength(1);
    expect(h[0].kind).toBe("construction"); // construction wins the merge
    expect(h[0].distanceAlongRouteFt).toBeGreaterThan(450);
    expect(h[0].distanceAlongRouteFt).toBeLessThan(650);
  });

  it("builds a bounded query", () => {
    const q = buildHazardQuery(route);
    expect(q).toMatch(/highway"="construction"/);
    expect(q).toMatch(/out geom/);
  });
});
