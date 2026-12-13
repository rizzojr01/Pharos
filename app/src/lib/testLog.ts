/**
 * Test-mode session recorder (plan.md T1.5): one walk = one session folder
 * under Documents/PharosTestLogs/<sid>/.
 *
 * Why: test mode is Shubham's personal field-testing tool (never shipped).
 * To find where GPS tracking goes wrong, and to compare tracking methods on
 * the same walk, every fix and every value the app derives from it must be
 * on disk, joined by fix time. The native layer (BackgroundNav.swift,
 * T1.3) writes the raw streams before any app logic (gps.jsonl,
 * heading.jsonl, motion.csv); this module writes what only JS knows:
 *
 *   analysis.jsonl  one JSON record per line, field `k` = kind:
 *                   meta (first line), fix, event, truth, step, hdg,
 *                   shadow_confirm, end (last line)
 *                   (`truth` = a "Mark corner" tap, T1.8: where the walker
 *                   says they really are; buildTruthRecord measures the
 *                   fix against the nearest beacon. An undo is a second
 *                   truth record with `undone:true`; nothing is deleted.)
 *   summary.json    end-of-walk stats, JS counters merged with the native
 *                   logger's (fix count, longest gap, bytes, ...)
 *   gps.jsonl       ONLY when the native logger is absent (web / dev
 *                   build): a JS fallback from the fixes this module sees,
 *                   with the fields the web Geolocation API has.
 *
 * Writes are buffered and appended every FLUSH_EVERY records, and at once
 * when the page is hidden, on pagehide and at end(), through one serialized
 * promise chain so lines never interleave. A gps_gap event is logged once
 * when no fix has arrived for GPS_GAP_MS, then not again until fixes resume.
 *
 * Ground rule: nothing here runs unless test mode started a session; the
 * production path never constructs a TestSession. All data stays on the
 * device (exported later by the tester), never sent to any server.
 *
 * Filesystem and native calls are injected (TestLogFs / TestLogNative), so
 * the record shapes, flush batching and summary math are unit-tested
 * (app/test/testLog.test.ts) without Capacitor.
 */

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";

import {
  safeStartTestLog,
  safeStopTestLog,
  safeTestLogInfo,
  type TestLogInfo,
  type TestLogStatus,
} from "./backgroundLocation";
import { haversineFt, type LonLat } from "./beacon";
import type { PositionFix } from "./sensors";
import type { Trip } from "./storage";
import { getTestSettings, type TestSettings } from "./testMode";

/** Root folder under Documents (also read by the Test logs screen, T3.3). */
export const TEST_LOG_ROOT = "PharosTestLogs";
/** Append to analysis.jsonl once this many records are buffered. */
export const FLUSH_EVERY = 5;
/** No fix for longer than this = one gps_gap event. */
export const GPS_GAP_MS = 5000;
/** How often the gap timer checks. */
export const GAP_CHECK_MS = 1000;
/** Warn (spoken and shown) below this much free space; logging continues. */
export const LOW_DISK_BYTES = 500 * 1024 * 1024;
/** Longest route slug in a session id. */
export const SLUG_MAX = 40;
/** "Undo mark" stays available this long after a Mark corner tap. */
export const MARK_UNDO_MS = 10_000;

// ---------------------------------------------------------------- helpers

