/**
 * Precise fix (VPS): TS side of the GeoFix native plugin (ARCore
 * Geospatial — see app/ios/App/App/GeoFixPlugin.swift).
 *
 * The native side streams "geoFix" events (~1 Hz) while ARCore's Earth
 * tracking is established. This module owns the *substitution policy* —
 * when a VPS fix is trustworthy enough to replace raw GPS or compass
 * heading — as pure functions, so the safety-relevant thresholds are
 * unit-tested. Navigation never depends on VPS: stale or inaccurate
 * fixes simply fall through to the GPS + snap-to-route behavior.
 *
 * Same degrade-gracefully contract as pathScout.ts: on web/Android the
 * plugin is absent, every probe reports unavailable, and the toggle
 * stays hidden.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

import type { LonLat } from "./beacon";
import type { HeadingFix, PositionFix } from "./sensors";

export interface GeoFixEvent {
  lat: number;
  lon: number;
  headingDeg: number;
  horizontalAccuracyM: number;
  headingAccuracyDeg: number;
}

export interface VpsFix {
  pos: LonLat;
  headingDeg: number;
  horizontalAccuracyM: number;
  headingAccuracyDeg: number;
  /** Client receipt time (ms epoch). */
  at: number;
}

interface GeoFixPlugin {
  isAvailable(): Promise<{ available: boolean; hasApiKey: boolean }>;
  start(): Promise<void>;
  stop(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  checkVpsAvailability(opts: {
    lat: number;
    lon: number;
  }): Promise<{ available: boolean }>;
  addListener(
    event: "geoFix",
    cb: (data: GeoFixEvent) => void,
  ): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<GeoFixPlugin>("GeoFix");

export async function safeGeoFixAvailable(): Promise<boolean> {
  try {
    const r = await Native.isAvailable();
    return !!r.available;
  } catch {
    return false;
  }
}

export async function startGeoFix(
  onFix: (fix: VpsFix) => void,
): Promise<PluginListenerHandle | null> {
  try {
    const handle = await Native.addListener("geoFix", (d) =>
      onFix({
        pos: [d.lon, d.lat],
        headingDeg: d.headingDeg,
        horizontalAccuracyM: d.horizontalAccuracyM,
        headingAccuracyDeg: d.headingAccuracyDeg,
        at: Date.now(),
      }),
    );
    await Native.start();
    return handle;
  } catch {
    return null;
  }
}

export async function stopGeoFix(handle: PluginListenerHandle | null): Promise<void> {
  try {
    await Native.stop();
  } catch {
    // plugin absent / already stopped
  }
  void handle?.remove();
}

/** Release the camera for PathScout's capture session (lift-to-scan). */
export async function pauseGeoFix(): Promise<void> {
  try {
    await Native.pause();
  } catch {
    /* ok */
  }
}

export async function resumeGeoFix(): Promise<void> {
  try {
    await Native.resume();
  } catch {
    /* ok */
  }
}

export async function checkVpsCoverage(pos: LonLat): Promise<boolean> {
  try {
    const r = await Native.checkVpsAvailability({ lat: pos[1], lon: pos[0] });
    return !!r.available;
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------- //
// Substitution policy (pure, unit-tested)
// --------------------------------------------------------------------------- //

/** A VPS position older than this is stale — the user has walked on. */
export const VPS_POSITION_MAX_AGE_MS = 4_000;
/** Heading drifts faster than position (a turn takes a second). */
export const VPS_HEADING_MAX_AGE_MS = 2_000;
/** Worse than this and VPS offers nothing over urban GPS. */
export const VPS_MAX_HORIZONTAL_ACC_M = 10;
/** Worse than this and the compass is comparable. */
export const VPS_MAX_HEADING_ACC_DEG = 15;

/**
 * Substitute a fresh, accurate VPS position into a GPS fix. Returns the
 * original fix untouched (vps: false) when the VPS fix doesn't qualify —
 * navigation must behave identically to today with the toggle off, or
 * with VPS present but unusable.
 */
export function choosePosition(
  gps: PositionFix,
  vps: VpsFix | null,
  now: number,
): { fix: PositionFix; vps: boolean } {
  if (
    !vps ||
    now - vps.at > VPS_POSITION_MAX_AGE_MS ||
    !Number.isFinite(vps.horizontalAccuracyM) ||
    vps.horizontalAccuracyM > VPS_MAX_HORIZONTAL_ACC_M
  ) {
    return { fix: gps, vps: false };
  }
  return {
    fix: {
      ...gps,
      position: vps.pos,
      accuracyM: vps.horizontalAccuracyM,
    },
    vps: true,
  };
}

/** Substitute a fresh, accurate VPS heading for the compass heading. */
export function chooseHeading(
  compass: HeadingFix,
  vps: VpsFix | null,
  now: number,
): { fix: HeadingFix; vps: boolean } {
  if (
    !vps ||
    now - vps.at > VPS_HEADING_MAX_AGE_MS ||
    !Number.isFinite(vps.headingAccuracyDeg) ||
    vps.headingAccuracyDeg > VPS_MAX_HEADING_ACC_DEG
  ) {
    return { fix: compass, vps: false };
  }
  return {
    fix: { ...compass, headingDeg: vps.headingDeg },
    vps: true,
  };
}
