/**
 * Scene description wrappers: SmolVLM2-500M on-device via the PathScout
 * native plugin (see app/ios/App/App/SceneDescriber.swift).
 *
 * Same degrade-gracefully contract as pathScout.ts: on web/Android or when
 * the plugin is absent, every probe resolves to unavailable and callers
 * hide the UI. The ~600 MB model is downloaded on demand (never bundled);
 * progress streams via the `describerDownloadProgress` listener event.
 */

import { Native } from "./pathScout";

export interface DescribeAvailability {
  available: boolean;
  downloaded: boolean;
  memoryOK: boolean;
}

export async function safeDescribeAvailability(): Promise<DescribeAvailability> {
  try {
    return await Native.describeAvailability();
  } catch {
    return { available: false, downloaded: false, memoryOK: false };
  }
}

/** Throttle raw 0..1 progress into coarse spoken steps (every `stepPct`).
 *  Pure and exported for tests: returns the percentage to announce, or
 *  null when the change since `lastAnnounced` is below the step. */
export function progressStep(
  frac: number,
  lastAnnounced: number,
  stepPct = 10,
): number | null {
  const pct = Math.floor(frac * 100);
  if (pct >= 100) return lastAnnounced >= 100 ? null : 100;
  return pct >= lastAnnounced + stepPct ? pct - (pct % stepPct) : null;
}

/** Download (or resume) the model. Resolves false on any failure. */
export async function downloadModel(
  onProgress: (frac: number) => void,
): Promise<boolean> {
  let handle: { remove: () => Promise<void> } | null = null;
  try {
    handle = await Native.addListener("describerDownloadProgress", (d) =>
      onProgress(d.progress),
    );
    await Native.downloadDescriberModel();
    return true;
  } catch {
    return false;
  } finally {
    void handle?.remove();
  }
}

export interface DescribeResult {
  description: string;
  latencyMs: number;
}

/** One scene description from the current camera frame. Null on failure;
 *  `spokenError` carries the native error message (they are written to be
 *  speakable: "not enough memory", "phone is too warm", ...). */
export async function describeScene(): Promise<
  | { ok: true; result: DescribeResult }
  | { ok: false; spokenError: string }
> {
  try {
    return { ok: true, result: await Native.describeScene() };
  } catch (e) {
    const msg =
      e instanceof Error && e.message
        ? e.message
        : "Could not describe the scene. Try again.";
    return { ok: false, spokenError: msg };
  }
}
