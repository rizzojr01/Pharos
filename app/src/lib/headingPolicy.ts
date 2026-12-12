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
 *   2. Compass, HELD IN HAND — the phone's posture is known and it is
 *      tilted no more than HANDHELD_MAX_TILT_DEG from face-up (flat, or
 *      the ordinary held-to-read angle). The walker is actively pointing
 *      the phone, so it beats the walking course: turning the phone must
 *      turn the beacon, walking or not.
 *   3. GPS course — direction of travel; only meaningful while walking
 *      (sensors.ts gates it on speed).
 *   4. Recent-course replay — just stopped with the phone pocketed: the
 *      last walking direction beats an unproven pocket compass briefly.
 *   5. Compass, posture UNKNOWN (no fresh motion sample, web without
 *      orientation events) — legacy trust so those paths behave as before.
 *   6. Hold-last, DIMMED — no source survived (pocketed and standing):
 *      keep the beacon where it was but duck it (HEADING_DIM_GAIN) as an
 *      audible "I don't know which way you face; walk or hold the phone
 *      up" — Soundscape's "dim the beacon" behavior on our gain stage.
 *
 * Why the hand-held rung exists (field report, builds 31-37: beacon "stuck
 * straight ahead" while the on-screen compass kept turning, mostly after
 * the first beacon). The earlier gate trusted the compass only when the
 * phone lay within ~28 deg of flat, which rejects the way people actually
 * hold a phone in front of them, and it ranked course and course-replay
 * above the compass even when it did pass. Walking to a beacon worked
 * (course), but the moment the walker stopped there and turned to find
 * the next one, the heading froze for 8 s on the replayed course, then
 * stayed frozen on hold-last for as long as they stood still. CLHeading
 * is referenced to the portrait top edge, which still points the way the
 * walker faces at a reading tilt; only near-vertical (pocket, chest
 * mount, held to the ear) makes it measure the phone's lean instead.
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

/** Max screen tilt from face-up (deg) at which the compass still measures
 *  the walker's facing. Reading posture is ~30-55 deg; pocketed, chest-
 *  mounted or held to the ear is ~75-105. The top edge's horizontal
 *  projection (what CLHeading measures) is still half its length at 60. */
export const HANDHELD_MAX_TILT_DEG = 60;

export type PocketHeadingSource =
  | "head"
  | "gps-course"
  | "course-replay"
  | "compass"
  | "last";

/** Posture verdict for a fix's compass reading: "hand" = held in a posture
 *  where the compass measures facing, "pocket" = tilted past it, "unknown"
 *  = no posture data. Uses tiltDeg when present, else the legacy flat flag
 *  (flat only proves "hand"; not-flat could still be a reading tilt, but
 *  without the angle we cannot tell, so it stays "pocket" as before). */
export function compassPosture(f: HeadingFix): "hand" | "pocket" | "unknown" {
  if (f.tiltDeg != null && Number.isFinite(f.tiltDeg)) {
    return f.tiltDeg <= HANDHELD_MAX_TILT_DEG ? "hand" : "pocket";
  }
  if (f.flat === true) return "hand";
  if (f.flat === false) return "pocket";
  return "unknown";
}

/** The compass reading a fix carries: compassDeg on every fix from
 *  sensors.ts, or headingDeg itself on a bare compass fix. */
function compassOf(f: HeadingFix): number | null {
  if (f.compassDeg != null) return f.compassDeg;
  return f.source === "compass" ? f.headingDeg : null;
}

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
  const compass = compassOf(i.incoming);
  const posture = compassPosture(i.incoming);
  // 2. Phone held in hand: it points where the walker faces. Beats the
  //    walking course so turning the phone turns the beacon.
  if (compass != null && posture === "hand") {
    return { headingDeg: compass, source: "compass", confidence: 1 };
  }
  // 3. Walking: direction of travel.
  if (i.incoming.source === "gps-course") {
    return {
      headingDeg: i.incoming.headingDeg,
      source: "gps-course",
      confidence: 1,
    };
  }
  // 4. Just stopped: replay the recent course briefly.
  if (i.lastCourse && i.nowMs - i.lastCourse.atMs <= COURSE_REPLAY_MAX_AGE_MS) {
    return {
      headingDeg: i.lastCourse.headingDeg,
      source: "course-replay",
      confidence: HEADING_REPLAY_GAIN,
    };
  }
  // 5. Posture unknown keeps legacy trust.
  if (compass != null && posture === "unknown") {
    return { headingDeg: compass, source: "compass", confidence: 1 };
  }
  // 6. Nothing trustworthy: hold the last accepted heading, dimmed.
  if (i.lastAccepted != null) {
    return {
      headingDeg: i.lastAccepted,
      source: "last",
      confidence: HEADING_DIM_GAIN,
    };
  }
  return null;
}
