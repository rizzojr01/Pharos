/**
 * AirPods head tracking (CMHeadphoneMotionManager via the HeadTracking
 * plugin in BackgroundNav.swift) + the calibration that makes it usable.
 *
 * The headset's yaw is reported against an ARBITRARY reference (wherever
 * the head pointed when motion started), so raw yaw says nothing about
 * north. Following Soundscape's HeadphoneCalibrator design: keep sliding
 * windows of (trusted reference heading - yaw) differences — one window
 * per reference source (flat-compass and GPS course) — and accept an
 * offset only when a window is full enough and its circular standard
 * deviation is tight. Until then the head source stays unusable and the
 * policy falls through to course/compass as before.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

import { normalizeDeg } from "./headingPolicy";

interface HeadTrackingPlugin {
  available(): Promise<{ available: boolean }>;
  start(): Promise<void>;
  stop(): Promise<void>;
  addListener(
    event: "headYaw",
    cb: (data: { yawDeg: number; timestamp: number }) => void,
  ): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<HeadTrackingPlugin>("HeadTracking");

export async function safeHeadTrackingAvailable(): Promise<boolean> {
  try {
    return (await Native.available()).available;
  } catch {
    return false; // web / Android / plugin absent
  }
}

export interface HeadTrackingHandle {
  stop: () => Promise<void>;
}

/** Start the yaw stream; events land in `cb`. Null when unavailable. */
export async function startHeadTracking(
  cb: (yawDeg: number, atMs: number) => void,
): Promise<HeadTrackingHandle | null> {
  try {
    const listener = await Native.addListener("headYaw", (d) =>
      cb(d.yawDeg, d.timestamp),
    );
    await Native.start();
    return {
      stop: async () => {
        try { await Native.stop(); } catch { /* ok */ }
        try { await listener.remove(); } catch { /* ok */ }
      },
    };
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// Calibration (pure, unit-tested)                                             //
// --------------------------------------------------------------------------- //

/** Sliding-window size per reference source. At compass rate (2 deg
 *  filter) or course rate (~1 Hz) this fills within tens of seconds of
 *  normal walking. Soundscape uses 200; we accept sooner. */
export const CALIBRATION_WINDOW = 60;
/** Minimum samples before an offset can be produced. */
export const CALIBRATION_MIN_SAMPLES = 30;
/** Circular standard deviation gate (deg): looser and the offset would
 *  wobble audibly; Soundscape uses 10 deg. */
export const CALIBRATION_MAX_STDEV_DEG = 10;

export type CalibrationReference = "compass" | "course";

interface Window {
  /** Ring buffer of (reference - yaw) differences, degrees. */
  diffs: number[];
}

interface CircularStats {
  meanDeg: number;
  stdevDeg: number;
}

/** Circular mean + standard deviation (Mardia) of angle samples. */
export function circularStats(degs: number[]): CircularStats | null {
  if (!degs.length) return null;
  let sinSum = 0;
  let cosSum = 0;
  for (const d of degs) {
    const r = (d * Math.PI) / 180;
    sinSum += Math.sin(r);
    cosSum += Math.cos(r);
  }
  const n = degs.length;
  const R = Math.hypot(sinSum / n, cosSum / n);
  const meanDeg = normalizeDeg((Math.atan2(sinSum, cosSum) * 180) / Math.PI);
  // R -> 1 as samples agree; stdev = sqrt(-2 ln R) radians.
  const stdevDeg =
    R <= 0 ? Number.POSITIVE_INFINITY : Math.sqrt(-2 * Math.log(R)) * (180 / Math.PI);
  return { meanDeg, stdevDeg };
}

/**
 * Learns the yaw->heading offset from (reference, yaw) pairs. Feed it a
 * sample whenever a trusted reference heading (fresh GPS course while
 * walking, or a flat-posture compass fix) coincides with a fresh yaw.
 */
export class HeadYawCalibrator {
  private windows: Record<CalibrationReference, Window> = {
    compass: { diffs: [] },
    course: { diffs: [] },
  };

  addSample(
    referenceDeg: number,
    yawDeg: number,
    reference: CalibrationReference,
  ): void {
    const w = this.windows[reference];
    w.diffs.push(normalizeDeg(referenceDeg - yawDeg));
    if (w.diffs.length > CALIBRATION_WINDOW) w.diffs.shift();
  }

  /**
   * The learned offset (deg to ADD to raw yaw), or null while
   * uncalibrated. When both reference windows qualify, the tighter one
   * wins (Soundscape fuses with a Kalman filter; the tighter-window rule
   * is simpler and within a couple of degrees of the same answer).
   */
  offsetDeg(): number | null {
    let best: CircularStats | null = null;
    for (const w of Object.values(this.windows)) {
      if (w.diffs.length < CALIBRATION_MIN_SAMPLES) continue;
      const stats = circularStats(w.diffs);
      if (!stats || stats.stdevDeg > CALIBRATION_MAX_STDEV_DEG) continue;
      if (!best || stats.stdevDeg < best.stdevDeg) best = stats;
    }
    return best ? best.meanDeg : null;
  }

  reset(): void {
    this.windows = { compass: { diffs: [] }, course: { diffs: [] } };
  }
}
