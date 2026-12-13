import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PositionFix } from "../src/lib/sensors";
import type { Trip } from "../src/lib/storage";
import {
  FLUSH_EVERY,
  GPS_GAP_MS,
  LOW_DISK_BYTES,
  TEST_LOG_ROOT,
  TestSession,
  buildEventRecord,
  buildTruthRecord,
  buildFixRecord,
  routeName,
  sessionId,
  slugify,
  summarize,
  type TestLogFs,
  type TestLogNative,
} from "../src/lib/testLog";
import { setTestModeStorage } from "../src/lib/testMode";

function memFs(): TestLogFs & { files: Map<string, string>; dirs: Set<string>; appends: number } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const fs = {
    files, dirs, appends: 0,
    async exists(p: string) { return dirs.has(p) || files.has(p); },
    async mkdir(p: string) { dirs.add(p); },
    async write(p: string, d: string) { files.set(p, d); },
    async append(p: string, d: string) {
      fs.appends++;
      files.set(p, (files.get(p) ?? "") + d);
    },
  };
  return fs;
}

function fakeNative(opts: { present?: boolean; freeBytes?: number } = {}): TestLogNative & { started: string[]; stopped: number } {
  const present = opts.present ?? true;
  const n = {
    started: [] as string[],
    stopped: 0,
    async start(dir: string, motion: boolean) {
      if (!present) return null;
      n.started.push(dir);
      return { motion };
    },
    async stop() {
      if (!present) return null;
      n.stopped++;
      return { open: false, received: 3, fixes: 3, longestGapMs: 1000, bytes: 900 };
    },
    async info() {
      if (!present) return null;
      return {
        model: "iPhone17,1", simulator: true, iosVersion: "26.4", appVersion: "1.0", build: "7",
        freeBytes: opts.freeBytes ?? 10 * 1024 ** 3,
      };
    },
  };
  return n;
}

const TRIP = {
  savedAt: 0,
  start: [-73.97, 40.65],
  end: [-73.96, 40.66],
  presetName: "Prospect Park Loop",
  driftBudgetFt: 20,
  route: { coords: [[-73.97, 40.65], [-73.96, 40.66]] },
  tune: { result: { beacons: [[-73.97, 40.65], [-73.96, 40.66]] } },
} as unknown as Trip;

function fix(t: number, seq?: number): PositionFix {
  return {
    position: [-73.97, 40.65],
    accuracyM: 5,
    speedMps: 1.4,
    courseDeg: 90,
    timestamp: t,
    ...(seq != null ? { raw: {
      seq, rx: t + 20, altitude: 0, verticalAccuracy: -1, speedAccuracy: -1, courseAccuracy: -1,
      batchIndex: 0, batchSize: 1, appState: "active",
    } } : {}),
  };
}

