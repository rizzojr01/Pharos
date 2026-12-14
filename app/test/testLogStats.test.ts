import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  accColor,
  activeTaps,
  beaconStats,
  legs,
  parseSession,
  quantile,
  recordingQuality,
  sessionLayers,
  truthErrors,
} from "../src/lib/testLogStats";

const dir = path.join(__dirname, "fixtures/session-small");
const s = parseSession(
  fs.readFileSync(path.join(dir, "gps.jsonl"), "utf8"),
  fs.readFileSync(path.join(dir, "analysis.jsonl"), "utf8"),
);

/*
 * Hand-computed answers for the fixture (see fixtures/session-small):
 * fixes at along 80, 90, 95, 100, 104, 110, 300, 304, 310 ft at t = 0, 1, 2,
 * 3, 4, 5, 8, 9, 10 s; kalman-cv always 10 ft behind; turns at beacons 1
 * (along 100) and 3 (along 300).
 */
describe("testLogStats on the hand-built session", () => {
  it("parses every record", () => {
    expect(s.badLines).toBe(0);
    expect(s.fixes).toHaveLength(9);
    expect(s.events.map((e) => e.type)).toEqual(["turn_now", "gps_gap", "turn_now"]);
    expect(s.shadow).toHaveLength(2);
    expect(s.truths).toHaveLength(4);
    expect(s.meta?.sid).toBe("fixture");
    expect(s.end?.reason).toBe("arrived");
  });

  it("recording quality", () => {
    expect(recordingQuality(s)).toEqual({
      fixCount: 9,
      meanIntervalMs: 1250, // 10 s over 8 intervals
      longestGapMs: 3000,   // t = 5 -> 8 s
      gpsGapEvents: 1,
      batchedDeliveries: 1, // seq 5 + 6 in one delivery
      durationMs: 11000,
    });
  });

  it("per-beacon table: turn_now, shadow, truth offset", () => {
    const rows = beaconStats(s);
    expect(rows.map((r) => [r.beaconIdx, r.kind])).toEqual([[1, "left"], [3, "right"]]);
    const [b1, b3] = rows;
    // Beacon 1: turn now spoken at along 95 -> 5 ft early; kalman confirmed at 102 -> 2 ft late.
    expect(b1.turnNow!.distFt).toBeCloseTo(5, 3);
    expect(b1.turnNow!.earlyFt).toBeCloseTo(5, 3);
    expect(b1.shadow["kalman-cv"].distFt).toBeCloseTo(2, 3);
    expect(b1.shadow["kalman-cv"].earlyFt).toBeCloseTo(-2, 3);
    // Tap (mark 1) at t = 0, cue at t = 2: cue 2 s after the tap.
    expect(b1.truthOffsetS).toBe(2);
    // Beacon 3: turn now at 304 -> 4 ft late; kalman at 310 -> 10 ft late.
    expect(b3.turnNow!.earlyFt).toBeCloseTo(-4, 3);
    expect(b3.turnNow!.distFt).toBeCloseTo(4, 3);
    expect(b3.shadow["kalman-cv"].earlyFt).toBeCloseTo(-10, 3);
    // Mark 2 (t = 8) was undone; mark 3 at t = 10, cue at t = 9: 1 s before the tap.
    expect(b3.truthOffsetS).toBe(-1);
  });

  it("undone taps are ignored", () => {
    expect(activeTaps(s).map((t) => t.markId)).toEqual([1, 3]);
  });

  it("truth errors per strategy", () => {
    const e = truthErrors(s);
    // Mark 1 (beacon 1, t = 0): fix at along 80 -> nav/raw 20 ft, kalman (70) 30 ft.
    // Mark 3 (beacon 3, t = 10): fix at along 310 -> nav/raw 10 ft, kalman (300) 0 ft.
    for (const id of ["nav", "raw", "snap-blend"]) {
      expect(e[id].n).toBe(2);
      expect(e[id].meanFt).toBeCloseTo(15, 3);
      expect(e[id].medianFt).toBeCloseTo(15, 3);
      expect(e[id].p90Ft).toBeCloseTo(20, 3);
    }
    expect(e["kalman-cv"].meanFt).toBeCloseTo(15, 3);
    expect(e["kalman-cv"].p90Ft).toBeCloseTo(30, 3);
    expect(e["kalman-cv"].values[0]).toBeCloseTo(0, 3);
  });

  it("map layers", () => {
    const L = sessionLayers(s);
    expect(L.rawFixes).toHaveLength(9);
    expect(L.selectedTrack).toBe("snap-blend");
    expect(Object.keys(L.tracks).sort()).toEqual(["kalman-cv", "raw", "snap-blend"]);
    expect(L.tracks["kalman-cv"]).toHaveLength(9);
    expect(L.events.filter((e) => e.type === "turn_now").map((e) => e.label))
      .toEqual(["turn now · 5 ft early", "turn now · 4 ft late"]);
    expect(L.events.filter((e) => e.type === "shadow_confirm")).toHaveLength(2);
    expect(L.truthMarks.map((m) => m.label)).toEqual(["mark 1 · beacon 1", "mark 3 · beacon 3"]);
  });
});

