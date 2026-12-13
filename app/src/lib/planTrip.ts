/**
 * Route -> Trip builder shared by the Plan screen and mid-walk re-routing.
 *
 * One place owns the pipeline: fetch (or accept) a route polyline, run the
 * best-effort OSM enrichments in parallel (forks, crossings, surface,
 * hazards), place beacons corner-first under the drift budget with the
 * mandatory anchors, classify crossing beacons, and assemble the Trip the
 * Navigate screen consumes. Re-routing from the field reuses it with the
 * user's position as the start and the remaining stops as vias.
 *
 * Test mode (plan.md T1.9): when network capture is on, each built trip also
 * gets a plan file, PharosTestLogs/_plans/<planId>.json: the inputs, the
 * built trip, and the server exchanges behind it (ids into the _net/ day
 * files: everything since the previous plan except the mid-walk nearby
 * watcher). The trip's `planRef` names the file; the session `meta` and
 * each `reroute` event copy it.
 */

import {
  classifyBeacons,
  CORNER_ANCHOR_DEG,
  haversineFt,
  polylineLengthFt,
  tuneDP,
  TURN_GAIN,
  type LonLat,
} from "./beacon.ts";
import { fetchCrossings } from "./crossings.ts";
import { fetchForks } from "./forks.ts";
import { fetchHazards } from "./hazards.ts";
import { fetchRoute, type Profile, type RouteResult } from "./routing.ts";
import type { Trip } from "./storage.ts";
import { fetchSurfaces } from "./surface.ts";
import { activeNetCapture, PLANS_DIR, planId } from "./netLog.ts";
import { routeName, slugify } from "./testLog.ts";

/** Start and destination this close together with no waypoints cannot be
 *  routed (the router returns a zero-length route, which places no usable
 *  beacons). */
export const SAME_SPOT_FT = 100;

export interface BuildTripInput {
  start: { pos: LonLat; label?: string };
  end: { pos: LonLat; label?: string };
  vias?: readonly LonLat[];
  viaLabels?: readonly (string | null)[];
  roundtrip?: boolean;
  nlUtterance?: string;
  presetName?: string;
  profile: Profile;
  driftFt: number;
  stepFt: number;
  /** Exact polyline to use instead of calling the routing backend
   *  (pregenerated comparison segments; a loop already routed while
   *  refining its length). */
  route?: RouteResult;
  targetLengthFt?: number;
  rerouteCount?: number;
}

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

export async function buildTrip(input: BuildTripInput): Promise<Trip> {
  const trip = await buildTripInner(input);
  const net = activeNetCapture();
  if (net) {
    // Test mode only; the file is written in the background.
    const id = planId(trip.savedAt, slugify(routeName(trip)));
    trip.planRef = `_plans/${id}.json`;
    const builtAt = Date.now();
    const snapshot = JSON.stringify(trip);
    void (async () => {
      // Exchanges whose bodies are still being read land first.
      await net.settled();
      const body = `{"planId":${JSON.stringify(id)},"t":${trip.savedAt},` +
        `"input":${JSON.stringify({ ...input, route: input.route ? "given (see trip.route)" : undefined })},` +
        `"net":${JSON.stringify(net.takePlanNet(builtAt))},"trip":${snapshot}}`;
      await net.writeFile(`${PLANS_DIR}/${id}.json`, PLANS_DIR, body);
    })();
  }
  return trip;
}

async function buildTripInner(input: BuildTripInput): Promise<Trip> {
  const vias = input.vias ?? [];
  if (
    !input.route &&
    vias.length === 0 &&
    haversineFt(input.start.pos, input.end.pos) < SAME_SPOT_FT
  ) {
    throw new PlanError(
      "Start and destination are the same spot. Describe a loop, like " +
        "\"around the Great Lawn and back\", or pick a different destination.",
    );
  }
  const route =
    input.route ??
    (await fetchRoute(input.start.pos, input.end.pos, input.profile, vias));
  if (polylineLengthFt(route.coords) < SAME_SPOT_FT) {
    throw new PlanError(
      "The route came back empty: start and destination resolve to the same spot. " +
        "Describe a loop or pick a different destination.",
    );
  }
  // OSM Overpass queries run in parallel and are best-effort: crossings,
  // surfaces, walkway forks and hazards never block routing (failure -> []).
  const [forks, crossings, surface, hazards] = await Promise.all([
    fetchForks(route.coords).catch(() => []),
    fetchCrossings(route.coords).catch(() => []),
    fetchSurfaces(route.coords).catch(() => []),
    fetchHazards(route.coords).catch(() => []),
  ]);
  // Corner-first (DP) placement: anchors beacons at the sharpest turns
  // first and needs fewer beacons than the greedy walk at the same drift
  // budget. Sharp-turn apexes (>= CORNER_ANCHOR_DEG), walkway forks, AND
  // street crossings are MANDATORY beacons regardless of drift budget.
  const tune = tuneDP(route.coords, input.driftFt, {
    stepFt: input.stepFt,
    turnGain: TURN_GAIN,
    cornerThresholdDeg: CORNER_ANCHOR_DEG,
    anchorsAlongFt: [
      ...forks.map((f) => f.distanceAlongRouteFt),
      ...crossings.map((c) => c.distanceAlongRouteFt),
    ],
  });
  const beaconKinds = classifyBeacons(
    tune.result.indices,
    input.stepFt,
    crossings.map((c) => c.distanceAlongRouteFt),
  );
  const labels = input.viaLabels ?? [];
  return {
    savedAt: Date.now(),
    start: input.start.pos,
    end: input.end.pos,
    startLabel: input.start.label,
    endLabel: input.end.label,
    ...(vias.length ? { waypoints: [...vias] } : {}),
    ...(vias.length && labels.some((l) => l != null)
      ? { waypointLabels: vias.map((_, i) => labels[i] ?? null) }
      : {}),
    ...(input.roundtrip ? { roundtrip: true } : {}),
    ...(input.nlUtterance ? { nlUtterance: input.nlUtterance } : {}),
    ...(input.presetName ? { presetName: input.presetName } : {}),
    ...(input.targetLengthFt ? { targetLengthFt: input.targetLengthFt } : {}),
    ...(input.rerouteCount ? { rerouteCount: input.rerouteCount } : {}),
    profile: input.profile,
    stepFt: input.stepFt,
    driftBudgetFt: input.driftFt,
    route,
    tune,
    beaconKinds,
    crossings,
    surface,
    forks,
    hazards,
  };
}

/** One-line spoken/visible summary of a built trip. */
export function summarizeTrip(trip: Trip): string {
  const lengthFt = polylineLengthFt(trip.route.coords);
  const n = (k: number, one: string, many: string) => (k === 1 ? `1 ${one}` : `${k} ${many}`);
  const parts = [
    `${trip.tune.beaconCount} beacons over ${Math.round(lengthFt).toLocaleString()} ft.`,
    `Worst drift ${trip.tune.driftFt.toFixed(1)} ft.`,
    `${n(trip.crossings?.length ?? 0, "street crossing", "street crossings")}.`,
    `${n(trip.forks?.length ?? 0, "path junction", "path junctions")}.`,
  ];
  const hz = trip.hazards?.length ?? 0;
  if (hz) parts.push(`${n(hz, "mapped construction or closure", "mapped construction or closures")} on the route.`);
  return parts.join(" ");
}
