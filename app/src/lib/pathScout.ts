/**
 * Path Scout: on-device YOLO-seg curb / sidewalk segmentation that fires
 * when the user lifts the phone from flat to vertical (i.e. "look around").
 *
 * Two pieces:
 *   1. A thin wrapper around the iOS `PathScout` Capacitor plugin
 *      (see app/ios/App/App/PathScout.swift) that owns the camera + Core
 *      ML inference + open-path analysis and returns a single guidance
 *      sentence ready to be spoken.
 *   2. A posture detector that watches DeviceOrientationEvent.beta and
 *      fires `onLift` when beta transitions from "flat" (|beta| < ~30°)
 *      to "vertical" (beta > ~60°), and `onLower` on the reverse. The
 *      hysteresis bands + dwell time stop a wobble at the boundary from
 *      retriggering inference every 50 ms.
 *
 * Web / Android safety: the plugin call resolves to `available: false`
 * on anything that isn't iOS-with-the-model-bundled, so callers can
 * unconditionally hide the UI when `isAvailable()` returns false.
 */
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/** Inference engines the native plugin can run the same model through. */
export type PathScoutEngine = "coreml" | "onnx";

export interface EngineAvailability {
  coreml: boolean;
  onnx: boolean;
}

/** Downloadable YOLO26-depth variants (see DepthEstimator.swift). */
export type DepthVariant = "nano" | "small" | "medium" | "large";

export interface DepthAvailability {
  supported: boolean;
  /** LiDAR depth currently riding the shared AR session. */
  lidar: boolean;
  /** Device has a LiDAR scanner (iPhone 12 Pro+ / Pro Max). */
  lidarCapable?: boolean;
  downloaded: Record<DepthVariant, boolean>;
  /** Loaded NN variant, "" when none. */
  variant: DepthVariant | "";
}