const lines = (s: string | undefined) => (s ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("helpers", () => {
  it("slugify", () => {
    expect(slugify("Prospect Park Loop!")).toBe("prospect-park-loop");
    expect(slugify("  Café — Grand Army Plaza ")).toBe("cafe-grand-army-plaza");
    expect(slugify("!!!")).toBe("walk");
    expect(slugify("a".repeat(100)).length).toBe(40);
    expect(slugify("abc def", 4)).toBe("abc");
  });

  it("sessionId is YYYY-MM-DD_HHmm_slug in local time", () => {
    const d = new Date(2026, 11, 14, 9, 5); // 14 Dec 2026 09:05 local
    expect(sessionId(d, "Prospect Park Loop")).toBe("2026-12-14_0905_prospect-park-loop");
    expect(sessionId(d, "Prospect Park Loop")).toMatch(/^\d{4}-\d{2}-\d{2}_\d{4}_[a-z0-9-]+$/);
  });

  it("routeName prefers preset, then destination, then start", () => {
    expect(routeName({ presetName: "P", endLabel: "E", startLabel: "S" })).toBe("P");
    expect(routeName({ endLabel: "E", startLabel: "S" })).toBe("E");
    expect(routeName({})).toBe("walk");
  });

  it("buildFixRecord carries seq from the native extras and the analysis", () => {
    const r = buildFixRecord(fix(1000, 42), "bg-native", { beaconIdx: 3, alongFt: 120 });
    expect(r).toEqual({
      k: "fix", t: 1000, seq: 42, source: "bg-native", lon: -73.97, lat: 40.65,
      acc: 5, spd: 1.4, crs: 90, beaconIdx: 3, alongFt: 120,
    });
    // Native forwards sub-ms times; records use whole ms like gps.jsonl.
    expect(buildFixRecord(fix(1000.339, 1), "bg-native").t).toBe(1000);
    const inf = buildFixRecord({ ...fix(1000), accuracyM: Infinity }, "web");
    expect(inf.acc).toBeNull();
    expect(inf.seq).toBeNull();
  });

  it("buildEventRecord always has the context fields", () => {
    expect(buildEventRecord("off_route", 5, { beaconIdx: 2, offRouteFt: 80 })).toEqual({
      k: "event", t: 5, type: "off_route", beaconIdx: 2, aheadFt: null, distFt: null,
      raw: null, nav: null, offRouteFt: 80,
    });
  });

  it("buildEventRecord: extra fields cannot overwrite k, t or type", () => {
    const r = buildEventRecord("crossing_cue", 7, {
      beaconIdx: 3, aheadFt: 40, distFt: 41, raw: [-73.9, 40.7], nav: [-73.9, 40.7],
      k: "fix", t: 99, type: "other", kind: "marked",
    } as Record<string, unknown>);
    expect(r.k).toBe("event");
    expect(r.t).toBe(7);
    expect(r.type).toBe("crossing_cue");
    expect(r.kind).toBe("marked");
    expect(r.aheadFt).toBe(40);
    expect(r.raw).toEqual([-73.9, 40.7]);
  });

  it("summarize: counts, gaps and mean interval", () => {
    const s = summarize([
      { k: "meta", t: 0 },
      { k: "fix", t: 1000 },
      { k: "fix", t: 2000 },
      { k: "fix", t: 9000 },
      { k: "fix", t: 10000 },
      { k: "event", t: 8000, type: "gps_gap" },
      { k: "event", t: 9500, type: "turn_now" },
      { k: "event", t: 9600, type: "turn_now" },
      { k: "truth", t: 9700 },
      { k: "truth", t: 9800, undone: true },
      { k: "step", t: 9900 },
      { k: "hdg", t: 9901 },
      { k: "shadow_confirm", t: 9902 },
      { k: "end", t: 12000 },
    ]);
    expect(s).toEqual({
      startT: 0, endT: 12000, durationMs: 12000,
      fixCount: 4, longestGapMs: 7000, meanIntervalMs: 3000,
      gpsGapEvents: 1, eventsByType: { gps_gap: 1, turn_now: 2 },
      truthTaps: 1, truthUndone: 1, steps: 1, hdg: 1, shadowConfirms: 1,
    });
    expect(summarize([]).meanIntervalMs).toBeNull();
    expect(summarize([{ k: "fix", t: 5 }]).longestGapMs).toBe(0);
  });
});

describe("TestSession", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 14, 10, 30, 0));
    setTestModeStorage(null); // default settings
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("start: folder, native logger, meta as line 1", async () => {
    const fs = memFs();
    const native = fakeNative();
    const s = new TestSession({ fs, native });
    const sid = await s.start(TRIP, { settings: { turnCues: "precise" }, derived: { turns: [] } });
    expect(sid).toBe("2026-12-14_1030_prospect-park-loop");
    expect(fs.dirs.has(`${TEST_LOG_ROOT}/${sid}`)).toBe(true);
    expect(native.started).toEqual([sid]);
    expect(s.nativeGps).toBe(true);
    const [meta] = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`));
    expect(meta).toMatchObject({
      k: "meta", sid, gpsLog: "native", carry: "hand", motion: false,
      app: { version: "1.0", build: "7", gitSha: "test" },
      device: { model: "iPhone17,1", iosVersion: "26.4", simulator: true },
      settings: { turnCues: "precise", strategy: "snap-blend", shadow: true, avgN: 5, motion: false, carry: "hand" },
      planRef: null,
      derived: { turns: [] },
    });
    expect(meta.trip.route.coords).toHaveLength(2);
    // No JS gps.jsonl when the native logger runs.
    expect(fs.files.has(`${TEST_LOG_ROOT}/${sid}/gps.jsonl`)).toBe(false);
    await s.end("stop");
  });

  it("a second session in the same minute gets a -2 suffix", async () => {
    const fs = memFs();
    const a = new TestSession({ fs, native: fakeNative() });
    const b = new TestSession({ fs, native: fakeNative() });
    const s1 = await a.start(TRIP);
    const s2 = await b.start(TRIP);
    expect(s2).toBe(`${s1}-2`);
  });

  it("flushes every FLUSH_EVERY records, not before", async () => {
    const fs = memFs();
    const s = new TestSession({ fs, native: fakeNative() });
    const sid = await s.start(TRIP);
    const path = `${TEST_LOG_ROOT}/${sid}/analysis.jsonl`;
    for (let i = 0; i < FLUSH_EVERY - 1; i++) s.fix(fix(1000 + i * 1000, i + 1), "bg-native");
    await vi.advanceTimersByTimeAsync(0);
    expect(lines(fs.files.get(path))).toHaveLength(1); // meta only
    s.fix(fix(9000, FLUSH_EVERY), "bg-native");
    await s.flush();
    const recs = lines(fs.files.get(path));
    expect(recs).toHaveLength(1 + FLUSH_EVERY);
    expect(recs.slice(1).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(fs.appends).toBe(1);
    await s.end("stop");
  });

  it("end: end record last, summary.json merges native counters; idempotent", async () => {
    const fs = memFs();
    const native = fakeNative();
    const s = new TestSession({ fs, native });
    const sid = await s.start(TRIP);
    s.fix(fix(Date.now(), 1), "bg-native");
    s.event("turn_now", { beaconIdx: 3, aheadFt: 12 });
    s.truth({ beaconIdx: 3 });
    s.truth({ beaconIdx: 3, undone: true });
    const r1 = await s.end("arrived");
    const r2 = await s.end("stop");
    expect(r2).toBe(r1);
    expect(native.stopped).toBe(1);
    const recs = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`));
    expect(recs.map((r) => r.k)).toEqual(["meta", "fix", "event", "truth", "truth", "end"]);
    const end = recs[recs.length - 1];
    expect(end).toMatchObject({ reason: "arrived", fixCount: 1, truthTaps: 1, truthUndone: 1,
      eventsByType: { turn_now: 1 }, native: { fixes: 3 } });
    const summary = JSON.parse(fs.files.get(`${TEST_LOG_ROOT}/${sid}/summary.json`)!);
    expect(summary).toMatchObject({ sid, reason: "arrived", fixCount: 1, gpsLog: "native",
      nativeFixes: 3, writeErrors: 0 });
    expect(summary.jsBytes).toBe(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`)!.length);
    // After end, nothing more is recorded.
    s.fix(fix(Date.now(), 2), "bg-native");
    await s.flush();
    expect(lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`))).toHaveLength(6);
  });

  it("web fallback: no native logger -> JS writes gps.jsonl with its own seq", async () => {
    const fs = memFs();
    const s = new TestSession({ fs, native: fakeNative({ present: false }) });
    const sid = await s.start(TRIP);
    expect(s.nativeGps).toBe(false);
    for (let i = 0; i < 3; i++) s.fix(fix(1000 * (i + 1)), "web");
    const res = await s.end("stop");
    const gps = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/gps.jsonl`));
    expect(gps.map((g) => g.seq)).toEqual([1, 2, 3]);
    expect(gps[0]).toMatchObject({ t: 1000, lat: 40.65, lon: -73.97, hAcc: 5, spd: 1.4, crs: 90,
      batch: [0, 1], src: "web" });
    const fixes = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`)).filter((r) => r.k === "fix");
    expect(fixes.map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(res.native).toBeNull();
    const meta = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`))[0];
    expect(meta.gpsLog).toBe("js");
  });

  it("gps_gap: logged once after GPS_GAP_MS without a fix, again only after fixes resume", async () => {
    const fs = memFs();
    const s = new TestSession({ fs, native: fakeNative() });
    const sid = await s.start(TRIP);
    s.fix(fix(Date.now(), 1), "bg-native");
    await vi.advanceTimersByTimeAsync(GPS_GAP_MS + 3000);
    await vi.advanceTimersByTimeAsync(10000); // still no fix: no second event
    s.fix(fix(Date.now(), 2), "bg-native");
    await vi.advanceTimersByTimeAsync(GPS_GAP_MS + 1500);
    const res = await s.end("stop");
    const gaps = lines(fs.files.get(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`))
      .filter((r) => r.type === "gps_gap");
    expect(gaps).toHaveLength(2);
    expect(gaps[0].sinceLastFixMs).toBeGreaterThan(GPS_GAP_MS);
    expect(res.summary.gpsGapEvents).toBe(2);
  });

  it("low free space: warns, logging continues", async () => {
    const warn = vi.fn();
    const fs = memFs();
    const s = new TestSession({ fs, native: fakeNative({ freeBytes: LOW_DISK_BYTES - 1 }), onWarning: warn });
    await s.start(TRIP);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/Low storage: \d+ megabytes free/);
    expect(s.active).toBe(true);
    const ok = new TestSession({ fs: memFs(), native: fakeNative(), onWarning: warn });
    await ok.start(TRIP);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("a failing append is counted, not thrown", async () => {
    const fs = memFs();
    const s = new TestSession({ fs, native: fakeNative() });
    await s.start(TRIP);
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.append = async () => { throw new Error("disk full"); };
    for (let i = 0; i < FLUSH_EVERY; i++) s.fix(fix(1000 * i, i + 1), "bg-native");
    const res = await s.end("stop");
    expect(res.summary.writeErrors).toBeGreaterThanOrEqual(1);
    spy.mockRestore();
  });
});

