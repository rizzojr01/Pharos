import { afterEach, describe, expect, it, vi } from "vitest";

import {
  categoryForQuery,
  categoryQuery,
  nearestCategoryPlace,
  resolveNlRequest,
} from "../src/lib/nlRoute";
import { sortByDistance } from "../src/lib/routing";
import { haversineFt, type LonLat } from "../src/lib/beacon";

const HERE: LonLat = [-73.9819, 40.7681]; // Columbus Circle
const NEAR_LIBRARY: LonLat = [-73.9835, 40.7690];
const FOUNTAIN: LonLat = [-73.9709, 40.7735];
const TEXAS: LonLat = [-97.7431, 30.2672];

describe("categoryForQuery", () => {
  it("recognises generic place words, with articles and qualifiers", () => {
    expect(categoryForQuery("the library")?.value).toBe("library");
    expect(categoryForQuery("library, New York")?.value).toBe("library");
    expect(categoryForQuery("The nearest pharmacy")?.value).toBe("pharmacy");
    expect(categoryForQuery("a coffee shop")?.value).toBe("cafe");
    expect(categoryForQuery("closest subway station")?.key).toBe("railway");
    expect(categoryForQuery("bus stop")?.value).toBe("bus_stop");
  });
  it("leaves proper names to the name search", () => {
    expect(categoryForQuery("Brooklyn Public Library")).toBeNull();
    expect(categoryForQuery("Library Walk")).toBeNull();
    expect(categoryForQuery("Bethesda Fountain, Central Park")).toBeNull();
    expect(categoryForQuery("")).toBeNull();
  });
  it("builds a query from the fixed tag pair only", () => {
    const q = categoryQuery({ key: "amenity", value: "library" }, HERE);
    expect(q).toMatch(/node\["amenity"="library"\]\(around:2400,40\.7681,-73\.9819\)/);
    expect(q).toMatch(/out center tags/);
  });
});

describe("nearestCategoryPlace", () => {
  it("picks the nearest and prefers a named one on a near tie", () => {
    const els = [
      { type: "node", id: 1, lat: 40.80, lon: -73.95, tags: { name: "Far Library" } },
      { type: "node", id: 2, lat: 40.7689, lon: -73.9834 },
      { type: "way", id: 3, center: { lat: NEAR_LIBRARY[1], lon: NEAR_LIBRARY[0] }, tags: { name: "Manhattan Library" } },
    ];
    const r = nearestCategoryPlace(els, HERE, "library");
    expect(r?.label).toBe("Manhattan Library");
    expect(r!.distanceFt).toBeLessThan(700);
  });
  it("labels an unnamed winner generically and handles empties", () => {
    const r = nearestCategoryPlace([{ type: "node", id: 2, lat: 40.7689, lon: -73.9834 }], HERE, "playground");
    expect(r?.label).toBe("the nearest playground");
    expect(nearestCategoryPlace([], HERE, "library")).toBeNull();
  });
});

describe("sortByDistance", () => {
  it("orders geocoder results nearest first", () => {
    const sorted = sortByDistance(
      [
        { display: "Austin Library", position: TEXAS },
        { display: "Manhattan Library", position: NEAR_LIBRARY },
      ],
      HERE,
    );
    expect(sorted[0].display).toBe("Manhattan Library");
  });
});

// --- End-to-end resolution with the network stubbed ------------------------- //

interface Stub {
  intent: Record<string, unknown>;
  /** Overpass elements for the category lookup. */
  overpass?: unknown[];
  /** Nominatim answers keyed by `${bounded ? "bounded" : "open"}:${q}`. */
  nominatim: Record<string, Array<{ display_name: string; lon: string; lat: string }>>;
  calls: string[];
}