/** Lowercase ASCII slug: "Prospect Park Loop!" -> "prospect-park-loop". */
export function slugify(s: string, max = SLUG_MAX): string {
  const slug = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "walk";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Session id = folder name: `YYYY-MM-DD_HHmm_<route-slug>`, local time. */
export function sessionId(date: Date, routeName: string): string {
  const d = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const t = `${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `${d}_${t}_${slugify(routeName)}`;
}

/** The name a trip is filed under. */
export function routeName(trip: Pick<Trip, "presetName" | "endLabel" | "startLabel">): string {
  return trip.presetName || trip.endLabel || trip.startLabel || "walk";
}

/** Everything the JS layer knows about one fix, beyond the fix itself.
 *  T1.6 fills this from update() (projection, target, arrival state, ...). */
export type FixAnalysis = Record<string, unknown>;

/** Where a fix came from (plan.md `fix` record `source`). */
export type FixSource = "bg-native" | "web" | "vps";

/** A `fix` record: the fix as JS saw it plus its analysis. */
export function buildFixRecord(
  fix: PositionFix,
  source: FixSource,
  analysis: FixAnalysis = {},
  seq: number | null = fix.raw?.seq ?? null,
): Record<string, unknown> {
  return {
    k: "fix",
    // Whole ms, as gps.jsonl writes it: the native plugin forwards the
    // CLLocation time with a sub-ms fraction, and the files join on `t`.
    t: Math.round(fix.timestamp),
    seq,
    source,
    lon: fix.position[0],
    lat: fix.position[1],
    acc: Number.isFinite(fix.accuracyM) ? fix.accuracyM : null,
    spd: fix.speedMps,
    crs: fix.courseDeg,
    ...analysis,
  };
}

/** Context every event carries (plan.md: beaconIdx, aheadFt, distFt, raw
 *  and nav position at that moment). */
export type EventContext = {
  beaconIdx?: number | null;
  aheadFt?: number | null;
  distFt?: number | null;
  raw?: readonly [number, number] | null;
  nav?: readonly [number, number] | null;
};

/** An `event` record. `t` is the time it happened (ms epoch). */
export function buildEventRecord(
  type: string,
  t: number,
  data: EventContext & Record<string, unknown> = {},
): Record<string, unknown> {
  // k/t/type are written first (so each line reads well) and assigned
  // again last (so a type's extra fields can never overwrite them; an
  // overwritten key keeps its first position).
  const head = { k: "event", t, type };
  return Object.assign(
    {
      ...head,
      beaconIdx: data.beaconIdx ?? null,
      aheadFt: data.aheadFt ?? null,
      distFt: data.distFt ?? null,
      raw: data.raw ?? null,
      nav: data.nav ?? null,
    },
    data,
    head,
  );
}

/** What Navigate knows at a Mark corner tap (T1.8). */
export interface TruthInput {
  /** 1, 2, 3 ... per session; an undo names the mark it cancels. */
  markId: number;
  /** Latest raw GPS fix and its accuracy / age at the tap. */
  raw: LonLat | null;
  accM?: number | null;
  fixAgeMs?: number | null;
  /** Position navigation used, and its projection along the route. */
  nav: LonLat | null;
  navAlongFt: number | null;
  /** Beacon the audio was leading to. */
  targetIdx: number | null;
  beacons: readonly LonLat[];
  beaconAlongFts: readonly number[];
}

/**
 * A `truth` record body: the tap position measured against the nearest
 * beacon. The walker taps at a corner, and corners are where beacons sit,
 * so the nearest beacon stands in for "where they really are":
 *   distFt      raw fix -> nearest beacon (the raw GPS error at the corner)
 *   navDistFt   nav position -> nearest beacon (the error after smoothing)
 *   alongErrFt  nav projection minus the beacon's along-route distance
 *               (+ = navigation thinks you are past the corner)
 * Nearest is chosen from the raw fix (nav when there is no raw fix).
 */
export function buildTruthRecord(i: TruthInput): Record<string, unknown> {
  const from = i.raw ?? i.nav;
  let nearestIdx: number | null = null;
  let best = Infinity;
  if (from) {
    i.beacons.forEach((b, idx) => {
      const d = haversineFt(from, b);
      if (d < best) { best = d; nearestIdx = idx; }
    });
  }
  const beacon = nearestIdx != null ? i.beacons[nearestIdx] : null;
  const beaconAlong = nearestIdx != null ? i.beaconAlongFts[nearestIdx] ?? null : null;
  return {
    markId: i.markId,
    undone: false,
    raw: i.raw,
    accM: i.accM ?? null,
    fixAgeMs: i.fixAgeMs ?? null,
    nav: i.nav,
    navAlongFt: i.navAlongFt,
    targetIdx: i.targetIdx,
    nearestIdx,
    nearestAlongFt: beaconAlong,
    distFt: beacon && i.raw ? haversineFt(i.raw, beacon) : null,
    navDistFt: beacon && i.nav ? haversineFt(i.nav, beacon) : null,
    alongErrFt: beaconAlong != null && i.navAlongFt != null ? i.navAlongFt - beaconAlong : null,
  };
}

/** A gps.jsonl line written by JS when there is no native logger. Same
 *  field names as the native schema; fields the web API lacks are null. */
export function buildJsGpsLine(fix: PositionFix, seq: number, rx: number): Record<string, unknown> {
  return {
    seq,
    t: Math.round(fix.timestamp),
    rx,
    lat: fix.position[1],
    lon: fix.position[0],
    hAcc: Number.isFinite(fix.accuracyM) ? fix.accuracyM : -1,
    alt: null, altEll: null, vAcc: null,
    spd: fix.speedMps ?? -1,
    spdAcc: null,
    crs: fix.courseDeg ?? -1,
    crsAcc: null,
    floor: null, sim: null, acc: null,
    batch: [0, 1],
    app: typeof document !== "undefined" && document.visibilityState === "hidden" ? "background" : "active",
    src: "web",
  };
}

/** The part of a record summarize() needs (kept per record in memory
 *  instead of whole records, so long walks stay small). */
export interface RecordDigest {
  k: string;
  t?: number;
  type?: string;
  undone?: boolean;
}

export interface SessionSummary {
  /** First and last record time (ms epoch). */
  startT: number | null;
  endT: number | null;
  durationMs: number;
  /** `fix` records (fixes the JS layer saw). */
  fixCount: number;
  /** Longest interval between consecutive fix times. */
  longestGapMs: number;
  /** Mean interval between consecutive fix times. */
  meanIntervalMs: number | null;
  gpsGapEvents: number;
  eventsByType: Record<string, number>;
  /** Truth taps, and how many of those were later undone. */
  truthTaps: number;
  truthUndone: number;
  steps: number;
  hdg: number;
  shadowConfirms: number;
}

/** End-of-walk stats from the records of one session (pure). */
export function summarize(records: readonly RecordDigest[]): SessionSummary {
  const times = records.map((r) => r.t).filter((t): t is number => typeof t === "number");
  const fixT = records.filter((r) => r.k === "fix" && typeof r.t === "number").map((r) => r.t as number);
  let longestGapMs = 0;
  for (let i = 1; i < fixT.length; i++) longestGapMs = Math.max(longestGapMs, fixT[i] - fixT[i - 1]);
  const eventsByType: Record<string, number> = {};
  let truthTaps = 0, truthUndone = 0, steps = 0, hdg = 0, shadowConfirms = 0;
  for (const r of records) {
    if (r.k === "event" && r.type) eventsByType[r.type] = (eventsByType[r.type] ?? 0) + 1;
    else if (r.k === "truth") {
      if (r.undone) truthUndone++;
      else truthTaps++;
    } else if (r.k === "step") steps++;
    else if (r.k === "hdg") hdg++;
    else if (r.k === "shadow_confirm") shadowConfirms++;
  }
  const startT = times.length ? Math.min(...times) : null;
  const endT = times.length ? Math.max(...times) : null;
  return {
    startT,
    endT,
    durationMs: startT != null && endT != null ? endT - startT : 0,
    fixCount: fixT.length,
    longestGapMs,
    meanIntervalMs: fixT.length > 1 ? (fixT[fixT.length - 1] - fixT[0]) / (fixT.length - 1) : null,
    gpsGapEvents: eventsByType.gps_gap ?? 0,
    eventsByType,
    truthTaps,
    truthUndone,
    steps,
    hdg,
    shadowConfirms,
  };
}

// ------------------------------------------------------------- injection

/** File access under Documents (paths relative to it). */
export interface TestLogFs {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  write(path: string, data: string): Promise<void>;
  append(path: string, data: string): Promise<void>;
}

/** The native raw logger (lib/backgroundLocation wrappers). null = absent. */
export interface TestLogNative {
  start(dir: string, motion: boolean): Promise<{ motion: boolean } | null>;
  stop(): Promise<TestLogStatus | null>;
  info(): Promise<TestLogInfo | null>;
}

export const capacitorFs: TestLogFs = {
  async exists(path) {
    try {
      await Filesystem.stat({ path, directory: Directory.Documents });
      return true;
    } catch {
      return false;
    }
  },
  async mkdir(path) {
    try {
      await Filesystem.mkdir({ path, directory: Directory.Documents, recursive: true });
    } catch (e) {
      if (!(await capacitorFs.exists(path))) throw e;
    }
  },
  async write(path, data) {
    await Filesystem.writeFile({ path, data, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true });
  },
  async append(path, data) {
    await Filesystem.appendFile({ path, data, directory: Directory.Documents, encoding: Encoding.UTF8 });
  },
};

export const nativeTestLog: TestLogNative = {
  start: (dir, motion) => safeStartTestLog(dir, motion),
  stop: safeStopTestLog,
  info: safeTestLogInfo,
};

export interface TestSessionOptions {
  fs?: TestLogFs;
  native?: TestLogNative;
  /** Called with a short message to speak and show (low disk space). */
  onWarning?: (message: string) => void;
  /** Wall clock (ms epoch); injectable for tests. */
  now?: () => number;
}

/** What the caller (Navigate, T1.6) knows at start beyond the trip. */
export interface StartInput {
  /** App settings at start: turn cues, snap, steps fallback, precise fix,
   *  glasses, ... Merged with the test settings (strategy, shadow, ...). */
  settings?: Record<string, unknown>;
  /** Derived trip data not stored on the Trip (turns, beacon kinds, ...). */
  derived?: Record<string, unknown>;
  /** Override the session id (tests / driver). */
  sid?: string;
}

export interface SessionEndResult {
  sid: string;
  reason: string;
  summary: SessionSummary & { reason: string; jsBytes: number; writeErrors: number };
  native: TestLogStatus | null;
}

const enc = new TextEncoder();

// ----------------------------------------------------------------- session

export class TestSession {
  readonly fs: TestLogFs;
  readonly native: TestLogNative;
  private readonly onWarning: (m: string) => void;
  private readonly now: () => number;

  sid = "";
  /** True while recording (between start() resolving and end()). */
  active = false;
  /** True when the native logger writes gps.jsonl; false = JS fallback. */
  nativeGps = false;
  settings: TestSettings = getTestSettings();

  private dir = "";
  private buf: string[] = [];
  private gpsBuf: string[] = [];
  private chain: Promise<void> = Promise.resolve();
  private digests: RecordDigest[] = [];
  private jsSeq = 0;
  private jsBytes = 0;
  private writeErrors = 0;
  private lastFixRx: number | null = null;
  private gapOpen = false;
  private gapTimer: ReturnType<typeof setInterval> | null = null;
  private ended: Promise<SessionEndResult> | null = null;
  private readonly onHidden = () => {
    if (typeof document === "undefined" || document.visibilityState === "hidden") void this.flush();
  };

  constructor(opts: TestSessionOptions = {}) {
    this.fs = opts.fs ?? capacitorFs;
    this.native = opts.native ?? nativeTestLog;
    this.onWarning = opts.onWarning ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  /** Folder of this session, relative to Documents. */
  get folder(): string {
    return this.dir;
  }

  /** Create the folder, start the native logger, write the meta line. */
  async start(trip: Trip, input: StartInput = {}): Promise<string> {
    if (this.active || this.ended) throw new Error("session already started");
    this.settings = getTestSettings();
    const t0 = this.now();
    let sid = input.sid ?? sessionId(new Date(t0), routeName(trip));
    // Two walks in the same minute on the same route: suffix -2, -3, ...
    for (let n = 2; await this.fs.exists(`${TEST_LOG_ROOT}/${sid}`); n++) {
      sid = `${input.sid ?? sessionId(new Date(t0), routeName(trip))}-${n}`;
    }
    this.sid = sid;
    this.dir = `${TEST_LOG_ROOT}/${sid}`;
    await this.fs.mkdir(this.dir);

    const nativeStart = await this.native.start(sid, this.settings.motion);
    this.nativeGps = nativeStart != null;
    const info = await this.native.info();

    const meta = {
      k: "meta",
      t: t0,
      sid,
      app: {
        version: info?.appVersion ?? null,
        build: info?.build ?? null,
        gitSha: typeof __GIT_SHA__ !== "undefined" ? __GIT_SHA__ : "unknown",
      },
      device: {
        model: info?.model ?? (typeof navigator !== "undefined" ? navigator.userAgent : null),
        iosVersion: info?.iosVersion ?? null,
        simulator: info?.simulator ?? null,
      },
      freeBytes: info?.freeBytes ?? null,
      online: typeof navigator !== "undefined" ? navigator.onLine : null,
      carry: this.settings.carry,
      gpsLog: this.nativeGps ? "native" : "js",
      motion: nativeStart?.motion ?? false,
      settings: { ...(input.settings ?? {}), ...this.settings },
      planRef: (trip as Trip & { planRef?: string }).planRef ?? null,
      trip,
      derived: input.derived ?? {},
    };
    // The meta line is written (not appended) so it is always line 1.
    const line = JSON.stringify(meta) + "\n";
    this.digests.push({ k: "meta", t: t0 });
    await this.fs.write(`${this.dir}/analysis.jsonl`, line);
    this.jsBytes += enc.encode(line).length;
    if (!this.nativeGps) await this.fs.write(`${this.dir}/gps.jsonl`, "");

    this.active = true;
    this.lastFixRx = t0;
    this.gapTimer = setInterval(() => this.checkGap(), GAP_CHECK_MS);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onHidden);
    if (typeof window !== "undefined") window.addEventListener("pagehide", this.onHidden);

    const free = info?.freeBytes ?? -1;
    if (free >= 0 && free < LOW_DISK_BYTES) {
      this.onWarning(`Low storage: ${Math.round(free / (1024 * 1024))} megabytes free. Test logging continues.`);
    }
    return sid;
  }

  /** One fix the JS layer saw (after T1.6, with its analysis). */
  fix(fix: PositionFix, source: FixSource, analysis: FixAnalysis = {}): void {
    if (!this.active) return;
    const rx = this.now();
    let seq = fix.raw?.seq ?? null;
    if (!this.nativeGps) {
      seq = ++this.jsSeq;
      this.gpsBuf.push(JSON.stringify(buildJsGpsLine(fix, seq, rx)) + "\n");
    }
    this.lastFixRx = rx;
    this.gapOpen = false;
    this.push(buildFixRecord(fix, source, analysis, seq), { k: "fix", t: Math.round(fix.timestamp) });
  }

  /** Something that happened (cue, confirmation, off-route, ...). */
  event(type: string, data: EventContext & Record<string, unknown> = {}, t = this.now()): void {
    if (!this.active) return;
    this.push(buildEventRecord(type, t, data), { k: "event", t, type });
  }

  /** A Mark-corner tap (T1.8), or its undo (`undone: true`). */
  truth(rec: Record<string, unknown>, t = this.now()): void {
    if (!this.active) return;
    const undone = rec.undone === true;
    this.push({ k: "truth", t, undone, ...rec }, { k: "truth", t, undone });
  }

  /** A pedometer update. */
  step(rec: Record<string, unknown>, t = this.now()): void {
    if (!this.active) return;
    this.push({ k: "step", t, ...rec }, { k: "step", t });
  }

  /** A heading sample (caller throttles to 2 Hz). */
  hdg(rec: Record<string, unknown>, t = this.now()): void {
    if (!this.active) return;
    this.push({ k: "hdg", t, ...rec }, { k: "hdg", t });
  }

  /** A shadow strategy's arrival logic would have fired (Phase 2). */
  shadowConfirm(rec: Record<string, unknown>, t = this.now()): void {
    if (!this.active) return;
    this.push({ k: "shadow_confirm", t, ...rec }, { k: "shadow_confirm", t });
  }

  /** Append everything buffered. Resolves once it is on disk. */
  flush(): Promise<void> {
    const lines = this.buf;
    const gps = this.gpsBuf;
    this.buf = [];
    this.gpsBuf = [];
    if (!lines.length && !gps.length) return this.chain;
    const dir = this.dir;
    this.chain = this.chain.then(async () => {
      try {
        if (gps.length) await this.fs.append(`${dir}/gps.jsonl`, gps.join(""));
        if (lines.length) {
          const data = lines.join("");
          await this.fs.append(`${dir}/analysis.jsonl`, data);
          this.jsBytes += enc.encode(data).length;
        }
      } catch (e) {
        this.writeErrors++;
        console.warn("[testLog] write failed", e);
      }
    });
    return this.chain;
  }

  /** Stop recording: end record, summary.json, native logger closed.
   *  Safe to call more than once (returns the same result). */
  end(reason: string): Promise<SessionEndResult> {
    if (this.ended) return this.ended;
    this.ended = this.doEnd(reason);
    return this.ended;
  }

  private async doEnd(reason: string): Promise<SessionEndResult> {
    const wasActive = this.active;
    this.active = false;
    if (this.gapTimer) clearInterval(this.gapTimer);
    this.gapTimer = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onHidden);
    if (typeof window !== "undefined") window.removeEventListener("pagehide", this.onHidden);
    if (!wasActive) {
      return { sid: this.sid, reason, summary: { ...summarize([]), reason, jsBytes: 0, writeErrors: 0 }, native: null };
    }
    await this.flush();
    const native = this.nativeGps ? await this.native.stop() : null;
    const t = this.now();
    this.digests.push({ k: "end", t });
    const base = summarize(this.digests);
    const endRec = { k: "end", t, reason, ...base, native };
    const endLine = JSON.stringify(endRec) + "\n";
    this.chain = this.chain.then(async () => {
      try {
        await this.fs.append(`${this.dir}/analysis.jsonl`, endLine);
        this.jsBytes += enc.encode(endLine).length;
      } catch (e) {
        this.writeErrors++;
        console.warn("[testLog] write failed", e);
      }
    });
    await this.chain;
    const summary = { ...base, reason, jsBytes: this.jsBytes, writeErrors: this.writeErrors };
    const out = {
      sid: this.sid,
      ...summary,
      gpsLog: this.nativeGps ? "native" : "js",
      native,
      // Native fix count vs fixes JS saw: a difference means fixes reached
      // the file but not the analysis (or the reverse).
      nativeFixes: native?.fixes ?? null,
      jsGpsLines: this.nativeGps ? null : this.jsSeq,
    };
    try {
      await this.fs.write(`${this.dir}/summary.json`, JSON.stringify(out, null, 2));
    } catch (e) {
      console.warn("[testLog] summary.json failed", e);
    }
    return { sid: this.sid, reason, summary, native };
  }

  private push(rec: Record<string, unknown>, digest: RecordDigest): void {
    this.buf.push(JSON.stringify(rec) + "\n");
    this.digests.push(digest);
    if (this.buf.length >= FLUSH_EVERY) void this.flush();
  }

  private checkGap(): void {
    if (!this.active || this.gapOpen || this.lastFixRx == null) return;
    const now = this.now();
    if (now - this.lastFixRx > GPS_GAP_MS) {
      this.gapOpen = true;
      this.event("gps_gap", { sinceLastFixMs: now - this.lastFixRx }, now);
    }
  }
}