export interface PathScoutPlugin {
  isAvailable(): Promise<{
    available: boolean;
    modelPath: string;
    engines?: EngineAvailability;
  }>;
  /** `tickMs` sets the native "scanTick" event cadence for this session. */
  start(opts?: { tickMs?: number }): Promise<void>;
  stop(): Promise<void>;
  scan(opts?: {
    preview?: boolean;
    engine?: PathScoutEngine;
    /** Run NN depth on this scan (guidance scans yes, preview polls no). */
    depth?: boolean;
  }): Promise<ScanResult>;
  // Scene description (SmolVLM2 via MLX) — same plugin, separate model.
  // Wrappers live in lib/sceneDescribe.ts.
  describeAvailability(): Promise<{
    available: boolean;
    downloaded: boolean;
    memoryOK: boolean;
    active?: "smolvlm2" | "fastvlm05b";
    models?: Record<
      "smolvlm2" | "fastvlm05b",
      { downloaded: boolean; memoryOK: boolean; sizeLabel: string }
    >;
  }>;
  downloadDescriberModel(opts?: {
    model: "smolvlm2" | "fastvlm05b";
  }): Promise<{ downloaded: boolean }>;
  setDescriberModel(opts: {
    model: "smolvlm2" | "fastvlm05b";
  }): Promise<{ active: string }>;
  describeScene(): Promise<{
    description: string;
    latencyMs: number;
    model?: "smolvlm2" | "fastvlm05b";
  }>;
  // Metric depth (YOLO26-depth CoreML + LiDAR when available).
  depthAvailability(): Promise<DepthAvailability>;
  downloadDepthModel(opts: { variant: DepthVariant }): Promise<{ done: boolean }>;
  setDepthEnabled(opts: {
    enabled: boolean;
    variant?: DepthVariant;
    /** "lidar" forces scene depth (LiDAR phones); "nn" forces the CoreML
     *  variant and suppresses LiDAR -- the A/B comparison hook. */
    source?: "lidar" | "nn";
  }): Promise<{ enabled: boolean; source?: string; variant?: DepthVariant }>;
  deleteDepthModel(opts: { variant: DepthVariant }): Promise<void>;
  setVolumeTrigger(opts: { enabled: boolean }): Promise<{ enabled: boolean }>;
  pedometerAvailability(): Promise<{ available: boolean }>;
  startPedometer(): Promise<void>;
  stopPedometer(): Promise<void>;
  addListener(
    event: "describerDownloadProgress",
    cb: (data: { progress: number; model?: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "depthDownloadProgress",
    cb: (data: { variant: DepthVariant; progress: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "volumeTrigger",
    cb: (data: Record<string, never>) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "pedometerUpdate",
    cb: (data: { totalM?: number; atMs?: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "scanTick",
    cb: (data: Record<string, never>) => void,
  ): Promise<PluginListenerHandle>;
}

export interface ScanResult {
  /** Ready-to-speak sentence combining curb + path direction guidance. */
  guidance: string;
  /** "left" | "center" | "right" | "unknown" */
  direction: string;
  /** "strong" | "weak" | "none" */
  intensity: string;
  /** 0..1, fraction of frame that is sidewalk. */
  sidewalkArea: number;
  /** 0..1, fraction of frame that is road. */
  roadArea: number;
  /** Curb edge directly in front of the user. */
  curbDownAhead: boolean;
  curbUpAhead: boolean;
  /** Rough feet to the nearest curb edge (null if not in front). */
  curbDownDistFt: number | null;
  curbUpDistFt: number | null;
  /** Curb visible at all (not just in the front fan). */
  curbDownPresent: boolean;
  curbUpPresent: boolean;
  /**
   * Debug-only: base64 JPEG (no data: prefix) of the camera frame with the
   * segmentation masks overlaid. Present only when scan was called with
   * `{ preview: true }`.
   */
  previewJpeg?: string;
  /** Which engine actually ran this scan ("coreml" | "onnx"). */
  engine?: PathScoutEngine;
  /** Wall-clock inference time in milliseconds, for the CoreML/ONNX A/B. */
  latencyMs?: number;
  /** Depth-fused distance to the blocking obstacle (ft), when a depth
   *  source produced a trustworthy estimate for an obstacle phrase. */
  obstacleDistFt?: number | null;
  /** Which depth source served this scan. */
  depthSource?: "lidar" | "nn" | "none";
  /** NN depth inference time (ms); null/absent for lidar/none. */
  depthLatencyMs?: number | null;
  /** Loaded NN depth variant ("nano" | "small" | ""). */
  depthModel?: string;
  /** Ground-conditioned depth detection: nearest solid object breaking
   *  the observed ground surface (semantics-free). */
  depthObstacleDistFt?: number | null;
  depthObstacleDirection?: "left" | "center" | "right" | "";
}

// The Capacitor proxy works fine even when the native side is absent;
// every method call will reject, which we catch in `safeIsAvailable`.
// Exported for lib/sceneDescribe.ts — same native plugin, second model;
// registering the plugin twice would shadow the listener registry.
export const Native = registerPlugin<PathScoutPlugin>("PathScout");

export async function safeIsAvailable(): Promise<boolean> {
  try {
    const r = await Native.isAvailable();
    return !!r.available;
  } catch {
    return false;
  }
}

/**
 * Which engines the native side has bundled. Used to enable/disable the
 * CoreML vs ONNX toggle so we never request an engine that didn't ship.
 * Returns both-false when the plugin is absent (web / Android today).
 */
export async function availableEngines(): Promise<EngineAvailability> {
  try {
    const r = await Native.isAvailable();
    return r.engines ?? { coreml: !!r.available, onnx: false };
  } catch {
    return { coreml: false, onnx: false };
  }
}

export async function startCamera(tickMs?: number): Promise<void> {
  await Native.start(tickMs != null ? { tickMs } : undefined);
}

export async function stopCamera(): Promise<void> {
  try { await Native.stop(); } catch { /* ok */ }
}

/**
 * Native background-safe scan cadence. WebKit freezes setTimeout chains
 * whenever the page is hidden (screen locked / app backgrounded), which
 * silently stopped the scan loop — and with it the obstacle and depth
 * callouts — while the glasses kept streaming. The native side emits
 * "scanTick" events for the lifetime of a camera session; each event
 * wakes the webview the same way background location fixes do, so the
 * caller can keep the loop running with the screen off.
 */
export async function watchScanTick(
  cb: () => void,
): Promise<PluginListenerHandle | null> {
  try {
    return await Native.addListener("scanTick", () => cb());
  } catch {
    return null; // web / Android: plugin absent
  }
}

export async function scan(
  opts?: { preview?: boolean; engine?: PathScoutEngine; depth?: boolean },
): Promise<ScanResult | null> {
  try {
    return await Native.scan(opts);
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// Event-driven guidance announcements                                         //
// --------------------------------------------------------------------------- //

/** Distance buckets for announcement decisions: re-announce only when a
 *  hazard's bucket DROPS (it is approaching), never on jitter inside a
 *  bucket. */
export function distBucket(ft: number | null | undefined): number {
  if (ft == null) return 9;
  if (ft < 5) return 0;
  if (ft < 10) return 1;
  if (ft < 20) return 2;
  if (ft < 30) return 3;
  return 4;
}

/** Structured guidance state derived from ScanResult fields (never from
 *  the sentence text). Two states that differ here are "worth hearing
 *  about"; equal states are steady-state silence. */
export interface GuidanceState {
  /** Coarse category of the frame. */
  category:
    | "clear"        // center/strong
    | "narrow"       // center/weak
    | "obstacle"     // left|right weak (move-around guidance)
    | "turn"         // left|right strong (sidewalk continues to a side)
    | "road"         // on-road warning
    | "lost"         // no path / unclear
    | "none";
  direction: string;
  curbUp: boolean;
  curbDown: boolean;
  curbBucket: number;
  obstacleBucket: number;
  depthObstacleDirection: string;
  depthObstacleBucket: number;
}

export function deriveGuidanceState(r: ScanResult): GuidanceState {
  let category: GuidanceState["category"];
  if (r.sidewalkArea < 0.02 && r.roadArea < 0.02 && !r.curbDownAhead && !r.curbUpAhead) {
    category = "lost";
  } else if (r.intensity === "strong") {
    category = r.direction === "center" ? "clear" : "turn";
  } else if (r.intensity === "weak") {
    category = r.direction === "center" ? "narrow" : "obstacle";
  } else if (r.roadArea > 0.3) {
    category = "road";
  } else {
    category = "lost";
  }
  return {
    category,
    direction: r.direction,
    curbUp: r.curbUpAhead,
    curbDown: r.curbDownAhead,
    curbBucket: distBucket(r.curbUpAhead ? r.curbUpDistFt : r.curbDownDistFt),
    obstacleBucket: distBucket(r.obstacleDistFt),
    depthObstacleDirection: r.depthObstacleDirection ?? "",
    depthObstacleBucket: distBucket(r.depthObstacleDistFt),
  };
}

/**
 * The app-wide announcement policy: scanning is continuous, speech is
 * event-driven. Speak on category transitions (clear->obstacle, curb
 * appears, obstacle clears -> "Path is clear" ONCE), on approach (a
 * hazard's distance bucket drops), or on direction changes. Unchanged
 * states are silent so beacon audio and crossing warnings own the
 * channel. Curbs appearing is always announced (safety floor).
 */
export function shouldAnnounceGuidance(
  prev: GuidanceState | null,
  next: GuidanceState,
): boolean {
  if (!prev) return true;
  if (next.category !== prev.category) return true;
  // Curb appearance/side change always speaks; disappearance stays quiet
  // (the walker stepped it -- narrating the past is noise).
  if ((next.curbUp && !prev.curbUp) || (next.curbDown && !prev.curbDown)) return true;
  if ((next.curbUp || next.curbDown) && next.curbBucket < prev.curbBucket) return true;
  if (next.direction !== prev.direction) return true;
  // Approaching hazards re-announce per bucket drop.
  if (next.category === "obstacle" || next.category === "narrow") {
    if (next.obstacleBucket < prev.obstacleBucket) return true;
  }
  if (next.depthObstacleDirection &&
      (next.depthObstacleDirection !== prev.depthObstacleDirection ||
       next.depthObstacleBucket < prev.depthObstacleBucket)) {
    return true;
  }
  return false;
}

// --------------------------------------------------------------------------- //
// Obstacle sonification (the "sound" guidance variants)                       //
// --------------------------------------------------------------------------- //

/** Camera-frame thirds -> relative azimuth. The scan camera runs portrait
 *  VGA (~50 deg horizontal FOV), so the left/right third centres sit
 *  roughly 25 deg off the camera axis. */
export const OBSTACLE_OFFSET_DEG = 25;

export function obstacleDirectionToOffsetDeg(direction: string): number {
  if (direction === "left") return -OBSTACLE_OFFSET_DEG;
  if (direction === "right") return OBSTACLE_OFFSET_DEG;
  return 0;
}

export interface ObstacleSignal {
  distFt: number;
  /** Azimuth relative to the camera axis (deg; negative = left). */
  offsetDeg: number;
}

/** The single obstacle worth sonifying from a scan, or null. Prefers the
 *  ground-conditioned depth detection (it carries a direction); the
 *  segmentation-phrase obstacle distance is a centre-corridor fallback. */
export function obstacleFromScan(r: ScanResult): ObstacleSignal | null {
  if (r.depthObstacleDistFt != null) {
    return {
      distFt: r.depthObstacleDistFt,
      offsetDeg: obstacleDirectionToOffsetDeg(r.depthObstacleDirection ?? ""),
    };
  }
  if (r.obstacleDistFt != null) {
    return { distFt: r.obstacleDistFt, offsetDeg: 0 };
  }
  return null;
}

/** States that must stay SPOKEN even when the sound variants own the
 *  obstacle channel: curbs (step hazard), being on the road, and losing
 *  the path entirely — semantics a buzz cannot carry. Everything else
 *  (clear/narrow/obstacle/turn) is absorbed by the spatial audio. */
export function safetyCriticalGuidance(s: GuidanceState): boolean {
  return s.curbUp || s.curbDown || s.category === "road" || s.category === "lost";
}

// --------------------------------------------------------------------------- //
// Depth (YOLO26-depth + LiDAR)                                                //
// --------------------------------------------------------------------------- //

export async function safeDepthAvailability(): Promise<DepthAvailability> {
  try {
    return await Native.depthAvailability();
  } catch {
    return {
      supported: false,
      lidar: false,
      downloaded: { nano: false, small: false, medium: false, large: false },
      variant: "",
    };
  }
}

export async function downloadDepthModel(
  variant: DepthVariant,
  onProgress?: (fraction: number) => void,
): Promise<boolean> {
  let handle: PluginListenerHandle | null = null;
  try {
    if (onProgress) {
      handle = await Native.addListener("depthDownloadProgress", (d) => {
        if (d.variant === variant) onProgress(d.progress);
      });
    }
    await Native.downloadDepthModel({ variant });
    return true;
  } catch {
    return false;
  } finally {
    await handle?.remove();
  }
}

/** Arm/disarm the hardware volume-button describe gesture (pocketed
 *  phone). Best-effort: web/Android resolve false and callers skip it. */
export async function setVolumeTrigger(enabled: boolean): Promise<boolean> {
  try {
    const r = await Native.setVolumeTrigger({ enabled });
    return r.enabled === enabled;
  } catch {
    return false;
  }
}

export async function watchVolumeTrigger(
  cb: () => void,
): Promise<PluginListenerHandle | null> {
  try {
    return await Native.addListener("volumeTrigger", () => cb());
  } catch {
    return null;
  }
}

export async function setDepthEnabled(
  enabled: boolean,
  variant?: DepthVariant,
  source?: "lidar" | "nn",
): Promise<boolean> {
  try {
    const r = await Native.setDepthEnabled({ enabled, variant, source });
    return r.enabled === enabled;
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------- //
// Posture detector: flat <-> vertical transition watcher                     //
// --------------------------------------------------------------------------- //

export interface PostureWatcherOptions {
  /** Fired when the user lifts the phone from flat to vertical. */
  onLift: () => void;
  /** Fired when the phone returns to flat. */
  onLower: () => void;
  /** Optional: angles (in degrees). Defaults are tuned for held-portrait. */
  flatMaxBetaDeg?: number;     // |beta| below this == flat (default 30)
  verticalMinBetaDeg?: number; // beta above this == vertical (default 60)
  dwellMs?: number;            // must hold the new state this long (default 250)
}

export interface PostureWatcher {
  stop: () => void;
}

type Posture = "flat" | "vertical" | "between";

/**
 * Returns a watcher that calls `onLift` exactly once each time the
 * phone goes from a sustained flat orientation to a sustained vertical
 * one, and `onLower` for the reverse. Caller is responsible for awaiting
 * `requestOrientationPermission()` first on iOS.
 */
export function watchPosture(opts: PostureWatcherOptions): PostureWatcher {
  const flatMax = opts.flatMaxBetaDeg ?? 35;
  const vertMin = opts.verticalMinBetaDeg ?? 50;
  const dwell = opts.dwellMs ?? 200;

  let lastReported: Posture = "between";
  let pendingPosture: Posture = "between";
  let pendingSince = 0;

  const onOrient = (e: DeviceOrientationEvent) => {
    const beta = e.beta;
    if (beta == null || Number.isNaN(beta)) return;

    let current: Posture;
    if (Math.abs(beta) < flatMax) current = "flat";
    else if (beta > vertMin) current = "vertical";
    else current = "between";

    const now = Date.now();
    if (current !== pendingPosture) {
      pendingPosture = current;
      pendingSince = now;
      return;
    }
    // Same as before -- only commit after dwell.
    if (now - pendingSince < dwell) return;
    if (pendingPosture === lastReported) return;

    const prev = lastReported;
    lastReported = pendingPosture;
    // Fire on *reaching* a terminal band, not on an adjacent flat<->vertical
    // pair. A natural, slow lift dwells in the "between" band (30-60 deg) long
    // enough to commit it, so a strict flat->vertical check would miss the
    // lift entirely and only a fast flick would ever trigger. Treating
    // "between" as a neutral pass-through fixes that: any move into "vertical"
    // is a lift, any move into "flat" is a lower. Re-entry while already
    // active is harmless -- onPathScoutLift/Lower guard on pathScoutActive.
    if (pendingPosture === "vertical" && prev !== "vertical") opts.onLift();
    else if (pendingPosture === "flat" && prev !== "flat") opts.onLower();
  };

  window.addEventListener("deviceorientation", onOrient);
  window.addEventListener(
    "deviceorientationabsolute" as keyof WindowEventMap,
    onOrient as EventListener,
  );

  return {
    stop: () => {
      window.removeEventListener("deviceorientation", onOrient);
      window.removeEventListener(
        "deviceorientationabsolute" as keyof WindowEventMap,
        onOrient as EventListener,
      );
    },
  };
}