function stubNetwork(stub: Stub): void {
  vi.stubGlobal("fetch", async (input: string | URL, init?: { body?: unknown }) => {
    const url = String(input);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url.includes("/nl-route")) return ok({ intent: stub.intent });
    if (url.includes("/api/interpreter")) {
      stub.calls.push(`overpass:${String(init?.body ?? "").includes('"library"') ? "library" : "other"}`);
      return ok({ elements: stub.overpass ?? [] });
    }
    if (url.includes("nominatim")) {
      const u = new URL(url);
      const key = `${u.searchParams.get("bounded") === "1" ? "bounded" : "open"}:${u.searchParams.get("q")}`;
      stub.calls.push(key);
      return ok(stub.nominatim[key] ?? []);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

const hit = (name: string, p: LonLat) => ({ display_name: name, lon: String(p[0]), lat: String(p[1]) });

const BASE_INTENT = {
  via_queries: [],
  amenity_stops: [],
  roundtrip: false,
  walk_minutes: null,
  walk_distance_ft: null,
  profile_hint: "none",
  spoken_gloss: "from the library to Bethesda Fountain",
  clarify: null,
};

describe("resolveNlRequest: nearest-first place resolution", () => {
  afterEach(() => vi.unstubAllGlobals());

  it('"the library" resolves to the nearest library, not a far namesake', async () => {
    const stub: Stub = {
      intent: { ...BASE_INTENT, start_query: "library, New York", end_query: "Bethesda Fountain, Central Park" },
      overpass: [
        { type: "node", id: 1, lat: NEAR_LIBRARY[1], lon: NEAR_LIBRARY[0], tags: { name: "Manhattan Library" } },
      ],
      nominatim: {
        "open:library, New York": [hit("Library, Texas", TEXAS)],
        "bounded:Bethesda Fountain, Central Park": [hit("Bethesda Fountain, Central Park", FOUNTAIN)],
      },
      calls: [],
    };
    stubNetwork(stub);
    const out = await resolveNlRequest("take me from the library to bethesda fountain", HERE, undefined, {
      context: null,
    });
    expect(out.kind).toBe("plan");
    if (out.kind !== "plan") return;
    expect(out.plan.start.label).toBe("Manhattan Library");
    expect(haversineFt(HERE, out.plan.start.pos)).toBeLessThan(1000);
    expect(out.plan.warnings).toEqual([]);
    // The name search for "library" was never needed.
    expect(stub.calls.some((c) => c.startsWith("open:library"))).toBe(false);
  }, 15_000);

  it("a local name beats a same-named place elsewhere (bounded search first)", async () => {
    const stub: Stub = {
      intent: { ...BASE_INTENT, start_query: "Lincoln Center", end_query: "Bethesda Fountain, Central Park" },
      nominatim: {
        "bounded:Lincoln Center": [hit("Lincoln Center, Manhattan", [-73.9835, 40.7725])],
        "open:Lincoln Center": [hit("Lincoln Center, Texas", TEXAS)],
        "bounded:Bethesda Fountain, Central Park": [hit("Bethesda Fountain, Central Park", FOUNTAIN)],
      },
      calls: [],
    };
    stubNetwork(stub);
    const out = await resolveNlRequest("from lincoln center to bethesda fountain", HERE, undefined, { context: null });
    if (out.kind !== "plan") throw new Error("expected a plan");
    expect(haversineFt(HERE, out.plan.start.pos)).toBeLessThan(3000);
    expect(stub.calls[0]).toBe("bounded:Lincoln Center");
    expect(stub.calls).not.toContain("open:Lincoln Center");
  }, 15_000);

  it("a start found only far away is used but never silently", async () => {
    const texasEnd: LonLat = [TEXAS[0] + 0.005, TEXAS[1]];
    const stub: Stub = {
      intent: { ...BASE_INTENT, start_query: "Zilker Park", end_query: "Barton Springs" },
      nominatim: {
        "open:Zilker Park": [hit("Zilker Park, Austin", TEXAS)],
        "bounded:Barton Springs": [hit("Barton Springs, Austin", texasEnd)],
      },
      calls: [],
    };
    stubNetwork(stub);
    const out = await resolveNlRequest("from zilker park to barton springs", HERE, undefined, { context: null });
    if (out.kind !== "plan") throw new Error("expected a plan");
    expect(out.plan.start.label).toBe("Zilker Park");
    expect(out.plan.warnings.join(" ")).toMatch(/starting point, Zilker Park, is about [\d,.]+ miles from where you are/);
    expect(out.plan.spokenSummary).toMatch(/from where you are/);
  }, 20_000);

  it("without a location it says it could not check the place is nearby", async () => {
    const stub: Stub = {
      intent: { ...BASE_INTENT, start_query: "Lincoln Center", end_query: "Bethesda Fountain, Central Park" },
      nominatim: {
        "open:Lincoln Center": [hit("Lincoln Center, Manhattan", [-73.9835, 40.7725])],
        "bounded:Bethesda Fountain, Central Park": [hit("Bethesda Fountain, Central Park", FOUNTAIN)],
      },
      calls: [],
    };
    stubNetwork(stub);
    const out = await resolveNlRequest("from lincoln center to bethesda fountain", null, undefined, { context: null });
    if (out.kind !== "plan") throw new Error("expected a plan");
    expect(out.plan.warnings.join(" ")).toMatch(/don't have your location/);
  }, 15_000);
});
