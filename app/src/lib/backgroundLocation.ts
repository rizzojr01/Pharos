/**
 * Background-capable GPS wrapper (BackgroundLocation plugin in
 * BackgroundNav.swift).
 *
 * Why: Capacitor Geolocation's watch stops delivering when the app leaves
 * the foreground. The native plugin runs a CLLocationManager with
 * allowsBackgroundLocationUpdates, which does double duty: fixes keep
 * flowing with the screen off, AND the active location watch keeps the
 * whole process (webview guidance loop, glasses stream supervisor, native
 * TTS) alive in the background for the duration of a trip.
 *
 * sensors.ts prefers this plugin and falls back to Capacitor Geolocation
 * on web / Android / older builds.
 *
 * Test mode (plan.md T1.3/T1.4): the same plugin can record a raw session
 * log natively (startTestLog / stopTestLog). While it is open, the plugin
 * forwards EVERY location of a batched delivery (not just the last) and
 * adds the extra CLLocation fields below, so the JS analysis can match each
 * fix to its gps.jsonl line by `seq`. With no log open, fixes look exactly
 * as before. Personal testing tool: never shipped to other users.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface BackgroundLocationFix {
  latitude: number;
  longitude: number;
  accuracy: number;
  /** m/s; absent when CoreLocation reports unknown. */
  speed?: number;
  /** Degrees clockwise from north; absent when unknown. */
  course?: number;
  /** Unix ms. */
  timestamp: number;
  // --- Present only while a test log is open (T1.3) ---
  /** Line number in gps.jsonl (1-based, contiguous). */
  seq?: number;
  /** Unix ms the app received the fix. */
  rx?: number;
  /** Metres; CoreLocation sentinels (-1 = invalid) kept as reported. */
  altitude?: number;
  verticalAccuracy?: number;
  speedAccuracy?: number;
  courseAccuracy?: number;
  /** Position within one didUpdateLocations delivery. */
  batchIndex?: number;
  batchSize?: number;
  /** UIApplication state when delivered: active / inactive / background. */
  appState?: string;
}

/** The test-mode extras of a fix, as carried on PositionFix.raw. */
export interface TestFixExtras {
  seq: number;
  rx: number | null;
  altitude: number | null;
  verticalAccuracy: number | null;
  speedAccuracy: number | null;
  courseAccuracy: number | null;
  batchIndex: number | null;
  batchSize: number | null;
  appState: string | null;
}

/** Pick the test-mode extras off a native fix (caller checks `seq`). */
export function testFixExtras(f: BackgroundLocationFix): TestFixExtras {
  return {
    seq: f.seq ?? -1,
    rx: f.rx ?? null,
    altitude: f.altitude ?? null,
    verticalAccuracy: f.verticalAccuracy ?? null,
    speedAccuracy: f.speedAccuracy ?? null,
    courseAccuracy: f.courseAccuracy ?? null,
    batchIndex: f.batchIndex ?? null,
    batchSize: f.batchSize ?? null,
    appState: f.appState ?? null,
  };
}

/** Native logger counters (stopTestLog / testLogStatus). */
export interface TestLogStatus {
  open: boolean;
  /** Fixes CoreLocation delivered while the log was open. */
  received?: number;
  /** Fixes buffered for gps.jsonl (equals `received` unless one failed to encode). */
  fixes?: number;
  headings?: number;
  motionRows?: number;
  /** Bytes written to disk so far (buffered lines not yet counted). */
  bytes?: number;
  longestGapMs?: number;
  lastSeq?: number;
}

export interface TestLogInfo {
  model: string;
  simulator: boolean;
  iosVersion: string;
  appVersion: string;
  build: string;
  /** volumeAvailableCapacityForImportantUsage; -1 if unknown. */
  freeBytes: number;
}

export interface BackgroundHeadingFix {
  /** Degrees clockwise from true north (magnetic if true unavailable). */
  headingDeg: number;
  /** Reported accuracy in degrees; negative = invalid. */
  accuracy: number;
  /** Unix ms. */
  timestamp: number;
  /** Device posture at fix time: true = held roughly flat (compass
   *  measures facing), false = tilted/pocketed (compass measures the
   *  phone's lean, not the user). Absent when no fresh motion sample. */
  flat?: boolean;
  /** Screen-normal tilt from vertical in degrees (0 = face up, 90 =
   *  upright/pocketed, 180 = face down). Absent with `flat`. */
  tiltDeg?: number;
}

