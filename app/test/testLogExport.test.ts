import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { toGeoJSON, toGPX } from "../src/lib/testLogExport";
import { parseSession } from "../src/lib/testLogStats";

const dir = path.join(__dirname, "fixtures/session-small");
const s = parseSession(
  fs.readFileSync(path.join(dir, "gps.jsonl"), "utf8"),
  fs.readFileSync(path.join(dir, "analysis.jsonl"), "utf8"),
);

/** RFC 7946 structure: what geojson.io / QGIS need to load the file. */
function assertGeoJSON(fc: unknown): void {
  const o = fc as { type: string; features: { type: string; geometry: { type: string; coordinates: unknown }; properties: unknown }[] };
  expect(o.type).toBe("FeatureCollection");
  expect(Array.isArray(o.features)).toBe(true);
  const pos = (c: unknown) => Array.isArray(c) && c.length >= 2 && c.every((v) => typeof v === "number" && Number.isFinite(v))
    && (c as number[])[0] >= -180 && (c as number[])[0] <= 180 && (c as number[])[1] >= -90 && (c as number[])[1] <= 90;
  for (const f of o.features) {
    expect(f.type).toBe("Feature");
    expect(f.properties === null || typeof f.properties === "object").toBe(true);
    if (f.geometry.type === "Point") expect(pos(f.geometry.coordinates)).toBe(true);
    else if (f.geometry.type === "LineString") {
      const c = f.geometry.coordinates as unknown[];
      expect(c.length).toBeGreaterThanOrEqual(2);
      expect(c.every(pos)).toBe(true);
    } else throw new Error(`unexpected geometry ${f.geometry.type}`);
  }
}

describe("toGeoJSON", () => {
  const fc = toGeoJSON(s);
  it("is valid GeoJSON and survives a JSON round trip", () => {
    const round = JSON.parse(JSON.stringify(fc));
    assertGeoJSON(round);
    expect(round).toEqual(fc);
  });
  it("has every layer", () => {
    const by = (l: string) => fc.features.filter((f) => f.properties.layer === l);
    expect(by("route")).toHaveLength(1);
    expect(by("beacon")).toHaveLength(5);
    expect(by("fix")).toHaveLength(9);
    expect(by("track").map((f) => f.properties.strategy).sort()).toEqual(["kalman-cv", "raw", "snap-blend"]);
    expect(by("track").find((f) => f.properties.selected)?.properties.strategy).toBe("snap-blend");
    expect(by("event").map((f) => f.properties.type)).toEqual(["turn_now", "turn_now"]); // gps_gap has no position
    expect(by("shadow_confirm")).toHaveLength(2);
    // Marks 1-3 (the undo record has no position); mark 2 kept but flagged.
    expect(by("truth").map((f) => [f.properties.markId, f.properties.undone])).toEqual([[1, false], [2, true], [3, false]]);
  });
  it("fix properties are flat and keep every logged field", () => {
    const f = fc.features.find((x) => x.properties.layer === "fix")!;
    expect(f.properties.seq).toBe(1);
    expect(f.properties.acc).toBe(5);
    expect(f.properties.selected).toBe("snap-blend");
    expect(Object.values(f.properties).every((v) => v === null || typeof v !== "object" || Array.isArray(v))).toBe(true);
    expect("strategies" in f.properties).toBe(false); // they are the tracks
  });
  it("beacons carry their turn", () => {
    const b = fc.features.filter((f) => f.properties.layer === "beacon").map((f) => f.properties.turn);
    expect(b).toEqual([null, "left", "straight", "right", null]);
  });
});

describe("toGPX", () => {
  const gpx = toGPX(s);
  it("is well-formed GPX 1.1 with one track per strategy plus raw", () => {
    expect(gpx.startsWith('<?xml version="1.0"')).toBe(true);
    expect(gpx).toContain('xmlns="http://www.topografix.com/GPX/1/1"');
    const names = [...gpx.matchAll(/<trk><name>([^<]+)<\/name>/g)].map((m) => m[1]);
    expect(names).toEqual(["raw fixes", "kalman-cv", "raw", "snap-blend"]);
    expect((gpx.match(/<trkpt /g) ?? []).length).toBe(9 * 4);
    expect((gpx.match(/<wpt /g) ?? []).length).toBe(5);
    // Balanced tags (a cheap well-formedness check without an XML parser).
    for (const t of ["gpx", "trk", "trkseg", "trkpt", "wpt", "name", "time"]) {
      expect((gpx.match(new RegExp(`<${t}[ >]`, "g")) ?? []).length).toBe((gpx.match(new RegExp(`</${t}>`, "g")) ?? []).length);
    }
  });
  it("one strategy only", () => {
    const one = toGPX(s, "kalman-cv");
    expect([...one.matchAll(/<trk><name>([^<]+)<\/name>/g)].map((m) => m[1])).toEqual(["kalman-cv"]);
    expect(one).toContain("<time>2027-01-15T08:00:00.000Z</time>");
  });
});