describe("buildTruthRecord (Mark corner, T1.8)", () => {
  // Three beacons ~100 ft apart going east along a latitude.
  const B: [number, number][] = [[-73.97, 40.66], [-73.96963, 40.66], [-73.96926, 40.66]];
  const ALONG = [0, 102.5, 205];

  it("measures raw and nav positions against the nearest beacon", () => {
    const r = buildTruthRecord({
      markId: 2,
      raw: [-73.96965, 40.66005], // ~19 ft N of beacon 1, slightly west
      accM: 5,
      fixAgeMs: 300,
      nav: [-73.96963, 40.66],     // exactly on beacon 1
      navAlongFt: 110,
      targetIdx: 2,
      beacons: B,
      beaconAlongFts: ALONG,
    });
    expect(r.markId).toBe(2);
    expect(r.undone).toBe(false);
    expect(r.nearestIdx).toBe(1);
    expect(r.nearestAlongFt).toBe(102.5);
    expect(r.distFt as number).toBeGreaterThan(17);
    expect(r.distFt as number).toBeLessThan(21);
    expect(r.navDistFt as number).toBeLessThan(0.01);
    expect(r.alongErrFt).toBeCloseTo(7.5, 6); // nav thinks 7.5 ft past the corner
    expect(r.accM).toBe(5);
    expect(r.fixAgeMs).toBe(300);
    expect(r.targetIdx).toBe(2);
  });

  it("uses nav when there is no raw fix, and nulls what it cannot measure", () => {
    const r = buildTruthRecord({
      markId: 1, raw: null, nav: [-73.96926, 40.66001], navAlongFt: null,
      targetIdx: 1, beacons: B, beaconAlongFts: ALONG,
    });
    expect(r.nearestIdx).toBe(2);
    expect(r.distFt).toBeNull();
    expect(r.alongErrFt).toBeNull();
    expect(r.accM).toBeNull();
    const none = buildTruthRecord({
      markId: 1, raw: null, nav: null, navAlongFt: null,
      targetIdx: null, beacons: B, beaconAlongFts: ALONG,
    });
    expect(none.nearestIdx).toBeNull();
    expect(none.navDistFt).toBeNull();
  });
});
