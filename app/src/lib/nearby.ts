/**
 * Aware-mode surroundings callouts: street crossings and named places near
 * the user's CURRENT POSITION, no planned route required.
 *
 * The route pipeline (crossings.ts / forks.ts) queries Overpass along a
 * polyline at plan time and announces by distance-along-route. Aware mode
 * has neither a polyline nor a plan step, so this module:
 *
 *   1. Fetches features in a radius around the user, refetching only after
 *      they've moved well into fresh territory (Overpass instances are
 *      rate-limited; never poll on a timer).
 *   2. Announces by straight-line proximity + heading-relative direction
 *      ("Street crossing 60 feet ahead on your left"), with per-feature
 *      re-arm distances so a feature speaks once per approach, not once
 *      per GPS fix.
 *
 * Best-effort contract (same as crossings.ts): any fetch failure keeps the
 * previous feature set; callouts are additive safety info, never load-bearing.
 */

import { bearingDeg, haversineFt, type LonLat } from "./beacon.ts";
import { parseBoolTag, parseKind, type CrossingKind } from "./crossings.ts";

export interface NearbyCrossing {
  id: string;
  pos: LonLat;
  kind: CrossingKind;
  audibleSignal: boolean | null;
}

export interface NearbyPoi {
  id: string;
  pos: LonLat;
  name: string;
  category: string;
}

export interface NearbyCallout {
  message: string;
  kind: "crossing" | "poi";
}

const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const DEFAULT_TIMEOUT_MS = 8000;

/** Fetch geometry: features within FETCH_RADIUS_M of the fetch center are
 *  loaded; once the user moves REFETCH_MOVE_M from that center we fetch
 *  again. The overlap (radius > move) means the working set never has a
 *  gap at the frontier the user is walking into. */
const FETCH_RADIUS_M = 220;
const REFETCH_MOVE_M = 120;
const MIN_FETCH_GAP_MS = 45_000;

/** Crossing callouts: warn inside WARN_FT when the crossing is roughly
 *  ahead (within CONE_DEG of heading) or on top of us; re-arm once the
 *  user is REARM_FT away so a second approach warns again. */
const CROSSING_WARN_FT = 70;
const CROSSING_ON_TOP_FT = 30;
const CROSSING_CONE_DEG = 75;
const CROSSING_REARM_FT = 150;
/** One physical crossing is often mapped as node + way. */
const CROSSING_DEDUPE_FT = 26;

/** Place callouts: informational, so quieter — nearest unannounced place
 *  inside ANNOUNCE_FT, at most one per MIN_GAP_MS, re-arm at REARM_FT. */
const POI_ANNOUNCE_FT = 90;
const POI_REARM_FT = 300;
const POI_MIN_GAP_MS = 12_000;

export interface NearbyWatcherOptions {
  overpassUrl?: string;
  timeoutMs?: number;
}

interface OverpassElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

function elementPos(el: OverpassElement): LonLat | null {
  if (el.lat != null && el.lon != null) return [el.lon, el.lat];
  if (el.center) return [el.center.lon, el.center.lat];
  return null;
}

