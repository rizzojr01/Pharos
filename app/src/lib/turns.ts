/**
 * Turn geometry at beacons.
 *
 * Beacons sit at corners, forks and crossings, so each one has a manoeuvre:
 * the change of route bearing between the approach and the departure. The
 * Navigate screen speaks it three times with growing certainty (per the
 * two-bubble design from field testing): "turn left in about 60 feet" on
 * approach, "left turn coming up" on entering the outer bubble, and "turn
 * left now" when the inner bubble (or the along-route position) confirms
 * the beacon. Everything here is pure geometry so it is unit-testable.
 */

import { bearingDeg, type LonLat } from "./beacon.ts";
import { pointAtAlongFt } from "./crossings.ts";

export type TurnKind = "straight" | "bear" | "turn" | "sharp" | "uturn";
export type TurnSide = "left" | "right";

export interface BeaconTurn {
  /** Signed bearing change in degrees: positive = right, negative = left. */
  signedDeg: number;
  kind: TurnKind;
  side: TurnSide | null;
  /** Imperative phrase, lowercase, no trailing punctuation:
   *  "turn left", "bear right", "turn sharply left", "make a U-turn",
   *  or "continue straight". */
  phrase: string;
}

/** Route bearing is measured this far before and after the beacon. Long
 *  enough to see past GPS-trace wiggle in the polyline, short enough that
 *  a corner 30 ft from the next one still reads as its own turn. */
export const TURN_WINDOW_FT = 25;

export function turnPhrase(signedDeg: number): BeaconTurn {
  const a = Math.abs(signedDeg);
  const side: TurnSide | null = a < 20 ? null : signedDeg > 0 ? "right" : "left";
  let kind: TurnKind;
  if (a < 20) kind = "straight";
  else if (a < 60) kind = "bear";
  else if (a < 125) kind = "turn";
  else if (a < 160) kind = "sharp";
  else kind = "uturn";
  const phrase =
    kind === "straight"
      ? "continue straight"
      : kind === "bear"
        ? `bear ${side}`
        : kind === "turn"
          ? `turn ${side}`
          : kind === "sharp"
            ? `turn sharply ${side}`
            : "make a U-turn";
  return { signedDeg, kind, side, phrase };
}

/** Turn at a single along-route position. */
export function turnAtAlongFt(
  coords: readonly LonLat[],
  cumFt: readonly number[],
  alongFt: number,
  windowFt = TURN_WINDOW_FT,
): BeaconTurn {
  const total = cumFt.length ? cumFt[cumFt.length - 1] : 0;
  if (coords.length < 2 || total <= 0) return turnPhrase(0);
  const a0 = Math.max(0, alongFt - windowFt);
  const a1 = Math.min(total, alongFt + windowFt);
  if (a1 - alongFt < 5 || alongFt - a0 < 5) return turnPhrase(0); // route end
  const before = pointAtAlongFt(coords, cumFt, a0);
  const at = pointAtAlongFt(coords, cumFt, alongFt);
  const after = pointAtAlongFt(coords, cumFt, a1);
  const inB = bearingDeg(before, at);
  const outB = bearingDeg(at, after);
  const signed = ((outB - inB + 540) % 360) - 180;
  return turnPhrase(signed);
}

/** One BeaconTurn per beacon, parallel to `beaconAlongFts`. */
export function beaconTurns(
  coords: readonly LonLat[],
  cumFt: readonly number[],
  beaconAlongFts: readonly number[],
  windowFt = TURN_WINDOW_FT,
): BeaconTurn[] {
  return beaconAlongFts.map((a) => turnAtAlongFt(coords, cumFt, a, windowFt));
}

/** Capitalise the first letter for sentence-initial use. */
export function sentence(phrase: string): string {
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

/** Round a distance for speech: nearest 10 ft, never below 10. */
export function roundFt(ft: number): number {
  return Math.max(10, Math.round(ft / 10) * 10);
}
