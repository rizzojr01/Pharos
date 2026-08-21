/**
 * Meta smart-glasses wrappers (Wearables Device Access Toolkit).
 *
 * The native `MetaGlasses` plugin (GlassesFrameSource.swift) owns the DAT
 * session and streams the glasses camera into the shared frame path that
 * OpenPath / depth / the describer already consume. Audio needs no code:
 * the glasses are a standard Bluetooth headset, so TTS and beacon tones
 * follow the system route once paired.
 *
 * Same degrade-gracefully contract as the other plugin wrappers: on web,
 * Android, or builds compiled without the (developer-preview) Meta SDK,
 * every probe resolves to unsupported and callers hide the UI.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

import type { HeadingFix } from "./sensors";

export type GlassesState =
  | "idle"
  | "needsRegistration"
  | "permissionDenied"
  | "connecting"
  | "connected"
  | "waitingForDevice"
  | "streaming"
  | "paused"
  | "reconnecting"
  | "disconnected"
  | "stopped"
  | "error"
  | "mockPaired";

export interface GlassesAvailability {
  supported: boolean;
  registered?: boolean;
  permission?: string;
  state?: GlassesState;
}

export interface MetaGlassesPlugin {
  glassesAvailability(): Promise<GlassesAvailability>;
  startRegistration(): Promise<void>;
  connect(opts?: { mock?: boolean; mockVideoPath?: string }): Promise<void>;
  disconnect(): Promise<void>;
  setGlassesMode(opts: { enabled: boolean }): Promise<{ enabled: boolean }>;
  reregister(): Promise<{ registered: boolean }>;
  addListener(
    event: "glassesStatus",
    cb: (data: {
      state: GlassesState;
      detail?: string;
      /** Speakable cause of the last stream drop (thermal, battery,
       *  transport...) riding along on "reconnecting" events. */
      reason?: string;
    }) => void,
  ): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<MetaGlassesPlugin>("MetaGlasses");

export async function safeGlassesAvailability(): Promise<GlassesAvailability> {
  try {
    return await Native.glassesAvailability();
  } catch {
    return { supported: false };
  }
}

export async function startGlassesRegistration(): Promise<boolean> {
  try {
    await Native.startRegistration();
    return true;
  } catch {
    return false;
  }
}

export async function connectGlasses(opts?: {
  mock?: boolean;
  mockVideoPath?: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    await Native.connect(opts);
    return { ok: true };
  } catch (e) {
    // The native reject message is written to be speakable ("Glasses are
    // not registered with this app yet.") -- surface it, never swallow.
    const msg = e instanceof Error && e.message ? e.message : undefined;
    return { ok: false, error: msg };
  }
}

export async function disconnectGlasses(): Promise<void> {
  try { await Native.disconnect(); } catch { /* ok */ }
}

export async function setGlassesMode(enabled: boolean): Promise<boolean> {
  try {
    const r = await Native.setGlassesMode({ enabled });
    return r.enabled === enabled;
  } catch {
    return false;
  }
}

/** Full Meta AI re-link: unregister this app, run the approval flow
 *  again, ready for a fresh connect. For wedged states. */
export async function reregisterGlasses(): Promise<{ ok: boolean; error?: string }> {
  try {
    await Native.reregister();
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : undefined;
    return { ok: false, error: msg };
  }
}

export async function watchGlassesStatus(
  cb: (data: { state: GlassesState; detail?: string; reason?: string }) => void,
): Promise<PluginListenerHandle | null> {
  try {
    return await Native.addListener("glassesStatus", cb);
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// Heading policy for glasses mode (phone pocketed)                            //
// --------------------------------------------------------------------------- //

/** A course fix older than this no longer says anything about where the
 *  walker faces now. */
export const GLASSES_COURSE_MAX_AGE_MS = 8_000;

/**
 * Heading selection while the phone is pocketed (glasses mode). Prefer a
 * recent GPS-course heading (direction of travel); with the course stale
 * (stationary/slow), fall back to the COMPASS rather than freezing.
 *
 * The old policy rejected compass fixes outright ("the phone's
 * orientation is body-random in a pocket") and held the last course
 * forever — which froze the beacon pan/pitch at the last walking
 * direction the moment the user stopped, with turning in place producing
 * NO audio change at all. A pocketed phone still rotates WITH the body,
 * so the compass tracks turns (possibly with a fixed pocket-orientation
 * offset); a responsive-if-offset beacon beats a frozen one, and the
 * offset self-corrects as soon as the user walks (course resumes).
 * Pure and unit-tested.
 */
export function chooseHeadingGlasses(
  incoming: HeadingFix,
  lastCourse: { headingDeg: number; atMs: number } | null,
  lastAccepted: number | null,
  nowMs: number,
): { headingDeg: number; source: HeadingFix["source"] } | null {
  if (incoming.source === "gps-course") {
    return { headingDeg: incoming.headingDeg, source: "gps-course" };
  }
  // Just stopped walking: replay the recent course briefly — it is more
  // trustworthy than an unproven pocket-compass offset.
  if (lastCourse && nowMs - lastCourse.atMs <= GLASSES_COURSE_MAX_AGE_MS) {
    return { headingDeg: lastCourse.headingDeg, source: "gps-course" };
  }
  // Course stale: live compass (native CLHeading keeps these flowing
  // even with the screen off) so turning in place stays audible.
  if (incoming.source === "compass") {
    return { headingDeg: incoming.headingDeg, source: "compass" };
  }
  if (lastAccepted != null) {
    return { headingDeg: lastAccepted, source: "last" };
  }
  return null; // nothing trustworthy yet: caller skips this heading tick
}