async function overpass(
  url: string,
  query: string,
  timeoutMs: number,
): Promise<OverpassElement[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: query,
      signal: ac.signal,
    });
    if (!res.ok) {
      console.warn(`[nearby] Overpass returned HTTP ${res.status}`);
      return [];
    }
    const data = (await res.json()) as { elements?: OverpassElement[] };
    return data.elements ?? [];
  } catch (e) {
    console.warn(`[nearby] Overpass request failed: ${(e as Error).message}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchNearbyCrossings(
  center: LonLat,
  radiusM: number,
  opts: NearbyWatcherOptions = {},
): Promise<NearbyCrossing[]> {
  const at = `(around:${radiusM},${center[1].toFixed(5)},${center[0].toFixed(5)})`;
  const query = [
    "[out:json][timeout:15];",
    "(",
    `  node["highway"="crossing"]${at};`,
    `  way["footway"="crossing"]${at};`,
    ");",
    "out tags center;",
  ].join("\n");
  const elements = await overpass(
    opts.overpassUrl ?? DEFAULT_OVERPASS_URL,
    query,
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const out: NearbyCrossing[] = [];
  for (const el of elements) {
    const pos = elementPos(el);
    if (!pos) continue;
    const tags = el.tags ?? {};
    // Same node+way dedupe as the route pipeline, by raw distance here.
    if (out.some((c) => haversineFt(c.pos, pos) < CROSSING_DEDUPE_FT)) continue;
    out.push({
      id: `${el.type}/${el.id}`,
      pos,
      kind: parseKind(tags),
      audibleSignal:
        parseBoolTag(tags["audible_signal"]) ??
        parseBoolTag(tags["traffic_signals:sound"]),
    });
  }
  console.info(`[nearby] ${out.length} crossings within ${radiusM} m`);
  return out;
}

export async function fetchNearbyPois(
  center: LonLat,
  radiusM: number,
  opts: NearbyWatcherOptions = {},
): Promise<NearbyPoi[]> {
  const at = `(around:${radiusM},${center[1].toFixed(5)},${center[0].toFixed(5)})`;
  // Named, categorized features a pedestrian would recognize as a "place".
  const keys = ["amenity", "tourism", "leisure", "shop", "historic"];
  const clauses = keys.flatMap((k) => [
    `  node["name"]["${k}"]${at};`,
    `  way["name"]["${k}"]${at};`,
  ]);
  const query = ["[out:json][timeout:15];", "(", ...clauses, ");", "out tags center;"].join("\n");
  const elements = await overpass(
    opts.overpassUrl ?? DEFAULT_OVERPASS_URL,
    query,
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const out: NearbyPoi[] = [];
  const seenNames = new Set<string>();
  for (const el of elements) {
    const pos = elementPos(el);
    const tags = el.tags ?? {};
    const name = tags["name"];
    if (!pos || !name) continue;
    // A complex (museum grounds + building + entrance node) repeats one
    // name; speak each name once per working set.
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    const category = keys.map((k) => tags[k]).find(Boolean) ?? "place";
    out.push({ id: `${el.type}/${el.id}`, pos, name, category });
  }
  console.info(`[nearby] ${out.length} places within ${radiusM} m`);
  return out;
}

/** Heading-relative direction phrase; falls back to bare distance when the
 *  heading is unknown (compass unavailable, phone pocketed without course). */
export function directionPhrase(
  from: LonLat,
  to: LonLat,
  headingDeg: number | null,
): string {
  if (headingDeg == null) return "away";
  let diff = bearingDeg(from, to) - headingDeg;
  diff = ((diff + 540) % 360) - 180;
  const abs = Math.abs(diff);
  if (abs <= 30) return "ahead";
  if (abs <= 75) return diff > 0 ? "ahead on your right" : "ahead on your left";
  if (abs <= 135) return diff > 0 ? "to your right" : "to your left";
  return "behind you";
}

/**
 * Stateful proximity announcer. Call `tick(pos, headingDeg, want)` on each
 * GPS fix; it manages fetching (async, best-effort) and returns the
 * callouts that should be spoken right now.
 */
export class NearbyWatcher {
  private fetchCenter: LonLat | null = null;
  private lastFetchAt = 0;
  private fetching = false;
  private crossings: NearbyCrossing[] = [];
  private pois: NearbyPoi[] = [];
  private announcedCrossings = new Map<string, LonLat>();
  private announcedPois = new Map<string, LonLat>();
  private lastPoiAnnounceAt = 0;

  constructor(private opts: NearbyWatcherOptions = {}) {}

  tick(
    pos: LonLat,
    headingDeg: number | null,
    want: { crossings: boolean; pois: boolean },
  ): NearbyCallout[] {
    if (!want.crossings && !want.pois) return [];
    this.maybeFetch(pos, want);

    // Re-arm features the user has moved away from.
    for (const [id, p] of this.announcedCrossings) {
      if (haversineFt(pos, p) > CROSSING_REARM_FT) this.announcedCrossings.delete(id);
    }
    for (const [id, p] of this.announcedPois) {
      if (haversineFt(pos, p) > POI_REARM_FT) this.announcedPois.delete(id);
    }

    const out: NearbyCallout[] = [];

    if (want.crossings) {
      let best: { c: NearbyCrossing; ft: number } | null = null;
      for (const c of this.crossings) {
        if (this.announcedCrossings.has(c.id)) continue;
        const ft = haversineFt(pos, c.pos);
        if (ft > CROSSING_WARN_FT) continue;
        // Direction filter: warn about what the user is walking toward,
        // not the parallel leg behind them -- unless it's on top of them.
        if (ft > CROSSING_ON_TOP_FT && headingDeg != null) {
          let diff = bearingDeg(pos, c.pos) - headingDeg;
          diff = ((diff + 540) % 360) - 180;
          if (Math.abs(diff) > CROSSING_CONE_DEG) continue;
        }
        if (!best || ft < best.ft) best = { c, ft };
      }
      if (best) {
        this.announcedCrossings.set(best.c.id, best.c.pos);
        const ft = Math.round(best.ft);
        const parts = [
          ft <= CROSSING_ON_TOP_FT
            ? "Street crossing here"
            : `Street crossing ${ft} feet ${directionPhrase(pos, best.c.pos, headingDeg)}`,
        ];
        if (best.c.kind === "signals") parts.push("traffic signal");
        else if (best.c.kind === "unmarked") parts.push("unmarked, exercise caution");
        if (best.c.audibleSignal === true) parts.push("with audible signal");
        out.push({ message: parts.join(", ") + ".", kind: "crossing" });
      }
    }

    if (want.pois && Date.now() - this.lastPoiAnnounceAt >= POI_MIN_GAP_MS) {
      let best: { p: NearbyPoi; ft: number } | null = null;
      for (const p of this.pois) {
        if (this.announcedPois.has(p.id)) continue;
        const ft = haversineFt(pos, p.pos);
        if (ft > POI_ANNOUNCE_FT) continue;
        if (!best || ft < best.ft) best = { p, ft };
      }
      if (best) {
        this.lastPoiAnnounceAt = Date.now();
        this.announcedPois.set(best.p.id, best.p.pos);
        const ft = Math.round(best.ft);
        out.push({
          message: `${best.p.name}, ${ft} feet ${directionPhrase(pos, best.p.pos, headingDeg)}.`,
          kind: "poi",
        });
      }
    }

    return out;
  }

  private maybeFetch(
    pos: LonLat,
    want: { crossings: boolean; pois: boolean },
  ): void {
    if (this.fetching) return;
    const movedFt = this.fetchCenter ? haversineFt(pos, this.fetchCenter) : Infinity;
    if (movedFt < REFETCH_MOVE_M * 3.28084) return;
    if (Date.now() - this.lastFetchAt < MIN_FETCH_GAP_MS) return;
    this.fetching = true;
    const center: LonLat = [pos[0], pos[1]];
    void Promise.all([
      want.crossings
        ? fetchNearbyCrossings(center, FETCH_RADIUS_M, this.opts)
        : Promise.resolve(null),
      want.pois
        ? fetchNearbyPois(center, FETCH_RADIUS_M, this.opts)
        : Promise.resolve(null),
    ])
      .then(([crossings, pois]) => {
        // null = channel not requested this round; keep its previous set.
        if (crossings) this.crossings = crossings;
        if (pois) this.pois = pois;
        this.fetchCenter = center;
        this.lastFetchAt = Date.now();
      })
      .finally(() => {
        this.fetching = false;
      });
  }
}
