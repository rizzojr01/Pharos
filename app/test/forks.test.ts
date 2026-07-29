import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchForks, forksFromWays } from "../src/lib/forks";
import type { LonLat } from "../src/lib/beacon";

// East-west route along latitude 40.77: ~1,100 ft.
const ROUTE: LonLat[] = [
  [-73.97, 40.77],
  [-73.966, 40.77],
];
const MATCH_BUFFER_FT = 6 * 3.28084;

/** Overpass way helper: geometry from lon/lat pairs, node ids supplied. */
function way(
  id: number,
  nodeIds: number[],
  pts: LonLat[],
  tags: Record<string, string> = { highway: "footway" },
) {
  return {
    type: "way",
    id,
    nodes: nodeIds,
    geometry: pts.map(([lon, lat]) => ({ lat, lon })),
    tags,
  };
}

// The route's own way, mid-node 100 at (-73.968, 40.77).
const ROUTE_WAY = way(1, [10, 100, 11], [
  [-73.97, 40.77],
  [-73.968, 40.77],
  [-73.966, 40.77],
]);

describe("forksFromWays", () => {
  it("detects a T-junction where a walkway branches off the route", () => {
    // A side path heads north from node 100: degree 2 (route through) + 1 = 3.
    const side = way(2, [100, 200], [
      [-73.968, 40.77],
      [-73.968, 40.7705],
    ]);
    const forks = forksFromWays([ROUTE_WAY, side], ROUTE, MATCH_BUFFER_FT);
    expect(forks).toHaveLength(1);
    expect(forks[0].nodeId).toBe(100);
    expect(forks[0].branchCount).toBe(1);
    // ~554 ft along the ~1,108 ft route.
    expect(forks[0].distanceAlongRouteFt).toBeGreaterThan(500);
    expect(forks[0].distanceAlongRouteFt).toBeLessThan(610);
  });

  it("ignores a degree-2 node where ways merely meet end-to-end", () => {
    const first = way(1, [10, 100], [
      [-73.97, 40.77],
      [-73.968, 40.77],
    ]);
    const second = way(2, [100, 11], [
      [-73.968, 40.77],
      [-73.966, 40.77],
    ]);
    expect(forksFromWays([first, second], ROUTE, MATCH_BUFFER_FT)).toHaveLength(0);
  });

  it("does not count the route's own continuation as a branch", () => {
    // Degree-4 crossroads, but the extra ways run along the route bearing
    // (east and west): branches within 30 degrees of route fwd/back are
    // the route itself.
    const eastStub = way(2, [100, 201], [
      [-73.968, 40.77],
      [-73.9675, 40.77],
    ]);
    const forks = forksFromWays([ROUTE_WAY, eastStub], ROUTE, MATCH_BUFFER_FT);
    expect(forks).toHaveLength(0);
  });

  it("finds the same junction on both passes of an out-and-back", () => {
    const fold: LonLat[] = [
      [-73.97, 40.77],
      [-73.966, 40.77],
      [-73.97, 40.77],
    ];
    const side = way(2, [100, 200], [
      [-73.968, 40.77],
      [-73.968, 40.7705],
    ]);
    const forks = forksFromWays([ROUTE_WAY, side], fold, MATCH_BUFFER_FT);
    expect(forks).toHaveLength(2);
    const [a, b] = forks.map((f) => f.distanceAlongRouteFt);
    expect(b - a).toBeGreaterThan(500); // outbound and return passes
  });

  it("drops junctions off the route corridor", () => {
    const farWay = way(2, [300, 301, 302], [
      [-73.968, 40.772],
      [-73.9675, 40.772],
      [-73.967, 40.772],
    ]);
    const farSide = way(3, [301, 400], [
      [-73.9675, 40.772],
      [-73.9675, 40.773],
    ]);
    expect(
      forksFromWays([ROUTE_WAY, farWay, farSide], ROUTE, MATCH_BUFFER_FT),
    ).toHaveLength(0);
  });

  it("trims forks adjacent to the route endpoints", () => {
    const side = way(2, [10, 500], [
      [-73.97, 40.77],
      [-73.97, 40.7705],
    ]);
    // Junction at the very start (node 10, degree 3): trimmed.
    const startWay = way(1, [10, 100, 11], ROUTE_WAY.geometry.map((g) => [g.lon, g.lat] as LonLat));
    expect(forksFromWays([startWay, side], ROUTE, MATCH_BUFFER_FT)).toHaveLength(0);
  });
});

describe("fetchForks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns [] on network failure (best-effort contract)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await fetchForks(ROUTE)).toEqual([]);
  });

  it("returns [] on HTTP error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("busy", { status: 429 })),
    );
    expect(await fetchForks(ROUTE)).toEqual([]);
  });

  it("excludes crossings and non-walkable ways in the query", async () => {
    const spy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", spy);
    await fetchForks(ROUTE);
    const body = (spy.mock.calls[0][1] as RequestInit).body as string;
    expect(body).toContain('"footway"!="crossing"');
    expect(body).toContain("footway|path|pedestrian|steps|cycleway");
    expect(body).not.toContain("service");
  });
});
