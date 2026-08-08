/**
 * Steps fallback (pedometer dead reckoning along the route).
 *
 * GPS in dense city blocks fails two ways: dropouts (no fix under an
 * underpass) and multipath (a confident fix that is 100 ft of lies
 * bounced off glass facades). Both have the same rescue here: we KNOW
 * the walker is on the planned route, which collapses localization to
 * one dimension — "how far along the polyline am I" — and CMPedometer
 * measures walked distance at ~2-5% error. At every trusted GPS fix we
 * anchor (route-along position, cumulative pedometer distance); when GPS
 * goes stale, inaccurate, or jumps implausibly far from the walked
 * distance, we advance the anchor by steps instead.
 *
 * Substitution is BOUNDED (distance and time since anchor) so it
 * degrades honestly: past the bounds the caller falls back to today's
 * behavior (stale GPS, spoken uncertainty) instead of trusting drift.
 *
 * The fusion is a pure function (unit-tested); the native side is a
 * thin CMPedometer stream on the PathScout plugin.
 */

import type { PluginListenerHandle } from "@capacitor/core";

import { Native } from "./pathScout";

// --------------------------------------------------------------------------
// Tunables (exported for tests)
// --------------------------------------------------------------------------

/** A GPS fix older than this is a dropout. */
export const GPS_STALE_MS = 3500;
/** Horizontal accuracy worse than this never anchors or wins. */
export const GPS_BAD_ACC_M = 30;
/** Fixes further off-route than this don't re-anchor the pedometer
 *  (the user may genuinely have wandered; steps-along-route would lie). */
export const ANCHOR_MAX_OFFROUTE_FT = 150;
/** A fresh fix disagreeing with the steps estimate by more than
 *  max(JUMP_MIN_FT, JUMP_ACC_MULT * accuracy) is treated as multipath. */
export const JUMP_MIN_FT = 80;
export const JUMP_ACC_MULT = 3;
/** ...but only for this long: persistent disagreement means the steps
 *  estimate (or the on-route assumption) is what's wrong. GPS wins. */
export const MISTRUST_MAX_MS = 15_000;
/** Substitution bounds: beyond these, report "none" (degrade honestly). */
export const STEPS_MAX_FT = 400;
export const STEPS_MAX_MS = 90_000;

/**
 * Per-user stride calibration. CMPedometer's distance model is fit to
 * sighted gait; low-vision walkers average ~30% shorter strides (and
 * cane gait breaks the rhythm the model expects), so raw pedometer
 * distance can run well ahead of reality — which would fire crossing
 * warnings EARLY during substitution. Every clean anchor-to-anchor
 * interval under healthy GPS yields (gps route distance) / (pedometer
 * distance): that ratio IS this walker's correction. Learned via a
 * clamped EMA; both deltas must clear a floor so noise doesn't teach.
 */
export const STRIDE_SCALE_MIN = 0.5;
export const STRIDE_SCALE_MAX = 1.5;
export const STRIDE_EMA_ALPHA = 0.15;
export const CALIB_MIN_INTERVAL_FT = 20;
/** Ratios outside this window are garbage (GPS jump slipped through,
 *  pedometer stall) and must not teach. */
export const CALIB_RATIO_MIN = 0.4;
export const CALIB_RATIO_MAX = 2.0;

const FT_PER_M = 3.28084;

// --------------------------------------------------------------------------
// Pure fusion
// --------------------------------------------------------------------------

export interface GpsProj {
  alongFt: number;
  offRouteFt: number;
  accuracyM: number | null;
  atMs: number;
}

export interface StepsFusionState {
  anchorAlongFt: number | null;
  anchorPedoFt: number;
  anchorAtMs: number;
  /** First moment a fresh fix started disagreeing with the estimate. */
  mistrustSinceMs: number | null;
  /** Learned (gps distance)/(pedometer distance) ratio for THIS walker.
   *  1.0 until taught; persisted by the caller across trips. */
  strideScale: number;
}

export interface FusionResult {
  source: "gps" | "steps" | "none";
  /** Route-along position when source is "steps", else null (caller uses
   *  the GPS fix it already has, or nothing). */
  alongFt: number | null;
  state: StepsFusionState;
}

export function initialStepsState(strideScale = 1.0): StepsFusionState {
  return {
    anchorAlongFt: null,
    anchorPedoFt: 0,
    anchorAtMs: 0,
    mistrustSinceMs: null,
    strideScale: Math.min(
      STRIDE_SCALE_MAX,
      Math.max(STRIDE_SCALE_MIN, strideScale),
    ),
  };
}

/**
 * One fusion step. `gps` is the latest projected fix (possibly stale;
 * null before the first fix); `pedoFt` is the cumulative pedometer
 * distance now. Never moves backward along the route.
 */