describe("helpers", () => {
  it("accuracy colours by band", () => {
    expect(accColor(3)).toBe("#16a34a");
    expect(accColor(5)).toBe("#eab308"); // 5 is the start of 5-10
    expect(accColor(12)).toBe("#f97316");
    expect(accColor(20)).toBe("#dc2626");
    expect(accColor(null)).toBe("#dc2626");
  });

  it("nearest-rank quantile", () => {
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(quantile([7], 0.9)).toBe(7);
    expect(Number.isNaN(quantile([], 0.5))).toBe(true);
  });

  it("a cut-off last line is counted, not fatal", () => {
    const p = parseSession('{"seq":1,"t":1}\n{"seq":2,"t', '{"k":"meta","t":0}\n');
    expect(p.badLines).toBe(1);
    expect(p.gps).toHaveLength(1);
  });
});

/*
 * The same walk with a re-route at t = 6 s, between the two turns. The new
 * trip starts at the old beacon 2 (along 200), so the old beacon 3 (the
 * right turn) is the new beacon 1. Records after the re-route use the new
 * numbering, as the app logs them. The stats must measure them against the
 * new route and give the same answers as the walk without the re-route.
 */
describe("testLogStats after a re-route", () => {
  const T_REROUTE = 1800000006000;
  const g = fs.readFileSync(path.join(dir, "gps.jsonl"), "utf8");
  const recs = fs.readFileSync(path.join(dir, "analysis.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const meta = recs[0];
  const b = meta.trip.tune.result.beacons;
  const newTrip = { route: { coords: [b[2], b[4]] }, tune: { result: { beacons: [b[2], b[3], b[4]] } } };
  const derived = { beaconAlongFts: [0, 100, 200], beaconTurns: [null, { kind: "right" }, null], totalBeacons: 3, routeTotalFt: 200 };
  const renum = (r: Record<string, unknown>) => {
    if ((r.t as number) < T_REROUTE) return r;
    const o = { ...r };
    for (const k of ["confirmedIdx", "beaconIdx", "nearestIdx"]) if (o[k] === 3) o[k] = 1;
    return o;
  };
  const out = recs.filter((r) => r.k !== "end").map(renum);
  out.splice(out.findIndex((r) => (r.t as number) >= T_REROUTE), 0,
    { k: "event", t: T_REROUTE, type: "reroute", ok: true, trip: newTrip, derived });
  out.push(recs.find((r) => r.k === "end"));
  const r = parseSession(g, out.map((x) => JSON.stringify(x)).join("\n"));

  it("finds both routes", () => {
    expect(legs(r).map((l) => l.fromT)).toEqual([-Infinity, T_REROUTE]);
  });

  it("truth errors measure against the route in force at the tap", () => {
    expect(truthErrors(r)).toEqual(truthErrors(s));
  });

  it("turn table has a block of rows per route", () => {
    const rows = beaconStats(r);
    expect(rows.map((x) => [x.leg, x.beaconIdx])).toEqual([[0, 1], [0, 3], [1, 1]]);
    const before = beaconStats(s).find((x) => x.beaconIdx === 3)!;
    const after = rows.find((x) => x.leg === 1)!;
    // same corner, same answers (to float rounding: a different route start)
    const near = (a: { distFt: number; earlyFt: number; t: number } | null | undefined,
                  b: { distFt: number; earlyFt: number; t: number } | null | undefined) => {
      expect(a!.t).toBe(b!.t);
      expect(a!.distFt).toBeCloseTo(b!.distFt, 3);
      expect(a!.earlyFt).toBeCloseTo(b!.earlyFt, 3);
    };
    near(after.turnNow, before.turnNow);
    expect(Object.keys(after.shadow)).toEqual(Object.keys(before.shadow));
    for (const id of Object.keys(before.shadow)) near(after.shadow[id], before.shadow[id]);
    expect(after.truthOffsetS).toBe(before.truthOffsetS);
    expect(rows.find((x) => x.leg === 0 && x.beaconIdx === 3)!.turnNow).toBeNull();
  });

  it("map labels use the new route", () => {
    const lab = (x: ReturnType<typeof sessionLayers>) => x.events.map((e) => e.label);
    expect(lab(sessionLayers(r))).toEqual(lab(sessionLayers(s)).map((l) => l.replace("beacon 3", "beacon 1")));
  });
});
