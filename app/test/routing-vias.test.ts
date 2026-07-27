import { describe, expect, it } from "vitest";

import { buildOsrmUrl } from "../src/lib/routing";
import type { LonLat } from "../src/lib/beacon";

const START: LonLat = [-73.955, 40.785];
const END: LonLat = [-73.965, 40.775];
const VIA_A: LonLat = [-73.96, 40.79];
const VIA_B: LonLat = [-73.958, 40.782];

const PLAIN = { kind: "osrm" as const, url: "https://r.example/route/v1/foot" };
const SMOOTH = { ...PLAIN, pickSmoothest: true };

describe("buildOsrmUrl", () => {
  it("keeps the existing 2-coordinate URL shape", () => {
    expect(buildOsrmUrl(PLAIN, [START, END])).toBe(
      "https://r.example/route/v1/foot/-73.955,40.785;-73.965,40.775" +
        "?overview=full&geometries=geojson",
    );
  });

  it("requests alternatives on plain start->end smoothest routes", () => {
    expect(buildOsrmUrl(SMOOTH, [START, END])).toContain("&alternatives=3");
  });

  it("joins vias in order between start and end", () => {
    const url = buildOsrmUrl(PLAIN, [START, VIA_A, VIA_B, END]);
    expect(url).toContain(
      "/-73.955,40.785;-73.96,40.79;-73.958,40.782;-73.965,40.775?",
    );
  });

  it("drops alternatives when vias are present (OSRM rejects >2 waypoints)", () => {
    const url = buildOsrmUrl(SMOOTH, [START, VIA_A, END]);
    expect(url).not.toContain("alternatives");
    expect(url).toContain("overview=full&geometries=geojson");
  });

  it("builds a loop URL when start and end coincide around vias", () => {
    const url = buildOsrmUrl(PLAIN, [START, VIA_A, VIA_B, START]);
    expect(url.split(";")).toHaveLength(4);
    expect(url.startsWith("https://r.example/route/v1/foot/-73.955,40.785;")).toBe(
      true,
    );
  });
});
