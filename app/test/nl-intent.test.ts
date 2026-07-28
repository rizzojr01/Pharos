import { describe, expect, it } from "vitest";

import {
  insertAlongChain,
  NlRouteError,
  pickNearest,
  queryLadder,
  validateIntent,
} from "../src/lib/nlRoute";
import type { LonLat } from "../src/lib/beacon";

const GOOD = {
  start_query: "Engineers' Gate, New York",
  end_query: null,
  via_queries: ["Jacqueline Kennedy Onassis Reservoir, New York"],
  amenity_stops: [],
  roundtrip: true,
  profile_hint: "none",
  spoken_gloss: "from the 90th Street entrance, around the reservoir, and back",
};

describe("validateIntent", () => {
  it("accepts the worked example", () => {
    const i = validateIntent(GOOD);
    expect(i.roundtrip).toBe(true);
    expect(i.via_queries).toHaveLength(1);
    expect(i.profile_hint).toBe("none");
  });

  it("rejects non-objects and missing keys", () => {
    expect(() => validateIntent(null)).toThrow(NlRouteError);
    expect(() => validateIntent("hi")).toThrow(NlRouteError);
    expect(() => validateIntent({ ...GOOD, via_queries: "reservoir" })).toThrow(
      NlRouteError,
    );
    expect(() => validateIntent({ ...GOOD, roundtrip: "yes" })).toThrow(
      NlRouteError,
    );
    expect(() => validateIntent({ ...GOOD, profile_hint: "scenic" })).toThrow(
      NlRouteError,
    );
    expect(() => validateIntent({ ...GOOD, spoken_gloss: "" })).toThrow(
      NlRouteError,
    );
  });

  it("caps vias at 3 and drops empty entries", () => {
    const i = validateIntent({
      ...GOOD,
      via_queries: ["a", "", "b", "c", "d"],
    });
    expect(i.via_queries).toEqual(["a", "b", "c"]);
  });

  it("forces roundtrip when end_query is null", () => {
    const i = validateIntent({ ...GOOD, roundtrip: false, end_query: null });
    expect(i.roundtrip).toBe(true);
  });

  it("keeps a real destination as non-roundtrip", () => {
    const i = validateIntent({
      ...GOOD,
      roundtrip: false,
      end_query: "Bethesda Fountain, Central Park",
    });
    expect(i.roundtrip).toBe(false);
    expect(i.end_query).toBe("Bethesda Fountain, Central Park");
  });

  it("speaks a rephrase suggestion on parse failure", () => {
    try {
      validateIntent({});
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(NlRouteError);
      expect((e as NlRouteError).spoken).toMatch(/rephras/i);
      expect((e as NlRouteError).stage).toBe("parse");
    }
  });

  it("keeps allowlisted amenity stops, drops unknown ones, tolerates absence", () => {
    const i = validateIntent({
      ...GOOD,
      amenity_stops: ["toilets", "helipad", "drinking_water", "bench"],
    });
    expect(i.amenity_stops).toEqual(["toilets", "drinking_water"]);
    const legacy = { ...GOOD } as Record<string, unknown>;
    delete legacy.amenity_stops;
    expect(validateIntent(legacy).amenity_stops).toEqual([]);
  });
});

describe("queryLadder", () => {
  it("degrades an over-qualified query to name + locality, then bare name", () => {
    expect(
      queryLadder("Engineers' Gate, 90th Street entrance, Central Park, New York"),
    ).toEqual([
      "Engineers' Gate, 90th Street entrance, Central Park, New York",
      "Engineers' Gate, New York",
      "Engineers' Gate",
    ]);
  });

  it("keeps short queries as-is (plus the bare name)", () => {
    expect(queryLadder("Central Park Zoo, New York")).toEqual([
      "Central Park Zoo, New York",
      "Central Park Zoo",
    ]);
    expect(queryLadder("Wollman Rink")).toEqual(["Wollman Rink"]);
  });
});

describe("pickNearest", () => {
  const near: LonLat = [-73.97, 40.77];
  const mk = (lon: number, lat: number, name: string) => ({
    display: name,
    position: [lon, lat] as LonLat,
  });

  it("prefers the nearest candidate, not the first", () => {
    const far = mk(-79.9, 32.8, "Charleston Zoo"); // wrong city, listed first
    const close = mk(-73.9719, 40.7677, "Central Park Zoo");
    expect(pickNearest([far, close], near, 33_000)).toBe(close);
  });

  it("returns null when everything is beyond walking distance", () => {
    expect(pickNearest([mk(-79.9, 32.8, "x")], near, 33_000)).toBeNull();
  });

  it("without a reference point takes the first candidate", () => {
    const a = mk(-79.9, 32.8, "a");
    expect(pickNearest([a, mk(0, 0, "b")], null, 33_000)).toBe(a);
  });
});

describe("insertAlongChain", () => {
  // Simple west-to-east chain at constant latitude.
  const start: LonLat = [-73.98, 40.77];
  const via: LonLat = [-73.97, 40.77];
  const end: LonLat = [-73.96, 40.77];

  it("inserts an extra stop in walking order", () => {
    // Bathroom sits between start and the named via.
    const bathroom: LonLat = [-73.975, 40.7702];
    const out = insertAlongChain([start, via, end], [bathroom]);
    expect(out).toEqual([bathroom, via]);
  });

  it("keeps existing vias when the extra lands after them", () => {
    const lateStop: LonLat = [-73.965, 40.7702];
    const out = insertAlongChain([start, via, end], [lateStop]);
    expect(out).toEqual([via, lateStop]);
  });
});
