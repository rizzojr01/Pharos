/**
 * Facing-direction policy for normal (non-glasses) navigation, modeled on
 * Soundscape's heading architecture (soundscape-community/soundscape):
 * a strict priority fallback over independently-gated sources, never a
 * fusion, and an honest confidence signal instead of a confident guess.
 *
 * Sources, in order:
 *   1. Calibrated head yaw (AirPods, CMHeadphoneMotionManager) — true
 *      facing; usable only once lib/headTracking.ts has learned the
 *      arbitrary yaw-reference offset against compass/course.
 *   2. GPS course — direction of travel; only meaningful while walking
 *      (sensors.ts gates it on speed).
 *   3. Recent-course replay — just stopped: the last walking direction
 *      beats an unproven pocket compass for a few seconds.
 *   4. Compass, POSTURE-GATED — trusted only when the phone is held
 *      roughly flat. CLHeading is referenced to the device's portrait
 *      top edge, so pocketed/vertical it reports the phone's lean, not
 *      the user's facing (Soundscape hard-invalidates it the same way).
 *      Posture unknown (flat === undefined) keeps legacy trust so web /
 *      old-native builds behave as before.
 *   5. Hold-last, DIMMED — no source survived: keep the beacon where it
 *      was but duck it (HEADING_DIM_GAIN) as an audible "I don't know
 *      which way you face; walk or hold the phone flat" — Soundscape's
 *      "dim the beacon" behavior, mapped onto our gain stage.
 *
 * Glasses mode deliberately does NOT use this policy — it keeps
 * chooseHeadingGlasses (lib/metaGlasses.ts) unchanged.
 */

import type { HeadingFix } from "./sensors";

/** A course fix older than this says nothing about facing now. Matches
 *  GLASSES_COURSE_MAX_AGE_MS so both modes feel the same at a stop. */
export const COURSE_REPLAY_MAX_AGE_MS = 8_000;

/** Head yaw staleness: AirPods events stop on disconnect/doff. */
export const HEAD_YAW_MAX_AGE_MS = 1_500;

/** Beacon gain when no heading source is trustworthy (hold-last). Loud
 *  enough to keep the anchor, quiet enough to read as "uncertain". */
export const HEADING_DIM_GAIN = 0.45;

/** Beacon gain during the recent-course replay window. */
export const HEADING_REPLAY_GAIN = 0.85;

export type PocketHeadingSource =
  | "head"
  | "gps-course"
  | "course-replay"
  | "compass"
  | "last";

export interface PocketHeadingChoice {
  headingDeg: number;
  source: PocketHeadingSource;
  /** Beacon gain factor for this heading's trustworthiness [0..1]. */
  confidence: number;
}

export interface PocketHeadingInputs {
  /** Latest fused fix from sensors.ts. */
  incoming: HeadingFix;
  /** Most recent gps-course heading seen, with its wall-clock time. */
  lastCourse: { headingDeg: number; atMs: number } | null;
  /** Last heading this policy accepted (any source), for hold-last. */
  lastAccepted: number | null;
  /** Latest raw head yaw (deg, arbitrary reference) + its time. */
  headYawDeg: number | null;
  headYawAtMs: number;
  /** Learned yaw->compass offset; null until calibrated. */
  headOffsetDeg: number | null;
  nowMs: number;
}

export function normalizeDeg(d: number): number {
  return ((d % 360) + 360) % 360;
}

export function choosePocketHeading(
  i: PocketHeadingInputs,
): PocketHeadingChoice | null {
  // 1. Calibrated head tracking: true facing, best possible source.
  if (
    i.headYawDeg != null &&
    i.headOffsetDeg != null &&
    i.nowMs - i.headYawAtMs <= HEAD_YAW_MAX_AGE_MS
  ) {
    return {
      headingDeg: normalizeDeg(i.headYawDeg + i.headOffsetDeg),
      source: "head",
      confidence: 1,
    };
  }
  // 2. Walking: direction of travel.
  if (i.incoming.source === "gps-course") {
    return {
      headingDeg: i.incoming.headingDeg,
      source: "gps-course",
      confidence: 1,
    };
  }
  // 3. Just stopped: replay the recent course briefly.
  if (i.lastCourse && i.nowMs - i.lastCourse.atMs <= COURSE_REPLAY_MAX_AGE_MS) {
    return {
      headingDeg: i.lastCourse.headingDeg,
      source: "course-replay",
      confidence: HEADING_REPLAY_GAIN,
    };
  }
  // 4. Compass, only when the posture says it measures facing.
  //    flat === undefined (posture unknown) keeps legacy trust.
  if (i.incoming.source === "compass" && i.incoming.flat !== false) {
    return {
      headingDeg: i.incoming.headingDeg,
      source: "compass",
      confidence: 1,
    };
  }
  // 5. Nothing trustworthy: hold the last accepted heading, dimmed.
  if (i.lastAccepted != null) {
    return {
      headingDeg: i.lastAccepted,
      source: "last",
      confidence: HEADING_DIM_GAIN,
    };
  }
  return null;
}
