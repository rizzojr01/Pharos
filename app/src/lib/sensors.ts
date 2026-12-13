/**
 * GPS + heading fusion for live navigation.
 *
 * Position: Capacitor Geolocation (native CoreLocation / FusedLocationProvider
 * on device, browser Geolocation as PWA fallback). High-accuracy mode is on,
 * which routes through the GNSS chip rather than network/wifi.
 *
 * Heading: blends two sources because neither is reliable on its own:
 *   - Compass -- native CLLocationManager heading events when the
 *     BackgroundLocation plugin runs (they keep flowing with the screen
 *     off, where WebKit's deviceorientation goes silent and froze the
 *     beacon pan/pitch), else webview DeviceOrientation. Works while
 *     standing still, but on iOS the web path requires explicit
 *     permission and on Android the magnetometer is often miscalibrated
 *     indoors / near steel.
 *   - GPS course-over-ground -- robust and absolute, but only meaningful
 *     when the user is actually walking (speed > ~1 m/s).
 *
 * Policy: prefer GPS course when speed >= MOVING_SPEED_MPS, otherwise the
 * latest compass heading, otherwise the last known fused heading.
 *
 * Every emitted fix ALSO carries the latest compass reading and device
 * posture (compassDeg / flat / tiltDeg), course fixes included. The
 * primary headingDeg/source pair above is what glasses mode and the
 * aware-mode readout consume; the pocket policy (lib/headingPolicy.ts)
 * needs the compass alongside the course so a phone HELD IN HAND keeps
 * steering the beacon while walking. Before, a moving fix replaced the
 * compass outright and turning the phone did nothing.
 */

import { Geolocation, type Position } from "@capacitor/geolocation";
import { writable, type Readable } from "svelte/store";

import {
  safeBackgroundLocationAvailable,
  startBackgroundLocation,
  testFixExtras,
  type TestFixExtras,
  type BackgroundWatchHandle,
} from "./backgroundLocation";
import type { LonLat } from "./beacon";

const MOVING_SPEED_MPS = 1.0;
/** While native heading fixes are at most this stale, webview
 *  deviceorientation events are ignored (both read the same
 *  magnetometer; alternating between them just adds jitter). */
const NATIVE_HEADING_FRESH_MS = 3000;

export interface PositionFix {
  position: LonLat;
  accuracyM: number;
  speedMps: number | null;
  courseDeg: number | null;
  timestamp: number;
  /** Test mode only (plan.md T1.4): the native logger's extra fields for
   *  this fix, `seq` matching the gps.jsonl line. Absent when no test log
   *  is open, so production fixes are unchanged. */
  raw?: TestFixExtras;
}

export interface HeadingFix {
  headingDeg: number;
  source: "gps-course" | "compass" | "last";
  timestamp: number;
  /** Compass fixes only: device posture. true = held roughly flat (the
   *  compass measures facing), false = tilted/pocketed (it measures the
   *  phone's lean). Undefined when posture is unknown (web fallback with
   *  no orientation events, or native motion unavailable) — consumers
   *  should keep legacy behavior (trust) in that case. */
  flat?: boolean;
  /** Latest compass reading, present on EVERY fix (course fixes too) once
   *  one has arrived, so the heading policy can prefer a hand-held compass
   *  over the walking course. */
  compassDeg?: number;
  /** Screen-normal tilt from vertical at the compass reading, degrees
   *  (0 = face up, ~40 = held to read, 90 = upright/pocketed). Absent when
   *  posture is unknown. */
  tiltDeg?: number;
}

interface SensorStores {
  position: Readable<PositionFix | null>;
  heading: Readable<HeadingFix | null>;
  errors: Readable<string | null>;
}

interface SensorHandle extends SensorStores {
  stop: () => Promise<void>;
}

/** Screen-normal tilt from vertical (deg) from DeviceOrientation beta
 *  (front-back) and gamma (left-right): cos(tilt) = cos(beta) cos(gamma).
 *  0 = lying face up, 90 = upright, 180 = face down. */
export function tiltFromBetaGamma(betaDeg: number, gammaDeg: number): number {
  const r = Math.PI / 180;
  const c = Math.cos(betaDeg * r) * Math.cos(gammaDeg * r);
  return Math.acos(Math.max(-1, Math.min(1, c))) / r;
}

export async function requestOrientationPermission(): Promise<boolean> {
  // iOS 13+ requires an explicit permission prompt from a user gesture.
  const D = (window as unknown as {
    DeviceOrientationEvent?: typeof DeviceOrientationEvent & {
      requestPermission?: () => Promise<"granted" | "denied">;
    };
  }).DeviceOrientationEvent;
  if (!D) return false;
  if (typeof D.requestPermission === "function") {
    try {
      const result = await D.requestPermission();
      return result === "granted";
    } catch {
      return false;
    }
  }
  return true; // Android / desktop: no permission gate
}

/**
 * Begin watching GPS + heading. Caller MUST first await
 * `requestOrientationPermission()` from a user-gesture handler if they want
 * compass data on iOS.
 */
