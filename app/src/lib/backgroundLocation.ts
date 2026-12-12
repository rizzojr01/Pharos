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