export interface BackgroundLocationPlugin {
  available(): Promise<{ available: boolean }>;
  start(): Promise<void>;
  stop(): Promise<void>;
  startTestLog(opts: { dir: string; motion?: boolean }): Promise<{ dir: string; motion: boolean }>;
  stopTestLog(): Promise<TestLogStatus>;
  testLogStatus(): Promise<TestLogStatus>;
  testLogInfo(): Promise<TestLogInfo>;
  shareSession(opts: { dir: string; extras: string[]; present: boolean }): Promise<ShareSessionResult>;
  addListener(
    event: "location",
    cb: (fix: BackgroundLocationFix) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "heading",
    cb: (fix: BackgroundHeadingFix) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "locationError",
    cb: (err: { message: string }) => void,
  ): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<BackgroundLocationPlugin>("BackgroundLocation");

export async function safeBackgroundLocationAvailable(): Promise<boolean> {
  try {
    const r = await Native.available();
    return !!r.available;
  } catch {
    return false;
  }
}

export interface BackgroundWatchHandle {
  stop: () => Promise<void>;
}

/** Start the background-capable watch. Caller should have location
 *  permission granted already (sensors.ts runs the Capacitor Geolocation
 *  permission flow first — same CoreLocation authorization underneath). */
export async function startBackgroundLocation(
  onFix: (fix: BackgroundLocationFix) => void,
  onError: (message: string) => void,
  onHeading?: (fix: BackgroundHeadingFix) => void,
): Promise<BackgroundWatchHandle | null> {
  let fixSub: PluginListenerHandle | null = null;
  let headingSub: PluginListenerHandle | null = null;
  let errSub: PluginListenerHandle | null = null;
  try {
    fixSub = await Native.addListener("location", onFix);
    if (onHeading) {
      headingSub = await Native.addListener("heading", onHeading);
    }
    errSub = await Native.addListener("locationError", (e) => onError(e.message));
    await Native.start();
  } catch (e) {
    try { await fixSub?.remove(); } catch { /* ok */ }
    try { await headingSub?.remove(); } catch { /* ok */ }
    try { await errSub?.remove(); } catch { /* ok */ }
    onError(`Background location start failed: ${(e as Error).message}`);
    return null;
  }
  return {
    stop: async () => {
      try { await Native.stop(); } catch { /* ok */ }
      try { await fixSub?.remove(); } catch { /* ok */ }
      try { await headingSub?.remove(); } catch { /* ok */ }
      try { await errSub?.remove(); } catch { /* ok */ }
    },
  };
}

// --- Test-mode raw logger (plan.md T1.3/T1.4) ---
// Each wrapper returns null when the plugin is absent (web, Android,
// older builds) or the call fails; test mode then falls back to the JS
// gps.jsonl writer.

/** Open Documents/PharosTestLogs/<dir>/ gps.jsonl + heading.jsonl (+ motion.csv). */
export async function safeStartTestLog(
  dir: string,
  motion = false,
): Promise<{ dir: string; motion: boolean } | null> {
  try {
    return await Native.startTestLog({ dir, motion });
  } catch {
    return null;
  }
}

export async function safeStopTestLog(): Promise<TestLogStatus | null> {
  try {
    return await Native.stopTestLog();
  } catch {
    return null;
  }
}

export async function safeTestLogStatus(): Promise<TestLogStatus | null> {
  try {
    return await Native.testLogStatus();
  } catch {
    return null;
  }
}

/** What shareSession built (T1.10). */
export interface ShareSessionResult {
  /** Absolute path of the zip (app tmp folder). */
  zip: string;
  bytes: number;
  /** Files in the zip, relative to its top folder. */
  files: string[];
  /** Whether the share sheet was opened. */
  presented: boolean;
}

/** Zip a test session (+ its plan / network files) and open the share
 *  sheet. null when the native plugin is absent (web) or the export fails. */
export async function safeShareSession(
  dir: string,
  extras: string[],
  present = true,
): Promise<ShareSessionResult | null> {
  try {
    return await Native.shareSession({ dir, extras, present });
  } catch {
    return null;
  }
}

export async function safeTestLogInfo(): Promise<TestLogInfo | null> {
  try {
    return await Native.testLogInfo();
  } catch {
    return null;
  }
}
