import { describe, expect, it } from "vitest";

import {
  directionPhrase,
  NearbyWatcher,
  type NearbyCrossing,
  type NearbyPoi,
} from "../src/lib/nearby";
import type { LonLat } from "../src/lib/beacon";

// ~40.77N Manhattan-ish. 0.0001 deg lon ~ 27.7 ft, 0.0001 deg lat ~ 36.5 ft.
const USER: LonLat = [-73.97, 40.77];
const NORTH_40FT: LonLat = [-73.97, 40.77011]; // ~40 ft due north
const EAST_50FT: LonLat = [-73.96982, 40.77]; // ~50 ft due east
const FAR_NORTH: LonLat = [-73.97, 40.7715]; // ~550 ft north

/** Seed the private working set so tick() runs without a network fetch.
 *  (Fetching is best-effort/async and separately swallowed; the announce
 *  policy is the load-bearing logic worth pinning.) */
function seeded(
  crossings: NearbyCrossing[],
  pois: NearbyPoi[] = [],
): NearbyWatcher {
  const w = new NearbyWatcher();
  const raw = w as unknown as {
    crossings: NearbyCrossing[];
    pois: NearbyPoi[];
    fetchCenter: LonLat | null;
    lastFetchAt: number;
  };
  raw.crossings = crossings;
  raw.pois = pois;
  raw.fetchCenter = USER; // suppress the initial fetch
  raw.lastFetchAt = Date.now();
  return w;
}

const XING: NearbyCrossing = {
  id: "node/1",
  pos: NORTH_40FT,
  kind: "signals",
  audibleSignal: true,
};

describe("directionPhrase", () => {
  it("labels ahead / right / left / behind from the heading", () => {
    expect(directionPhrase(USER, NORTH_40FT, 0)).toBe("ahead");
    expect(directionPhrase(USER, NORTH_40FT, 270)).toBe("to your right");
    expect(directionPhrase(USER, NORTH_40FT, 90)).toBe("to your left");
    expect(directionPhrase(USER, NORTH_40FT, 180)).toBe("behind you");
  });

  it("falls back to a bare phrase without a heading", () => {
    expect(directionPhrase(USER, NORTH_40FT, null)).toBe("away");
  });
});

describe("NearbyWatcher crossing callouts", () => {
  it("warns once for a crossing ahead, with kind and signal detail", () => {
    const w = seeded([XING]);
    const first = w.tick(USER, 0, { crossings: true, pois: false });
    expect(first).toHaveLength(1);
    expect(first[0].kind).toBe("crossing");
    expect(first[0].message).toMatch(/Street crossing \d+ feet ahead/);
    expect(first[0].message).toContain("traffic signal");
    expect(first[0].message).toContain("audible signal");
    // Same spot, next fix: already announced, stays silent.
    expect(w.tick(USER, 0, { crossings: true, pois: false })).toHaveLength(0);
  });

  it("ignores a crossing outside the forward cone unless on top of it", () => {
    const w = seeded([XING]);
    // Heading due south: the crossing 40 ft north is behind the user.
    expect(w.tick(USER, 180, { crossings: true, pois: false })).toHaveLength(0);
  });

  it("re-arms after the user moves away and returns", () => {
    const w = seeded([XING]);
    expect(w.tick(USER, 0, { crossings: true, pois: false })).toHaveLength(1);
    // Walk far away (past the re-arm radius), then come back.
    expect(w.tick(FAR_NORTH, 0, { crossings: true, pois: false })).toHaveLength(0);
    expect(w.tick(USER, 0, { crossings: true, pois: false })).toHaveLength(1);
  });

  it("stays silent when the channel is off", () => {
    const w = seeded([XING]);
    expect(w.tick(USER, 0, { crossings: false, pois: false })).toHaveLength(0);
  });
});

describe("NearbyWatcher place callouts", () => {
  const POI: NearbyPoi = {
    id: "way/2",
    pos: EAST_50FT,
    name: "Loeb Boathouse",
    category: "restaurant",
  };

  it("announces the nearest place once, with direction", () => {
    const w = seeded([], [POI]);
    const out = w.tick(USER, 0, { crossings: false, pois: true });
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe("poi");
    expect(out[0].message).toMatch(/^Loeb Boathouse, \d+ feet/);
    expect(out[0].message).toContain("right");
    // Rate-limited + already announced: silent on the next fix.
    expect(w.tick(USER, 0, { crossings: false, pois: true })).toHaveLength(0);
  });

  it("does not announce places beyond the radius", () => {
    const far: NearbyPoi = { ...POI, id: "way/3", pos: FAR_NORTH };
    const w = seeded([], [far]);
    expect(w.tick(USER, 0, { crossings: false, pois: true })).toHaveLength(0);
  });
});