export async function startSensors(): Promise<SensorHandle> {
  const positionStore = writable<PositionFix | null>(null);
  const headingStore = writable<HeadingFix | null>(null);
  const errorsStore = writable<string | null>(null);

  let lastCompassDeg: number | null = null;
  let lastCompassFlat: boolean | undefined;
  let lastCompassTilt: number | undefined;
  let lastNativeHeadingMs = 0;
  let lastFix: PositionFix | null = null;

  const recomputeHeading = () => {
    const now = Date.now();
    const compass = lastCompassDeg == null ? {} : {
      compassDeg: lastCompassDeg,
      ...(lastCompassFlat !== undefined ? { flat: lastCompassFlat } : {}),
      ...(lastCompassTilt !== undefined ? { tiltDeg: lastCompassTilt } : {}),
    };
    if (lastFix && lastFix.speedMps != null
        && lastFix.speedMps >= MOVING_SPEED_MPS
        && lastFix.courseDeg != null) {
      headingStore.set({
        headingDeg: lastFix.courseDeg,
        source: "gps-course",
        timestamp: now,
        ...compass,
      });
      return;
    }
    if (lastCompassDeg != null) {
      headingStore.set({
        headingDeg: lastCompassDeg,
        source: "compass",
        timestamp: now,
        ...compass,
      });
    }
  };

  // ---- DeviceOrientation listener ---------------------------------------- //
  const orientationListener = (e: DeviceOrientationEvent) => {
    // Native CLLocationManager heading takes precedence while flowing.
    if (Date.now() - lastNativeHeadingMs < NATIVE_HEADING_FRESH_MS) return;
    // Prefer iOS's `webkitCompassHeading` (degrees clockwise from true north).
    const ios = (e as unknown as { webkitCompassHeading?: number })
      .webkitCompassHeading;
    let h: number | null = null;
    if (typeof ios === "number" && !Number.isNaN(ios)) {
      h = ios;
    } else if (typeof e.alpha === "number" && !Number.isNaN(e.alpha)) {
      // Android's `alpha` is degrees counter-clockwise from north in the
      // device frame -- invert and normalize.
      h = (360 - e.alpha) % 360;
    }
    if (h != null) {
      lastCompassDeg = h;
      // Posture from the same event (web path): flat when the device is
      // near-horizontal — same ~28 deg tolerance as the native gate.
      if (typeof e.beta === "number" && typeof e.gamma === "number" &&
          !Number.isNaN(e.beta) && !Number.isNaN(e.gamma)) {
        lastCompassFlat = Math.abs(e.beta) < 30 && Math.abs(e.gamma) < 30;
        lastCompassTilt = tiltFromBetaGamma(e.beta, e.gamma);
      }
      recomputeHeading();
    }
  };
  window.addEventListener(
    "deviceorientationabsolute" as keyof WindowEventMap,
    orientationListener as EventListener,
  );
  window.addEventListener("deviceorientation", orientationListener);

  // ---- Position watcher --------------------------------------------------- //
  // Prefer the native BackgroundLocation plugin: its CLLocationManager
  // keeps delivering fixes (and keeps the whole process alive) with the
  // screen off / app backgrounded, which Capacitor Geolocation's watch
  // does not. Same CoreLocation authorization underneath, so the
  // permission flow below covers both paths.
  let watchId: string | null = null;
  let bgWatch: BackgroundWatchHandle | null = null;
  const ingestFix = (fix: PositionFix) => {
    lastFix = fix;
    positionStore.set(fix);
    recomputeHeading();
  };
  try {
    const perm = await Geolocation.checkPermissions();
    if (perm.location !== "granted") {
      const r = await Geolocation.requestPermissions();
      if (r.location !== "granted") {
        errorsStore.set("Location permission denied");
      }
    }
    if (await safeBackgroundLocationAvailable()) {
      bgWatch = await startBackgroundLocation(
        (fix) => {
          ingestFix({
            position: [fix.longitude, fix.latitude],
            accuracyM: fix.accuracy >= 0 ? fix.accuracy : Number.POSITIVE_INFINITY,
            speedMps: fix.speed ?? null,
            courseDeg: fix.course ?? null,
            timestamp: fix.timestamp,
            ...(fix.seq != null ? { raw: testFixExtras(fix) } : {}),
          });
        },
        (message) => errorsStore.set(message),
        (h) => {
          // Native compass fix: same fusion slot as the web compass, but
          // keeps updating with the screen off / app backgrounded.
          if (h.accuracy != null && h.accuracy < 0) return; // invalid per CoreLocation
          lastCompassDeg = h.headingDeg;
          lastCompassFlat = h.flat; // undefined when native motion is stale
          lastCompassTilt = h.tiltDeg;
          lastNativeHeadingMs = Date.now();
          recomputeHeading();
        },
      );
    }
    if (!bgWatch) {
      watchId = await Geolocation.watchPosition(
        { enableHighAccuracy: true, timeout: 5000, maximumAge: 0 },
        (pos: Position | null, err) => {
          if (err) {
            errorsStore.set(err.message ?? String(err));
            return;
          }
          if (!pos) return;
          ingestFix({
            position: [pos.coords.longitude, pos.coords.latitude],
            accuracyM: pos.coords.accuracy ?? Number.POSITIVE_INFINITY,
            speedMps: pos.coords.speed,
            courseDeg: pos.coords.heading,
            timestamp: pos.timestamp,
          });
        },
      );
    }
  } catch (e) {
    errorsStore.set(`Geolocation start failed: ${(e as Error).message}`);
  }

  const stop = async () => {
    window.removeEventListener(
      "deviceorientationabsolute" as keyof WindowEventMap,
      orientationListener as EventListener,
    );
    window.removeEventListener("deviceorientation", orientationListener);
    if (bgWatch) {
      try { await bgWatch.stop(); } catch { /* ok */ }
      bgWatch = null;
    }
    if (watchId != null) {
      try { await Geolocation.clearWatch({ id: watchId }); } catch { /* ok */ }
      watchId = null;
    }
  };

  return {
    position: { subscribe: positionStore.subscribe },
    heading: { subscribe: headingStore.subscribe },
    errors: { subscribe: errorsStore.subscribe },
    stop,
  };
}