export function fuseAlongRoute(
  state: StepsFusionState,
  gps: GpsProj | null,
  pedoFt: number,
  nowMs: number,
): FusionResult {
  const walkedFt = Math.max(0, (pedoFt - state.anchorPedoFt) * state.strideScale);
  const estimate =
    state.anchorAlongFt != null ? state.anchorAlongFt + walkedFt : null;
  const estimateValid =
    estimate != null &&
    walkedFt <= STEPS_MAX_FT &&
    nowMs - state.anchorAtMs <= STEPS_MAX_MS;

  const gpsFresh = gps != null && nowMs - gps.atMs <= GPS_STALE_MS;
  const gpsAccurate =
    gps != null && (gps.accuracyM == null || gps.accuracyM <= GPS_BAD_ACC_M);

  if (gpsFresh && gpsAccurate && gps) {
    const accFt = (gps.accuracyM ?? 10) * FT_PER_M;
    const jumpThresholdFt = Math.max(JUMP_MIN_FT, JUMP_ACC_MULT * accFt);
    const disagrees =
      estimateValid && Math.abs(gps.alongFt - (estimate as number)) > jumpThresholdFt;

    if (disagrees) {
      const since = state.mistrustSinceMs ?? nowMs;
      if (nowMs - since < MISTRUST_MAX_MS) {
        // Multipath until proven otherwise: hold the steps estimate.
        return {
          source: "steps",
          alongFt: estimate,
          state: { ...state, mistrustSinceMs: since },
        };
      }
      // Disagreed for too long: the estimate is what's wrong. Fall
      // through and hand the route back to GPS.
    }
    // Trusted fix: re-anchor (only when plausibly on-route — a far
    // off-route fix still WINS as the position, it just must not drag
    // the steps anchor with it). Clean forward intervals also teach the
    // stride scale: (gps route delta) / (raw pedometer delta). Skipped
    // when mistrust was active (contaminated interval).
    let strideScale = state.strideScale;
    if (
      state.anchorAlongFt != null &&
      state.mistrustSinceMs == null &&
      gps.offRouteFt <= ANCHOR_MAX_OFFROUTE_FT
    ) {
      const gpsDeltaFt = gps.alongFt - state.anchorAlongFt;
      const pedoDeltaFt = pedoFt - state.anchorPedoFt;
      if (gpsDeltaFt >= CALIB_MIN_INTERVAL_FT && pedoDeltaFt >= CALIB_MIN_INTERVAL_FT) {
        const ratio = gpsDeltaFt / pedoDeltaFt;
        if (ratio >= CALIB_RATIO_MIN && ratio <= CALIB_RATIO_MAX) {
          strideScale = Math.min(
            STRIDE_SCALE_MAX,
            Math.max(
              STRIDE_SCALE_MIN,
              strideScale + STRIDE_EMA_ALPHA * (ratio - strideScale),
            ),
          );
        }
      }
    }
    const next: StepsFusionState =
      gps.offRouteFt <= ANCHOR_MAX_OFFROUTE_FT
        ? {
            anchorAlongFt: gps.alongFt,
            anchorPedoFt: pedoFt,
            anchorAtMs: nowMs,
            mistrustSinceMs: null,
            strideScale,
          }
        : { ...state, mistrustSinceMs: null };
    return { source: "gps", alongFt: null, state: next };
  }

  // No usable GPS this instant: steps if the estimate is still in
  // bounds, otherwise admit we don't know.
  if (estimateValid) {
    return { source: "steps", alongFt: estimate, state };
  }
  return { source: "none", alongFt: null, state };
}

// --------------------------------------------------------------------------
// Plugin wrappers (best-effort; web/Android resolve unsupported)
// --------------------------------------------------------------------------

export interface PedometerSample {
  /** Cumulative walked distance since startPedometer, feet. */
  totalFt: number;
  atMs: number;
}

export async function safePedometerAvailability(): Promise<boolean> {
  try {
    const r = await Native.pedometerAvailability();
    return r.available === true;
  } catch {
    return false;
  }
}

export async function startPedometer(): Promise<boolean> {
  try {
    await Native.startPedometer();
    return true;
  } catch {
    return false;
  }
}

export async function stopPedometer(): Promise<void> {
  try {
    await Native.stopPedometer();
  } catch {
    /* ok */
  }
}

export async function watchPedometer(
  cb: (s: PedometerSample) => void,
): Promise<PluginListenerHandle | null> {
  try {
    return await Native.addListener("pedometerUpdate", (d) => {
      cb({ totalFt: (d.totalM ?? 0) * FT_PER_M, atMs: d.atMs ?? Date.now() });
    });
  } catch {
    return null;
  }
}
