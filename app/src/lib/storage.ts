/**
 * Tiny IndexedDB-backed cache for the *current* trip.
 *
 * MVP scope: one trip slot, key = "current". Save the route + beacons +
 * tune output after planning so the live nav loop continues working even
 * if the network drops mid-walk.
 *
 * Falls back to localStorage on platforms without IDB (very rare today;
 * only really matters for SSR / unit tests).
 */

import type { BeaconKind, LonLat } from "./beacon";
import type { TuneResult } from "./beacon";
import type { Profile, RouteResult } from "./routing";
import type { CrossingWaypoint } from "./crossings";
import type { ForkWaypoint } from "./forks";
import type { HazardWaypoint } from "./hazards";
import type { SurfaceSegment } from "./surface";

export interface Trip {
  savedAt: number;
  start: LonLat;
  end: LonLat;
  startLabel?: string;
  endLabel?: string;
  /** Ordered intermediate waypoints the route was requested through
   *  (natural-language loop/via plans). Absent on plain start->end trips;
   *  route.coords always carries the full resulting polyline either way. */
  waypoints?: LonLat[];
  /** Speakable name per waypoint, parallel to `waypoints`. null marks a
   *  geometric via (loop perimeter point, synthetic loop corner) that is
   *  never announced; named stops are announced on arrival. Absent on
   *  legacy trips (treat as all null). */
  waypointLabels?: (string | null)[];
  /** True when the trip was planned as a loop (end == start). */
  roundtrip?: boolean;
  /** Routing profile the route was fetched with; re-routing reuses it.
   *  Absent on legacy trips (treat as "pedestrian"). */
  profile?: Profile;
  /** Beacon placement resample step the tune ran with; re-routing reuses
   *  it. Absent on legacy trips (treat as 20). */
  stepFt?: number;
  /** Number of times this trip has been re-routed mid-walk (0/absent for
   *  the originally planned route). */
  rerouteCount?: number;
  /** Test mode only (T1.9): the plan file this trip was built from,
   *  `_plans/<planId>.json` under PharosTestLogs. */
  planRef?: string;
  /** Open-ended walk: the length the loop was aimed at. */
  targetLengthFt?: number;
  /** The natural-language utterance this plan came from, kept so "Log
   *  route" can pair the generated route with the words that produced it
   *  for offline mapping-accuracy evaluation. Absent on manual plans. */
  nlUtterance?: string;
  /** Name of the pregenerated route (gh-pages comparison segment) this
   *  trip was planned from. Absent on normally planned trips. */
  presetName?: string;
  driftBudgetFt: number;
  route: RouteResult;
  tune: TuneResult;
  /** OSM-sourced street crossings projected onto the route. May be empty
   *  if Overpass was unavailable or the route had none nearby. */
  crossings?: CrossingWaypoint[];
  /** OSM-sourced per-segment surface labels (paved/unpaved/unknown). May be
   *  empty if Overpass was unavailable. */
  surface?: SurfaceSegment[];
  /** OSM-sourced walkway forks (decision points) projected onto the route.
   *  Empty/absent when Overpass was unavailable at plan time. */
  forks?: ForkWaypoint[];
  /** OSM-mapped construction / closed segments projected onto the route.
   *  Empty/absent when Overpass was unavailable or none were nearby. */
  hazards?: HazardWaypoint[];
  /** Per-beacon role, parallel to tune.result.beacons: "crossing" beacons
   *  sit at street crossings, render amber, and speak a safety clause.
   *  Absent on legacy trips (treat as all "normal"). */
  beaconKinds?: BeaconKind[];
}

const DB_NAME = "pharos";
const DB_VERSION = 1;
const STORE = "trips";
const CURRENT_KEY = "current";
const LS_KEY = "pharos.trip.current";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB not available"));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function saveCurrentTrip(trip: Trip): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(trip, CURRENT_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LS_KEY, JSON.stringify(trip));
    }
  }
}

export async function loadCurrentTrip(): Promise<Trip | null> {
  try {
    const db = await openDb();
    return await new Promise<Trip | null>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(CURRENT_KEY);
      req.onsuccess = () => resolve((req.result as Trip | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LS_KEY);
    return raw ? (JSON.parse(raw) as Trip) : null;
  }
}

export async function clearCurrentTrip(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(CURRENT_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    if (typeof localStorage !== "undefined") localStorage.removeItem(LS_KEY);
  }
}
