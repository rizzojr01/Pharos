import { describe, expect, it } from "vitest";

import { NlRouteError, validateIntent } from "../src/lib/nlRoute";

const GOOD = {
  start_query: "Engineers' Gate, Central Park, Manhattan, New York",
  end_query: null,
  via_queries: ["Jacqueline Kennedy Onassis Reservoir, Central Park"],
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
});
