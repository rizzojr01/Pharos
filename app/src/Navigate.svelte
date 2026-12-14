<script lang="ts">
  import { onDestroy } from "svelte";

  import { ArrivalConfirmer, INNER_ALONG_FT } from "./lib/arrival";
  import {
    bearingDeg,
    haversineFt,
    polylineLengthFt,
    type LonLat,
  } from "./lib/beacon";
  import type { HazardWaypoint } from "./lib/hazards";
  import { buildTrip, PlanError } from "./lib/planTrip";
  import { beaconTurns, roundFt, sentence } from "./lib/turns";
  import {
    AudioEngine,
    debugAudioRoute,
    debugBeaconState,
    isBandSound,
    type AlignStyle,
    type AudioMode,
    type BeaconSound,
    type PanMode,
  } from "./lib/audio";
  import {
    requestOrientationPermission,
    startSensors,
    type HeadingFix,
    type PositionFix,
  } from "./lib/sensors";
  import {
    acquireWakeLock,
    alignedHaptic,
    announce,
    arrivalHaptic,
    crossingHaptic,
    finalHaptic,
    isSpeechActiveNow,
    isSpeechEnabled,
    obstacleHaptic,
    releaseWakeLock,
    setAnnounceTap,
    setSpeechEnabled,
    tickHaptic,
    waitForSpeechEnd,
  } from "./lib/a11y";
  import {
    AVG_N_CHOICES,
    CARRY_POSITIONS,
    getCarry,
    getMotion,
    getTestSettings,
    setAvgN,
    setCarry,
    setMotion,
    setShadow,
    setStrategy,
    type AvgN,
    isTestMode,
    setTestMode,
    testModeStore,
    type CarryPosition,
  } from "./lib/testMode";
  import { activeNetCapture, netSummary, shareExtras } from "./lib/netLog";
  import {
    SNAP_MAX_OFFROUTE_FT,
    snapBlendPos,
    STRATEGIES,
    STRATEGY_LABELS,
    STRATEGY_ORDER,
    type GpsStrategy,
    type StrategyCtx,
    type StrategyId,
  } from "./lib/gpsStrategy";
  import { ShadowArrivalTracker } from "./lib/shadowArrival";
  import { safeShareSession, type ShareSessionResult } from "./lib/backgroundLocation";
  import { writeSessionExports } from "./lib/testLogExportFiles";
  import {
    buildTruthRecord,
    MARK_UNDO_MS,
    TestSession,
    type EventContext,
    type FixSource,
  } from "./lib/testLog";
  import {
    classifyBeacons,
    CORNER_ANCHOR_DEG,
    tuneDP,
    TURN_GAIN,
  } from "./lib/beacon";
  import {
    beaconAlongsFt,
    cumulativePolylineLengthsFt,
    pointAtAlongFt,
    projectPointOntoPolylineFt,
    type CrossingWaypoint,
  } from "./lib/crossings";
  import {
    safeIsAvailable as pathScoutIsAvailable,
    availableEngines as pathScoutEngines,
    scan as pathScoutScan,
    composeSafetySpeech,
    deriveGuidanceState,
    distBucket,
    obstacleFromScan,
    safetyCriticalGuidance,
    shouldAnnounceGuidance,
    type GuidanceState,
    startCamera as pathScoutStartCamera,
    stopCamera as pathScoutStopCamera,
    watchPosture,
    watchScanTick,
    safeDepthAvailability,
    downloadDepthModel,
    setDepthEnabled,
    setVolumeTrigger,
    watchVolumeTrigger,
    type DepthAvailability,
    type DepthVariant,
    type PostureWatcher,
    type PathScoutEngine,
  } from "./lib/pathScout";
  import {
    fuseAlongRoute,
    initialStepsState,
    safePedometerAvailability,
    startPedometer,
    stopPedometer,
    watchPedometer,
    type GpsProj,
    type StepsFusionState,
  } from "./lib/pedometer";
  import {
    describeScene,
    downloadModel,
    progressStep,
    safeDescribeAvailability,
    setDescriberModel,
    type DescribeAvailability,
    type DescriberModelId,
  } from "./lib/sceneDescribe";
  import {
    chooseHeadingGlasses,
    connectGlasses,
    reregisterGlasses,
    safeGlassesAvailability,
    setGlassesMode,
    startGlassesRegistration,
    watchGlassesStatus,
    type GlassesAvailability,
    type GlassesState,
  } from "./lib/metaGlasses";
  import {
    choosePosition,
    chooseHeading,
    safeGeoFixAvailable,
    startGeoFix,
    stopGeoFix,
    type VpsFix,
  } from "./lib/geoFix";
  import {
    choosePocketHeading,
    HEAD_YAW_MAX_AGE_MS,
    HEADING_DIM_GAIN,
  } from "./lib/headingPolicy";
  import {
    HeadYawCalibrator,
    startHeadTracking,
    type HeadTrackingHandle,
  } from "./lib/headTracking";
  import { NearbyWatcher } from "./lib/nearby";
  import type { PluginListenerHandle } from "@capacitor/core";
  import { logTrip } from "./lib/routeLog";
  import { saveCurrentTrip, type Trip } from "./lib/storage";
  import RouteMap from "./RouteMap.svelte";

  interface Props {
    trip: Trip | null;
    onExit: () => void;
  }

  let { trip = $bindable(), onExit }: Props = $props();

  // The route map stays hidden after planning until explicitly requested:
  // the primary interface is audio, and auto-showing a map pushes the
  // status grid and controls below the fold for VoiceOver users.
  let showMap = $state(false);

  // "Log route": uploads the generated trip (route coords, beacons, NL
  // input) to the pharos-nl proxy for offline mapping-accuracy evaluation.
  let logBusy = $state(false);
  let logStatus = $state<string | null>(null);

  async function onLogRoute() {
    if (!trip || logBusy) return;
    logBusy = true;
    logStatus = null;
    try {
      const id = await logTrip(trip);
      logStatus = `Route logged (${id}).`;
    } catch (e) {
      logStatus = `Log failed: ${(e as Error).message}`;
    } finally {
      logBusy = false;
    }
  }

  // Adaptive arrival radius. NYC urban-canyon GPS routinely reports ±15-25 m
  // accuracy, which is 50-80 ft -- *bigger* than any reasonable fixed
  // arrival radius. We size the radius to ~1.5x current GPS accuracy,
  // floored at MIN_ARRIVAL_FT (open-sky / good-fix case) and capped at
  // MAX_ARRIVAL_FT (an inhumane reading shouldn't make every beacon
  // 200 ft "arrival"). This same radius is used for backtrack detection
  // so "at this beacon" means the same thing in both directions.
  const MIN_ARRIVAL_FT = 15;
  const MAX_ARRIVAL_FT = 50;
  const ARRIVAL_ACCURACY_MULTIPLIER = 1.5;

  // Minimum along-route gap between *spoken* "Beacon N of M" announcements.
  // Beacons can be packed tighter than this (e.g. on a curvy block the tuner
  // drops one every few feet); announcing each one turns into a barrage of
  // "beacon 1 of 36, beacon 2 of 36..." that talks over the spatial audio the
  // user actually navigates by. We still chime + advance at every beacon, but
  // only speak the count once we've travelled this far since the last spoken
  // one, so dense clusters stay silent and let the beacon tone lead.
  const MIN_BEACON_ANNOUNCE_GAP_FT = 75;

  // Crossing-warning tunables. The user gets `WARN_SEC` of heads-up at
  // their current walking speed, with a hard floor of MIN_WARN_FT so the
  // warning still fires when they're standing still or barely moving.
  // PASSED_FT lets a crossing be marked "passed" once we're a bit past
  // its projected point on the polyline (handles GPS jitter).
  const WARN_SEC = 8;
  const MIN_WARN_FT = 25;
  const PASSED_FT = 20;
  const DEFAULT_SPEED_MPS = 1.3;   // brisk walking
  const FT_PER_M = 3.28084;
  // While the user is actively traversing a crossing (their projection
  // onto the route is within this many feet past the crossing's snap
  // point), suppress *new* crossing warnings. Prevents the failure mode
  // where the second half of a refuge-island avenue, or a ghost
  // perpendicular crossing at the corner, fires while the user is
  // mid-road on the previous crossing. ~30 ft covers a typical NYC
  // crosswalk depth (lane × 2 + gutter buffer).
  const IN_CROSSING_FT = 30;

  // Off-route detection: if the user's projection onto the route polyline
  // is more than the off-route threshold away for `OFF_ROUTE_FIXES`
  // consecutive GPS fixes, announce "you appear to be off route". The
  // threshold adapts to GPS accuracy (never below OFF_ROUTE_FT, never
  // above OFF_ROUTE_MAX_FT) so open-sky walkers hear it fast while an
  // urban-canyon fix cannot false-alarm. Field testing found the previous
  // 50 ft / 3 fixes "two beacons too late"; 40 ft / 2 fixes fires within
  // ~2-4 s of a wrong turn in a park. Re-announce no more than once per
  // `OFF_ROUTE_REANNOUNCE_MS` so we don't nag.
  const OFF_ROUTE_FT = 40;
  const OFF_ROUTE_MAX_FT = 90;
  const OFF_ROUTE_ACCURACY_MULTIPLIER = 1.5;
  const OFF_ROUTE_FIXES = 2;
  const OFF_ROUTE_REANNOUNCE_MS = 30_000;
  // Auto re-route: once off route has been announced and the user keeps
  // going (this many MORE consecutive off-route fixes, at least
  // REROUTE_MIN_OFF_FT from the path), plan a fresh route from where they
  // are through the remaining stops. Rate-limited, and skipped when the
  // fix is too poor to trust as a new start point.
  const REROUTE_AFTER_FIXES = 3;
  const REROUTE_MIN_OFF_FT = 60;
  const REROUTE_COOLDOWN_MS = 45_000;
  const REROUTE_MAX_ACCURACY_M = 35;
  // A trip whose start and end are this close is a loop: destination
  // arrival must wait until the user has actually walked around (see
  // finalArrivalAllowed), or standing at the start "arrives" instantly.
  const LOOP_CLOSE_FT = 150;
  const LOOP_MIN_PROGRESS = 0.5;
  // Two-bubble turn confirmation (field-test design). The OUTER bubble is
  // the adaptive arrival radius: entering it arms the beacon and speaks
  // "left turn coming up". Reaching the beacon ALONG the route (or, when
  // the along-route position is unusable, the INNER bubble: about one GPS
  // accuracy, never below INNER_MIN_FT, never above the outer) speaks "turn
  // left now" and advances; see lib/arrival.ts for why the circle alone
  // fired a radius early. Leaving the outer bubble past the beacon on the
  // outgoing path is the fallback confirmation. An approach cue ("turn left
  // in about 80 feet") precedes all of it.
  const INNER_MIN_FT = 15;
  const INNER_ACCURACY_MULTIPLIER = 1.0;
  const APPROACH_SEC = 8;
  const APPROACH_MIN_FT = 80;
  // Hazard (construction / closed path) heads-up distance.
  const HAZARD_WARN_SEC = 12;
  const HAZARD_MIN_WARN_FT = 80;

  // Snap-to-route (map-matching) thresholds. When the toggle is on, we
  // blend the raw GPS reading toward its projection on the route as
  // accuracy degrades. Below SNAP_NO_SNAP_M the raw GPS is trusted as-is;
  // above SNAP_FULL_SNAP_M the user is fully on the polyline; in between
  // we linearly interpolate. We refuse to snap if the raw position is
  // farther than SNAP_MAX_OFFROUTE_FT from the polyline -- the user is
  // genuinely off-route and we shouldn't lie about their position.
  // The values and the blend live in lib/gpsStrategy.ts (`snap-blend`,
  // plan.md T2.1), so the app and the test-mode strategy share one copy.

  // Re-acquisition: if the user lingers within the current arrival radius
  // of a beacon they've already passed for `BACKTRACK_FIXES` consecutive
  // GPS fixes, snap `beaconIdx` back so we re-target the next beacon
  // AFTER the one they returned to. This recovers from accidental
  // arrival-jitter advances and from genuine wrong-turn backtracks.
  // Backtrack uses the same adaptive radius as arrival so "at beacon"
  // means the same thing in both directions; the debounce here is what
  // prevents transient overlap from triggering a stale snap-back.
  const BACKTRACK_FIXES = 3;

  // Missed-beacon self-heal. Proximity to a future beacon never advances
  // the target (arrival is only checked against the current one), so a
  // beacon genuinely bypassed OUTSIDE its radius -- a corner cut 50-75 ft
  // off the polyline, or a fix gap that jumped the radius -- would leave
  // the audio pointing backwards forever. If the user's on-route projection
  // sits more than one arrival radius PAST the current target for this many
  // consecutive GPS fixes, fast-forward to the first beacon still ahead
  // (same landing rule as the arrival advance). No arrival chime: the
  // radius was never entered, and "chime = reached" stays honest. The
  // final beacon is exempt -- destination arrival must be real.
  const MISSED_BEACON_FIXES = 3;

  let beaconIdx = $state(0);
  // One-shot guard: on the first GPS fix of a trip we align beaconIdx to
  // wherever the user physically is along the route (see syncStartBeacon),
  // so starting mid-route doesn't send them back to beacon 1.
  let startSynced = $state(false);
  let distanceFt = $state<number | null>(null);
  let bearingDiff = $state<number | null>(null);
  let position = $state<PositionFix | null>(null);
  let heading = $state<HeadingFix | null>(null);
  // The position we *actually* navigate from -- raw GPS in good conditions,
  // blended toward the route polyline as accuracy degrades (see
  // `effectiveUserPos`). Surfaced to RouteMap so the user dot reflects
  // what the engine believes, not what the GPS bounced to last frame.
  let userMapPos = $state<LonLat | null>(null);
  // Defaults chosen for blind-pedestrian UX: rhythmic separates distance
  // from alignment cleanly (pulse rate = alignment, pulse volume =
  // distance), and HRTF gives front/back disambiguation that StereoPanner
  // can't (StereoPanner collapses front and back to the same center pan,
  // disambiguated only by gate gain). Both can be toggled at runtime.
  let mode = $state<AudioMode>("rhythmic");
  let panMode = $state<PanMode>("hrtf");
  // Default to the original tone for backwards-compatible UX. Users with
  // open-ear hardware (e.g. Meta Ray-Bans) where ITD/ILD cues smear
  // typically get noticeably sharper center-axis discrimination from
  // "tick" or "sonar" -- the toggle below lets them A/B in the field.
  let beaconSound = $state<BeaconSound>("tone");
  // Rhythmic-mode pulse rate (pulses/sec) -- a listenability preference,
  // decoupled from alignment (alignment is carried by pitch). Slower is
  // calmer / easier to listen to; matches AudioEngine's DEFAULT_PULSE_HZ.
  let pulseHz = $state(1.5);
  // Alignment style: "normal" (loud/high pitched when facing the beacon)
  // or "inverted" (calm on-path; pitch, volume, and pulse rate all climb
  // as the facing drifts off). Persisted -- it's a lasting listenability
  // preference, like obstacleGuidance below.
  let alignStyle = $state<AlignStyle>(
    localStorage.getItem("pharos.alignStyle") === "inverted"
      ? "inverted"
      : "normal",
  );
  // On-path vibration: a light haptic click when the user's facing enters
  // the aligned cone toward the next beacon, repeated slowly while it
  // holds. "on" plays it alongside the beacon audio; "only" additionally
  // mutes the beacon loop (chimes and obstacle audio stay), making the
  // haptic the sole alignment channel. Persisted like alignStyle.
  type AlignedCueMode = "off" | "on" | "only";
  let alignedCue = $state<AlignedCueMode>(
    ((): AlignedCueMode => {
      const saved = localStorage.getItem("pharos.alignedCue");
      return saved === "off" || saved === "only" ? saved : "on";
    })(),
  );
  // Aligned-cone hysteresis: click on crossing INTO 15 deg, don't re-arm
  // until the facing swings back OUT past 25 deg -- compass jitter at the
  // boundary must not machine-gun the haptic. While the cone holds, a slow
  // repeat reassures "still on path" (essential in "only" mode, where a
  // single click followed by silence is ambiguous).
  const ALIGN_HAPTIC_ENTER_DEG = 15;
  const ALIGN_HAPTIC_EXIT_DEG = 25;
  const ALIGN_HAPTIC_REPEAT_MS = 2000;
  let alignedInCone = false;
  let lastAlignedHapticAt = 0;

  /** Runs on every pose tick (~30 Hz). Heading-trust gated: a dimmed /
   *  hold-last heading must not click "you're on path" off stale data. */
  function maintainAlignedHaptic(diffDeg: number): void {
    if (alignedCue === "off" || headingConfidence < 1) {
      alignedInCone = false;
      return;
    }
    const abs = Math.abs(diffDeg);
    if (!alignedInCone) {
      if (abs <= ALIGN_HAPTIC_ENTER_DEG) {
        alignedInCone = true;
        lastAlignedHapticAt = Date.now();
        void alignedHaptic();
      }
    } else if (abs >= ALIGN_HAPTIC_EXIT_DEG) {
      alignedInCone = false;
    } else if (Date.now() - lastAlignedHapticAt >= ALIGN_HAPTIC_REPEAT_MS) {
      lastAlignedHapticAt = Date.now();
      void alignedHaptic();
    }
  }
  // App read-aloud (SpeechSynthesis) on/off. Initialized from the persisted
  // preference; toggling it also persists via setSpeechEnabled().
  let speechOn = $state(isSpeechEnabled());
  // Snap-to-route is on by default: in NYC the urban-canyon GPS error
  // dominates user-experience problems (audio panning hops sideways,
  // arrivals fail to fire). Trusting the route polyline as a prior
  // dramatically stabilises both. Power users can flip to Raw if they
  // want to see what the raw GPS thinks.
  let snapToRoute = $state(true);
  let running = $state(false);
  let error = $state<string | null>(null);
  let arrived = $state(false);

  const totalBeacons = $derived(trip?.tune.result.beacons.length ?? 0);

  // Current arrival radius scales with the latest reported GPS accuracy
  // so the trigger always matches reality on the ground: tight in open
  // sky, generous in urban canyons. Used by both arrival detection and
  // backtrack snap-back for consistency, and surfaced to RouteMap so
  // the visual ring grows/shrinks with the actual trigger threshold.
  const arrivalRadiusFt = $derived.by(() => {
    const a = position?.accuracyM;
    if (a == null || !Number.isFinite(a) || a <= 0) return MIN_ARRIVAL_FT;
    const adaptive = a * FT_PER_M * ARRIVAL_ACCURACY_MULTIPLIER;
    return Math.max(MIN_ARRIVAL_FT, Math.min(MAX_ARRIVAL_FT, adaptive));
  });

  // Cumulative polyline distances in feet, indexed parallel to
  // `trip.route.coords`. Lets `projectPointOntoPolylineFt` answer
  // "how far along the route is the user right now?" in O(coords).
  const routeCumFt = $derived(
    trip ? cumulativePolylineLengthsFt(trip.route.coords) : [],
  );

  // Each beacon's distance along the route polyline. Computed once per
  // trip (the projection runs O(coords) per beacon). Used by
  // `findNearestPastBeacon` so backtrack snap-back picks the actually
  // most-recently-passed beacon -- haversine distance can pick an
  // earlier beacon when the route doubles back or curves tightly,
  // causing a spurious snap to an idx beyond the no-op guard.
  // See beaconAlongsFt: beacons are chained so a beacon on the return leg
  // of shared pavement gets its return-leg position, not the outbound one.
  const beaconAlongFts = $derived.by(() => {
    const t = trip;
    if (!t || !routeCumFt.length) return [];
    return beaconAlongsFt(t.tune.result.beacons, t.route.coords, routeCumFt);
  });

  // Named stops already announced as reached (indices into trip.waypoints).
  // $state so the "Next stop" readout skips them.
  let waypointAnnounced = $state<Set<number>>(new Set());
  // Last on-route along-track position (feet), for the distance readout.
  let userAlongFt = $state<number | null>(null);

  const routeTotalFt = $derived(routeCumFt.length ? routeCumFt[routeCumFt.length - 1] : 0);

  // Manoeuvre at each beacon (bearing change between approach and exit),
  // for the spoken turn cues.
  const beaconTurnList = $derived.by(() => {
    const t = trip;
    if (!t || !routeCumFt.length || !beaconAlongFts.length) return [];
    return beaconTurns(t.route.coords, routeCumFt, beaconAlongFts);
  });

  const innerRadiusFt = $derived.by(() => {
    const a = position?.accuracyM;
    const acc =
      a != null && Number.isFinite(a) && a > 0
        ? a * FT_PER_M * INNER_ACCURACY_MULTIPLIER
        : INNER_MIN_FT;
    return Math.max(INNER_MIN_FT, Math.min(arrivalRadiusFt, acc));
  });

  // Loop trips (start == end): the user stands at the destination before
  // they take a step. Destination arrival is gated on along-route progress.
  const loopLike = $derived(
    trip ? haversineFt(trip.start, trip.end) <= LOOP_CLOSE_FT : false,
  );

  // Each requested waypoint's position along the route, projected with the
  // previous waypoint as the continuity prior so a loop that re-crosses
  // itself keeps the stops in walking order.
  const waypointAlongFts = $derived.by(() => {
    const t = trip;
    if (!t?.waypoints?.length || !routeCumFt.length) return [];
    let prior: number | null = 0;
    return t.waypoints.map((w) => {
      const a = projectPointOntoPolylineFt(w, t.route.coords, routeCumFt, prior)
        .distanceAlongRouteFt;
      prior = a;
      return a;
    });
  });

  // Distance left to the destination along the route (not as the crow
  // flies), and the next NAMED stop ahead. Kept distinct from the next
  // beacon: beacons are steering cues, these answer "how much further".
  const remainingToEndFt = $derived(
    userAlongFt == null ? null : Math.max(0, routeTotalFt - userAlongFt),
  );
  const nextStop = $derived.by(() => {
    const t = trip;
    if (!t?.waypoints || !t.waypointLabels || userAlongFt == null) return null;
    for (let i = 0; i < t.waypoints.length; i++) {
      const label = t.waypointLabels[i];
      if (!label || waypointAnnounced.has(i)) continue;
      const aheadFt = waypointAlongFts[i] - userAlongFt;
      if (aheadFt < -PASSED_FT) continue;
      return { idx: i, label, aheadFt: Math.max(0, aheadFt) };
    }
    return null;
  });

  let engine: AudioEngine | null = null;
  let unsubPos: (() => void) | null = null;
  let unsubHeading: (() => void) | null = null;
  let stopSensors: (() => Promise<void>) | null = null;
  let autoStarted = $state(false);
  let crossingsAnnounced: Set<number> = new Set();
  let offRouteCount = 0;
  let lastOffRouteAnnounceAt = 0;
  let hazardsAnnounced: Set<number> = new Set();
  // Two-bubble state for the current target: which beacon index has been
  // armed (outer bubble entered) and which has had its approach cue.
  let armedIdx = -1;
  let approachAnnouncedIdx = -1;
  type TurnCues = "standard" | "precise";
  let turnCues = $state<TurnCues>(
    localStorage.getItem("pharos.turnCues") === "standard" ? "standard" : "precise",
  );
  let autoReroute = $state(localStorage.getItem("pharos.autoReroute") !== "0");
  let rerouting = $state(false);
  let lastRerouteAt = 0;
  let backtrackCandidate: { idx: number; count: number } | null = null;
  // Consecutive on-route fixes spent more than one arrival radius past the
  // current target (see MISSED_BEACON_FIXES).
  let missedBeaconCount = 0;
  // Consecutive-fix confirmation for the current target (lib/arrival.ts).
  const arrivalConfirmer = new ArrivalConfirmer();
  // Furthest along-route distance reached this trip (forward-only). Backtrack
  // snap-back is gated on regressing well behind this, so lateral GPS jitter
  // between dense beacons never reverts the target during a transition.
  let maxAlongFt = 0;
  // Last on-route projected along-route position, fed back into the next
  // projection as its continuity prior. On routes that reuse pavement
  // (out-and-back legs, roundtrip spines) the outbound and return copies of
  // a point project equally well; the prior makes the projection follow the
  // leg the user is actually walking instead of always the outbound copy.
  let lastProjAlongFt: number | null = null;
  // Test mode (T2.2, fixed at CP4): the safety checks' own prior, updated
  // only from the raw-position projection. lastProjAlongFt follows the
  // selected GPS strategy's position; sharing it let the strategy shift the
  // raw off-route offset (CP4 detour: a stuck prior under raw GPS, a
  // tracking one under snap-hard). Unused with test mode off.
  let lastSafetyAlongFt: number | null = null;
  // Along-route distance at which we last *spoke* a beacon count. Gates the
  // verbal "Beacon N of M" so densely-spaced beacons don't barrage the user
  // (see MIN_BEACON_ANNOUNCE_GAP_FT). -Infinity so the first beacon always speaks.
  let lastBeaconAnnounceAlongFt = -Infinity;

  // Path Scout (iOS-only on-device segmentation). Default OFF: requires the
  // user to bundle the .mlpackage and opt in. When ON, we install a posture
  // watcher; lifting the phone from flat to vertical starts the camera and
  // runs one scan every PATH_SCOUT_INTERVAL_MS while held vertical. The
  // first scan is delayed to give the camera time to autofocus.
  let pathScoutAvailable = $state(false);
  let pathScoutEnabled = $state(true);   // on by default; only acts when available
  let pathScoutActive = $state(false);  // currently scanning (phone vertical)
  let postureWatcher: PostureWatcher | null = null;
  let pathScoutLoopHandle: ReturnType<typeof setTimeout> | null = null;
  // Reentrancy + staleness bookkeeping: the loop has two drivers (the
  // setTimeout chain in the foreground, native scanTick events with the
  // screen off) that must never run overlapping scans.
  let pathScoutScanInFlight = false;
  let lastScoutLoopRunAt = 0;
  // Throttled field-debug breadcrumbs (Console.app, alongside the native
  // [Glasses]/[PathScout] NSLog lines): who is driving the loop, and
  // whether scans are failing. One line per ~30 s, not per cycle.
  let lastTickDriveLogAt = 0;
  let lastScanNullLogAt = 0;
  const PATH_SCOUT_FIRST_DELAY_MS = 700;
  // 2 s: cheap now that speech is event-driven (unchanged states are
  // silent), and hazards surface a second sooner.
  const PATH_SCOUT_INTERVAL_MS = 2000;
  // Debug preview (default off): when on AND path scout is active, the scan
  // loop runs faster and requests an overlaid camera frame to validate the
  // model. Audio guidance stays throttled to PATH_SCOUT_INTERVAL_MS so the
  // faster cadence doesn't make it chatter.
  let pathScoutPreview = $state(false);
  let pathScoutPreviewSrc = $state<string | null>(null);
  let lastScoutAnnounceAt = 0;
  let lastScoutGuidance = "";
  // Event-driven policy state: previous structured guidance state and the
  // last time anything was voiced/earconed (drives the reassurance tick).
  let prevGuidanceState: GuidanceState | null = null;
  let lastScoutSignalAt = 0;
  const PATH_SCOUT_PREVIEW_INTERVAL_MS = 300;
  // Inference engine A/B: same model + downstream, swapped runtime. CoreML
  // (Vision) is default; ONNX runs the native ONNX Runtime. `engineAvail`
  // gates the toggle so we never request an engine that wasn't bundled, and
  // `pathScoutLatencyMs` surfaces the per-scan inference time for comparison.
  let pathScoutEngine = $state<PathScoutEngine>("coreml");
  let engineAvail = $state<{ coreml: boolean; onnx: boolean }>({
    coreml: false,
    onnx: false,
  });
  let pathScoutLatencyMs = $state<number | null>(null);

  // Scene description (SmolVLM2 via MLX, on demand). The Describe button
  // pauses the segmentation loop while the VLM runs (memory + speech
  // contention), then resumes it; reassurance haptics tick during the
  // ~5-7 s of inference so the user knows the app is alive.
  let describeAvail = $state<DescribeAvailability>({
    available: false,
    downloaded: false,
    memoryOK: false,
  });
  let describeDownloading = $state(false);
  // Describer model A/B: SmolVLM2 (default, Apache 2.0) vs FastVLM-0.5B
  // ("research" — Apple ML Research License, research use only). Selection
  // persists in localStorage and re-applies on mount; the native side is
  // stateless across launches.
  let describerModel = $state<DescriberModelId>("smolvlm2");

  // Metric depth (YOLO26-depth nano/small + LiDAR when the VPS session
  // runs). "off" keeps today's pinhole estimates; a variant choice loads
  // that CoreML model and turns on LiDAR frameSemantics. Depth runs on
  // guidance scans only (see shouldRequestDepth) so preview polls stay fast.
  let depthAvail = $state<DepthAvailability>({
    supported: false,
    lidar: false,
    downloaded: { nano: false, small: false, medium: false, large: false },
    variant: "",
  });
  // Download sizes + button labels for the YOLO26-depth ladder. Medium is
  // the biggest accuracy jump in the family (delta1 .896 -> .921); large
  // is the practical ceiling (x adds +0.3 pt for 2x the compute).
  const DEPTH_VARIANTS: { id: DepthVariant; label: string; mb: string }[] = [
    { id: "nano", label: "Nano", mb: "13" },
    { id: "small", label: "Small", mb: "27" },
    { id: "medium", label: "Medium", mb: "45" },
    { id: "large", label: "Large", mb: "53" },
  ];
  let depthChoice = $state<"off" | "lidar" | DepthVariant>("off");
  // Live beacon-density (drift) retune: re-runs the app's placement on the
  // STORED route + stored fork/crossing anchors, so the map and audio
  // update immediately without re-planning. Assigning a fresh trip object
  // triggers the per-trip reset effect, and the next GPS fix re-syncs the
  // target beacon to wherever the user actually is.
  let navDriftFt = $state(5);
  let driftAnnounceTimer: ReturnType<typeof setTimeout> | null = null;

  // Steps fallback: pedometer dead reckoning along the route during GPS
  // dropouts/multipath (lib/pedometer.ts). Togglable; substitution is
  // bounded and announced once per episode.
  let pedoAvailable = $state(false);
  let stepsFallback = $state(false);
  let stepsSource = $state<"gps" | "steps" | "none">("gps");
  // Learned per-walker stride correction (low-vision strides run ~30%
  // shorter than the pedometer's sighted-gait model assumes; the fusion
  // learns each walker's true ratio from GPS and we persist it).
  function storedStrideScale(): number {
    const v = Number(localStorage.getItem("pharos.strideScale"));
    return Number.isFinite(v) && v > 0 ? v : 1.0;
  }
  let stepsState: StepsFusionState = initialStepsState(storedStrideScale());
  let pedoTotalFt = 0;
  let pedoHandle: PluginListenerHandle | null = null;
  let lastGpsProj: GpsProj | null = null;
  let stepsTicker: ReturnType<typeof setInterval> | null = null;

  // Meta glasses: camera comes from the glasses (audio is plain Bluetooth
  // and needs no code). Continuous scanning while navigating; the
  // event-driven announcement policy keeps it quiet unless something
  // changes. Compass is useless with the phone pocketed, so heading
  // falls back to GPS course / hold-last (chooseHeadingGlasses).
  let glassesAvail = $state<GlassesAvailability>({ supported: false });
  let glassesMode = $state(false);
  let glassesStatus = $state<GlassesState>("idle");
  let lastCourse: { headingDeg: number; atMs: number } | null = null;
  let lastGlassesHeading: number | null = null;
  // Pocket-heading policy state (normal mode; glasses mode keeps its own
  // policy). lastPocketHeading feeds hold-last; headingConfidence drives
  // the beacon's trust dimming; the calibrator + yaw pair make AirPods
  // head tracking usable once its arbitrary reference is learned.
  let lastPocketHeading: number | null = null;
  let headingConfidence = 1;
  // What the BEACON is steered by (deg + which source won), shown in the
  // navigation Heading readout. The raw sensor heading can keep turning
  // while the policy holds a stale value; showing the raw one hid exactly
  // that failure ("compass says left, beacon says ahead").
  let audioHeading = $state<{ deg: number; source: string } | null>(null);
  let headYawDeg: number | null = null;
  let headYawAtMs = 0;
  const headCalibrator = new HeadYawCalibrator();
  let headTrackHandle: HeadTrackingHandle | null = null;
  let depthDownloading = $state<DepthVariant | null>(null);
  let depthSource = $state<string>("none");
  let depthLatencyMs = $state<number | null>(null);
  let describeBusy = $state(false);
  let describeLatencyMs = $state<number | null>(null);
  let describeTicker: ReturnType<typeof setInterval> | null = null;

  // Routing debug: live audio-session category + hardware route, polled
  // while a session runs. Diagnoses "audio from the phone speaker with
  // glasses connected" in the field without needing a tethered console.
  let audioRouteDebug = $state<string | null>(null);
  $effect(() => {
    if (!running) {
      audioRouteDebug = null;
      return;
    }
    const t = setInterval(() => {
      void Promise.all([debugAudioRoute(), debugBeaconState()]).then(([route, beacon]) => {
        if (route || beacon) audioRouteDebug = [route, beacon].filter(Boolean).join(" · ");
      });
    }, 3000);
    return () => clearInterval(t);
  });

  // Aware mode: a perception session with NO planned route. Sensors, wake
  // lock, camera scanning, scene description, and the callout channels all
  // run; beacon audio has no target and stays off until a trip is planned.
  // Active exactly when a session is running without a trip.
  const awareActive = $derived(running && !trip);

  // Live callout menu: which channels may SPEAK. Scanning/haptics continue
  // regardless (silence is a choice about the voice channel, not about
  // perception). Persisted so the menu survives relaunches; effective
  // immediately in both aware and navigation sessions.
  let calloutObstacles = $state(
    localStorage.getItem("pharos.callout.obstacles") !== "0",
  );
  let calloutCrossings = $state(
    localStorage.getItem("pharos.callout.crossings") !== "0",
  );
  let calloutPois = $state(localStorage.getItem("pharos.callout.pois") !== "0");

  // Obstacle guidance variants (field A/B): "speech" is today's spoken
  // sentences; "sound" replaces the continuous obstacle/path speech with
  // a world-anchored spatial buzz layered into the beacon audio (curb /
  // road / lost-path warnings stay spoken — see safetyCriticalGuidance);
  // "sound-haptics" adds a proximity-ramped impact on top. The sound
  // variants need the beacon AudioEngine, so aware mode (no engine)
  // falls back to speech regardless of the setting.
  type ObstacleGuidanceMode = "speech" | "sound" | "sound-haptics";
  let obstacleGuidance = $state<ObstacleGuidanceMode>(
    ((): ObstacleGuidanceMode => {
      const saved = localStorage.getItem("pharos.obstacleGuidance");
      return saved === "sound" || saved === "sound-haptics" ? saved : "speech";
    })(),
  );
  // Haptic-ramp bookkeeping: re-fire on approach (bucket drop) or after a
  // per-bucket repeat gap, so a stationary obstacle doesn't buzz the hand
  // every scan but a nearing one is unmissable.
  let lastObstacleHapticBucket = 9;
  let lastObstacleHapticAt = 0;
  // Onset debounce: the buzz starts only on the SECOND consecutive scan
  // that sees an obstacle, so a single-frame depth false positive (glare,
  // ground-plane miss) never sounds. Loss is handled by the engine's
  // world-anchor hold + fade, deliberately NOT debounced here.
  let obstacleSightings = 0;
  const OBSTACLE_HAPTIC_GAP_MS: Record<number, number> = { 0: 1800, 1: 3500, 2: 7000 };

  function changeObstacleGuidance(m: ObstacleGuidanceMode): void {
    if (obstacleGuidance === m) return;
    obstacleGuidance = m;
    localStorage.setItem("pharos.obstacleGuidance", m);
    if (m === "speech") {
      engine?.clearObstacle();
      lastObstacleHapticBucket = 9;
    }
    const labels: Record<ObstacleGuidanceMode, string> = {
      speech: "Obstacles spoken.",
      sound: "Obstacles as spatial sound. Curbs and roads still spoken.",
      "sound-haptics":
        "Obstacles as spatial sound with haptics. Curbs and roads still spoken.",
    };
    announce(labels[m], { dedupeMs: 500 });
  }

  // Location-radius crossing/place watcher (lib/nearby.ts). Only the
  // channels the menu enables are fetched and spoken. In a navigation
  // session the route pipeline owns crossing warnings (timed by
  // along-route distance), so the nearby watcher only adds places there.
  let nearby: NearbyWatcher | null = null;

  function changeCallout(
    channel: "obstacles" | "crossings" | "pois",
    on: boolean,
  ): void {
    const labels = {
      obstacles: "Obstacle callouts",
      crossings: "Crossing callouts",
      pois: "Place callouts",
    } as const;
    if (channel === "obstacles") calloutObstacles = on;
    else if (channel === "crossings") calloutCrossings = on;
    else calloutPois = on;
    localStorage.setItem(`pharos.callout.${channel}`, on ? "1" : "0");
    announce(`${labels[channel]} ${on ? "on" : "off"}.`, { dedupeMs: 500 });
  }

  function nearbyTick(pos: LonLat): void {
    if (!nearby) return;
    const wantCrossings = awareActive && calloutCrossings;
    const wantPois = calloutPois;
    if (!wantCrossings && !wantPois) return;
    const hd = heading ? effectiveHeadingDeg(heading) : null;
    for (const c of nearby.tick(pos, hd, {
      crossings: wantCrossings,
      pois: wantPois,
    })) {
      if (c.kind === "crossing") {
        void crossingHaptic();
        announce(c.message, { interrupt: true, dedupeMs: 3000 });
      } else {
        announce(c.message, { dedupeMs: 5000 });
      }
    }
  }

  // Precise fix (VPS): optional ARCore Geospatial position/heading source.
  // Off by default; when on, fresh sub-10 m fixes replace raw GPS and
  // fresh sub-15 deg headings replace the compass (lib/geoFix.ts policy).
  // Unified camera session: while enabled, the AR session is the sole
  // camera owner and natively serves PathScout/describer frames too, so
  // lifting the phone improves localization rather than pausing it.
  let geoFixAvailable = $state(false);
  let preciseFixEnabled = $state(false);
  let usingVpsPosition = $state(false);
  let vpsFix: VpsFix | null = null;
  let geoFixHandle: PluginListenerHandle | null = null;

  // Only touch reactive state when the rounded readout would change: this
  // runs at compass rate.
  function showAudioHeading(deg: number, source: string): void {
    if (
      audioHeading?.source !== source ||
      Math.round(audioHeading.deg) !== Math.round(deg)
    ) {
      audioHeading = { deg, source };
    }
  }

  function effectiveHeadingDeg(h: HeadingFix): number | null {
    const now = Date.now();
    if (h.source === "gps-course") {
      lastCourse = { headingDeg: h.headingDeg, atMs: now };
    }
    if (glassesMode) {
      // Phone held out with VPS on: a fresh, accurate VPS heading beats
      // everything. Pocketed (no fresh VPS): course/hold policy.
      // Deliberately NOT the pocket policy below — glasses behavior is
      // unchanged, including full beacon volume.
      headingConfidence = 1;
      const v = chooseHeading(h, vpsFix, now);
      if (v.vps) {
        lastGlassesHeading = v.fix.headingDeg;
        showAudioHeading(v.fix.headingDeg, "vps");
        return v.fix.headingDeg;
      }
      const g = chooseHeadingGlasses(h, lastCourse, lastGlassesHeading, now);
      if (!g) return null;
      lastGlassesHeading = g.headingDeg;
      showAudioHeading(g.headingDeg, "glasses");
      return g.headingDeg;
    }
    // Normal mode: Soundscape-style priority policy — calibrated head
    // yaw > hand-held compass > fresh course > recent-course replay >
    // posture-unknown compass > hold-last dimmed (lib/headingPolicy.ts).
    // A fresh VPS heading still beats everything.
    const v = chooseHeading(h, vpsFix, now);
    if (v.vps) {
      headingConfidence = 1;
      lastPocketHeading = v.fix.headingDeg;
      showAudioHeading(v.fix.headingDeg, "vps");
      return v.fix.headingDeg;
    }
    const picked = choosePocketHeading({
      incoming: h,
      lastCourse,
      lastAccepted: lastPocketHeading,
      headYawDeg,
      headYawAtMs,
      headOffsetDeg: headCalibrator.offsetDeg(),
      nowMs: now,
    });
    if (!picked) {
      headingConfidence = HEADING_DIM_GAIN;
      audioHeading = null;
      return null;
    }
    headingConfidence = picked.confidence;
    lastPocketHeading = picked.headingDeg;
    showAudioHeading(picked.headingDeg, picked.source);
    // Head-yaw calibration: pair a fresh yaw with a trusted absolute
    // reference (walking course, or a compass fix the posture gate
    // actually validated).
    if (headYawDeg != null && now - headYawAtMs <= HEAD_YAW_MAX_AGE_MS) {
      if (picked.source === "gps-course") {
        headCalibrator.addSample(picked.headingDeg, headYawDeg, "course");
      } else if (picked.source === "compass" && h.flat === true) {
        headCalibrator.addSample(picked.headingDeg, headYawDeg, "compass");
      }
    }
    return picked.headingDeg;
  }

  async function startPreciseFix(): Promise<void> {
    if (geoFixHandle) return;
    geoFixHandle = await startGeoFix((fix) => {
      vpsFix = fix;
    });
  }

  async function stopPreciseFix(): Promise<void> {
    const h = geoFixHandle;
    geoFixHandle = null;
    vpsFix = null;
    usingVpsPosition = false;
    await stopGeoFix(h);
  }

  async function changePreciseFix(on: boolean): Promise<void> {
    if (preciseFixEnabled === on) return;
    preciseFixEnabled = on;
    if (on) {
      if (running) await startPreciseFix();
      announce(
        "Precise fix on. Position improves where street imagery coverage exists.",
        { dedupeMs: 1000 },
      );
    } else {
      await stopPreciseFix();
      announce("Precise fix off.", { dedupeMs: 1000 });
    }
  }

  // Auto-start navigation as soon as a trip is available. The plan() flow
  // in Plan.svelte ran inside a user gesture, and Navigate mounts inside
  // that same call stack, so iOS WKWebView typically still has user
  // activation here. If the AudioContext or DeviceOrientation prompt
  // can't acquire a gesture, start() surfaces an error and the Retry
  // button below covers that case.
  $effect(() => {
    if (trip && !autoStarted && !running && !arrived) {
      autoStarted = true;
      void start();
    }
  });

  // Reset all per-trip "already warned" / debounce state whenever a fresh
  // trip comes in.
  $effect(() => {
    void trip;
    crossingsAnnounced = new Set();
    navDriftFt = trip?.driftBudgetFt ?? 5;
    offRouteCount = 0;
    lastOffRouteAnnounceAt = 0;
    backtrackCandidate = null;
    missedBeaconCount = 0;
    arrivalConfirmer.reset();
    userMapPos = null;
    beaconIdx = 0;
    startSynced = false;
    maxAlongFt = 0;
    lastProjAlongFt = null;
    lastSafetyAlongFt = null;
    armedIdx = -1;
    approachAnnouncedIdx = -1;
    lastBeaconAnnounceAlongFt = -Infinity;
    stepsState = initialStepsState(stepsState.strideScale);
    lastGpsProj = null;
    stepsSource = "gps";
  });

  // Lazy availability check (iOS + model bundled). Runs once on mount.
  $effect(() => {
    void safePedometerAvailability().then((ok) => {
      pedoAvailable = ok;
      // Silent restore (a tab visit is not a settings change).
      if (ok && localStorage.getItem("pharos.stepsFallback") === "1") {
        void startPedometer().then(async (started) => {
          if (!started) return;
          pedoHandle = await watchPedometer((s) => {
            pedoTotalFt = s.totalFt;
            testSession?.step({ totalFt: s.totalFt, atMs: s.atMs });
          });
          stepsFallback = true;
        });
      }
    });
    void pathScoutIsAvailable().then((ok) => {
      pathScoutAvailable = ok;
    });
    void pathScoutEngines().then((e) => {
      engineAvail = e;
      // Prefer CoreML when present; otherwise fall back to whatever shipped.
      if (!e.coreml && e.onnx) pathScoutEngine = "onnx";
    });
    void safeDescribeAvailability().then(async (a) => {
      describeAvail = a;
      const saved = localStorage.getItem("pharos.describerModel");
      if ((saved === "smolvlm2" || saved === "fastvlm05b") && saved !== describerModel) {
        if (await setDescriberModel(saved)) {
          describerModel = saved;
          describeAvail = await safeDescribeAvailability();
        }
      }
    });
    void safeDepthAvailability().then((a) => {
      depthAvail = a;
    });
    void safeGlassesAvailability().then((a) => {
      glassesAvail = a;
      if (a.supported && localStorage.getItem("pharos.glassesMode") === "1") {
        void restoreGlassesMode();
      }
    });
    const onVisible = () => {
      testSession?.event(
        document.visibilityState === "hidden" ? "app_background" : "app_foreground",
        testEventCtx(),
      );
      if (document.visibilityState === "visible" && glassesMode &&
          glassesStatus !== "streaming" && glassesStatus !== "connecting") {
        void retryGlassesConnect("after returning to the app");
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    void watchGlassesStatus((s) => {
      const prev = glassesStatus;
      glassesStatus = s.state;
      // Timestamped trail for field diagnosis of stream drops (pairs
      // with the native [Glasses] NSLog lines in the device console).
      console.info(
        `[glasses] ${prev} -> ${s.state}` +
          (s.detail ? ` | ${s.detail}` : "") +
          (s.reason ? ` | reason: ${s.reason}` : ""),
      );
      if (s.state === "streaming" && prev !== "streaming") {
        resetGuidancePolicy();
      }
      // Keep the availability snapshot live: the setup/repair button
      // choice keys off .registered, and a mount-time probe goes stale
      // the moment registration completes.
      if (s.state !== prev) {
        void safeGlassesAvailability().then((a) => { glassesAvail = a; });
      }
      if (s.state !== prev) {
        const spoken: Partial<Record<GlassesState, string>> = {
          streaming: "Glasses connected and streaming.",
          connected: "Glasses connected.",
          reconnecting: "Glasses connection lost. Reconnecting.",
          disconnected: "Glasses disconnected.",
          paused: "Glasses paused.",
          needsRegistration: "Glasses need setup in the Meta AI app.",
          permissionDenied: "Camera permission for the glasses was denied in Meta AI.",
        };
        // A drop with a known cause (glasses too hot, battery critical,
        // Wi-Fi gone) says WHY — actionable for a blind walker in a way
        // "connection lost" is not.
        const msg =
          s.state === "reconnecting" && s.reason
            ? `Glasses connection lost. ${s.reason} Reconnecting.`
            : spoken[s.state];
        // Reconnect attempts cycle states every few seconds during an
        // outage; say "Reconnecting" once, not once per attempt.
        const dedupeMs = s.state === "reconnecting" ? 20000 : 3000;
        if (msg && glassesMode) announce(msg, { dedupeMs });
      }
    });
    void safeGeoFixAvailable().then((ok) => {
      geoFixAvailable = ok;
    });
    // Pocketed-phone gesture: any hardware volume press describes the
    // scene (same path as the Describe button; it no-ops while busy).
    void watchVolumeTrigger(() => {
      void onDescribeScene();
    });
    // Screen-off scan cadence: WebKit freezes the loop's setTimeout chain
    // whenever the page is hidden, which stopped obstacle/depth callouts
    // while the glasses kept streaming. The native side emits scanTick
    // for the lifetime of a camera session; each event wakes the webview
    // (like background location fixes do). The staleness guard keeps the
    // foreground timer chain — which owns the fast preview cadence — as
    // the primary driver, so ticks only step in when timers have stalled.
    void watchScanTick(() => {
      if (!pathScoutActive) return;
      const now = Date.now();
      if (now - lastScoutLoopRunAt < PATH_SCOUT_INTERVAL_MS - 100) return;
      if (now - lastTickDriveLogAt > 30000) {
        lastTickDriveLogAt = now;
        console.info("[scout] loop driven by native scanTick (webview timers stalled)");
      }
      void runPathScoutLoop();
    });
  });

  // Arm the volume-button gesture only while a scan session is live —
  // outside navigation the buttons keep their normal volume behavior.
  $effect(() => {
    void setVolumeTrigger(pathScoutActive);
  });

  // Install / tear down the posture watcher when the user toggles
  // path-scout on/off. The watcher itself is cheap (one event listener);
  // the camera is only started when the phone actually goes vertical.
  $effect(() => {
    if (!pathScoutEnabled) {
      teardownPathScout();
      return;
    }
    if (glassesMode) return; // head-mounted camera: no lift gesture
    if (postureWatcher) return;
    postureWatcher = watchPosture({
      onLift: () => { void onPathScoutLift(); },
      onLower: () => { void onPathScoutLower(); },
    });
  });

  async function onPathScoutLift(): Promise<void> {
    if (pathScoutActive) return;
    pathScoutActive = true;
    resetGuidancePolicy();
    // Unified camera session: when VPS is on, the native side keeps the
    // AR session as the sole camera owner and serves PathScout frames
    // from it — lifting the phone IMPROVES localization (best view of
    // the scene) instead of pausing it. No hand-off needed here.
    // Immediate feedback the instant the lift is detected, before the
    // camera/model spin up -- confirms posture detection independently of
    // whether the scan ultimately produces guidance.
    void tickHaptic();
    announce("Scanning ahead.", { interrupt: true, dedupeMs: 1500 });
    try {
      await pathScoutStartCamera(PATH_SCOUT_INTERVAL_MS);
      // First scan after a short delay so autofocus has settled.
      pathScoutLoopHandle = setTimeout(() => void runPathScoutLoop(),
                                       PATH_SCOUT_FIRST_DELAY_MS);
    } catch (e) {
      announce(`OpenPath could not start: ${(e as Error).message}`,
               { interrupt: true });
      pathScoutActive = false;
    }
  }

  async function onPathScoutLower(): Promise<void> {
    if (!pathScoutActive) return;
    pathScoutActive = false;
    pathScoutPreviewSrc = null;
    // Camera down = no more sightings; cut the obstacle buzz now rather
    // than letting the world-anchor hold fade it out seconds later.
    engine?.clearObstacle();
    lastObstacleHapticBucket = 9;
    obstacleSightings = 0;
    if (pathScoutLoopHandle) {
      clearTimeout(pathScoutLoopHandle);
      pathScoutLoopHandle = null;
    }
    await pathScoutStopCamera();
  }

  function resetGuidancePolicy(): void {
    prevGuidanceState = null;
    lastScoutGuidance = "";
    lastScoutSignalAt = Date.now();
    lastObstacleHapticBucket = 9;
    obstacleSightings = 0;
  }

  async function runPathScoutLoop(): Promise<void> {
    // describeBusy: onDescribeScene() pauses segmentation so the VLM
    // doesn't compete for memory — native scanTicks must not restart it
    // mid-describe (the describe path reschedules the loop itself).
    if (!pathScoutActive || pathScoutScanInFlight || describeBusy) return;
    // Collapse any pending timer: with two possible drivers (timer chain
    // + native scanTicks) this stops chains from ever multiplying.
    if (pathScoutLoopHandle) {
      clearTimeout(pathScoutLoopHandle);
      pathScoutLoopHandle = null;
    }
    lastScoutLoopRunAt = Date.now();
    // Glasses stream bring-up takes seconds (session + Bluetooth) and
    // drops during reconnects: idle-wait instead of hammering scan()
    // into "no camera frame" rejections.
    if (glassesMode && glassesStatus !== "streaming") {
      pathScoutLoopHandle = setTimeout(
        () => void runPathScoutLoop(),
        PATH_SCOUT_INTERVAL_MS,
      );
      return;
    }
    const wantPreview = pathScoutPreview;
    pathScoutScanInFlight = true;
    const result = await pathScoutScan({
      engine: pathScoutEngine,
      ...(wantPreview ? { preview: true } : {}),
      // Depth runs on every scan while enabled: guidance scans need it
      // for spoken distances, preview polls for the live depth inset.
      // (nano is ~20-50 ms; fine even at the 300 ms preview cadence.)
      depth: depthChoice !== "off",
    });
    pathScoutScanInFlight = false;
    if (!result && Date.now() - lastScanNullLogAt > 30000) {
      lastScanNullLogAt = Date.now();
      console.info("[scout] scan returned null (no/stale camera frame, or engine error)");
    }
    if (result && typeof result.latencyMs === "number") {
      pathScoutLatencyMs = result.latencyMs;
    }
    if (result?.depthSource) {
      depthSource = result.depthSource;
      depthLatencyMs = result.depthLatencyMs ?? null;
    }
    if (wantPreview && result?.previewJpeg) {
      pathScoutPreviewSrc = `data:image/jpeg;base64,${result.previewJpeg}`;
    }
    if (result && result.guidance) {
      // EVENT-DRIVEN announcements: speech happens on WORTHWHILE CHANGE
      // only (category transitions, hazards approaching a bucket closer,
      // direction changes -- see shouldAnnounceGuidance). Steady states
      // are silent so beacon audio and crossing warnings own the channel;
      // a soft haptic tick every ~20 s says "still scanning, still clear".
      const now = Date.now();
      const state = deriveGuidanceState(result);

      // Obstacle sonification variants: feed the detection into the
      // beacon engine's spatial obstacle channel instead of speaking it.
      // World-anchor the detection at (current heading + camera offset)
      // so the buzz stays pinned to the obstacle while the user turns;
      // the engine holds and fades the anchor when it leaves the frame.
      // Needs a live engine (navigation) and a usable heading; otherwise
      // this cycle falls back to speech.
      const hd = heading ? effectiveHeadingDeg(heading) : null;
      const sonifying =
        obstacleGuidance !== "speech" && engine != null && hd != null;
      if (sonifying) {
        const obst = obstacleFromScan(result);
        if (obst) {
          obstacleSightings++;
          if (obstacleSightings >= 2) {
            const bearing = (((hd + obst.offsetDeg) % 360) + 360) % 360;
            engine?.setObstacle(bearing, obst.distFt);
            // The buzz IS the signal; keep the reassurance tick quiet.
            lastScoutSignalAt = now;
            const bucket = distBucket(obst.distFt);
            if (obstacleGuidance === "sound-haptics" && bucket <= 2) {
              const gap = OBSTACLE_HAPTIC_GAP_MS[bucket] ?? Infinity;
              if (bucket < lastObstacleHapticBucket ||
                  now - lastObstacleHapticAt >= gap) {
                lastObstacleHapticAt = now;
                void obstacleHaptic(bucket);
              }
            }
            lastObstacleHapticBucket = bucket;
          }
        } else {
          // No sighting this scan: DON'T cut the buzz — the engine's
          // world-anchor hold keeps it placed and fades it out, which is
          // the natural decrescendo for walking past / turning away.
          obstacleSightings = 0;
          lastObstacleHapticBucket = 9;
        }
      }

      // While sonifying, only safety-critical states (curbs, on-road,
      // path lost) still speak — recomposed WITHOUT object-distance
      // clauses (the buzz carries those); the spatial channel absorbs
      // everything else.
      const spokenText = sonifying
        ? composeSafetySpeech(result, state)
        : result.guidance;
      const worthwhile =
        shouldAnnounceGuidance(prevGuidanceState, state) &&
        (!sonifying || safetyCriticalGuidance(state));
      prevGuidanceState = state;
      // Callout menu: obstacles muted = scanning continues (preview, depth,
      // reassurance haptics) but the voice channel stays silent.
      if (worthwhile && spokenText && calloutObstacles &&
          now - lastScoutAnnounceAt >= PATH_SCOUT_INTERVAL_MS) {
        // Last-line defenses kept from the fixed-cadence era: never
        // restart a same-shaped sentence, never stomp our own in-flight
        // speech mid-clause (defer one cycle instead).
        const shape = (s: string) => s.replace(/\d+/g, "#");
        const scoutSpeechInFlight =
          isSpeechActiveNow() && now - lastScoutAnnounceAt < 12000;
        if (shape(spokenText) === shape(lastScoutGuidance) &&
            now - lastScoutAnnounceAt < 9000) {
          // Same sentence shape, recently spoken: let it finish.
        } else if (scoutSpeechInFlight) {
          prevGuidanceState = null; // re-evaluate the change next cycle
        } else {
          lastScoutAnnounceAt = now;
          lastScoutSignalAt = now;
          lastScoutGuidance = spokenText;
          announce(spokenText, { interrupt: true, dedupeMs: 2500 });
        }
      } else if (now - lastScoutSignalAt >= 20000) {
        // Reassurance: silence is a feature, not a crash.
        lastScoutSignalAt = now;
        void tickHaptic();
      }
    }
    if (pathScoutActive) {
      pathScoutLoopHandle = setTimeout(
        () => void runPathScoutLoop(),
        wantPreview ? PATH_SCOUT_PREVIEW_INTERVAL_MS : PATH_SCOUT_INTERVAL_MS,
      );
    }
  }

  async function onDescribeScene(): Promise<void> {
    if (describeBusy || !pathScoutActive) return;
    describeBusy = true;
    void tickHaptic();
    announce("Describing the scene. About five seconds.", { interrupt: true });
    // Pause segmentation so the VLM doesn't compete for memory and the
    // description isn't talked over. Beacon audio is non-speech; it stays.
    if (pathScoutLoopHandle) {
      clearTimeout(pathScoutLoopHandle);
      pathScoutLoopHandle = null;
    }
    describeTicker = setInterval(() => void tickHaptic(), 1500);
    const res = await describeScene();
    if (describeTicker) {
      clearInterval(describeTicker);
      describeTicker = null;
    }
    // Stale guard: if the phone was lowered mid-describe, swallow the
    // late paragraph — the user has moved on.
    if (pathScoutActive) {
      if (res.ok) {
        describeLatencyMs = res.result.latencyMs;
        announce(res.result.description, { interrupt: true, dedupeMs: 0 });
      } else {
        announce(res.spokenError, { interrupt: true });
      }
      // Let the description finish speaking before OpenPath guidance
      // (which announces with interrupt) is allowed to resume — a
      // paragraph takes 10-20 s to speak and must not be cut off.
      await waitForSpeechEnd();
    }
    describeBusy = false;
    if (pathScoutActive && !pathScoutLoopHandle) {
      pathScoutLoopHandle = setTimeout(() => void runPathScoutLoop(), 1000);
    }
  }

  /** Registration round-trips through the Meta AI app and bounces back
   *  via the pharos:// link. The old button fired it and IGNORED the
   *  result -- even successful registration never reconnected. Now:
   *  register -> re-probe -> announce -> auto-connect. */
  async function finishGlassesSetup(): Promise<void> {
    // Re-registering UNDER a live session wrecks the stream; if we're
    // already up, this button press is a misunderstanding, not a request.
    if (glassesStatus === "streaming" || glassesStatus === "connected" ||
        glassesStatus === "connecting") {
      announce("Glasses are already set up and connected.", { interrupt: true });
      return;
    }
    announce("Opening Meta AI to register your glasses.", { interrupt: true });
    await startGlassesRegistration();
    await retryGlassesConnect("after registration");
  }

  /** Recovery paths must restart the scan pipeline (it's what starts the
   *  stream), but startGlassesScanning no-ops while pathScoutActive is
   *  stale-true from before the drop — stop cleanly first. */
  async function restartGlassesScanning(): Promise<void> {
    if (pathScoutActive) {
      if (pathScoutLoopHandle) {
        clearTimeout(pathScoutLoopHandle);
        pathScoutLoopHandle = null;
      }
      await pathScoutStopCamera();
      pathScoutActive = false;
    }
    await startGlassesScanning();
  }

  async function retryGlassesConnect(context: string): Promise<void> {
    glassesAvail = await safeGlassesAvailability();
    if (!glassesAvail.supported) return;
    // Do NOT pre-judge registration here: right after the Meta AI approval
    // the state lags a few seconds, and the native connect() already waits
    // it out (and emits needsRegistration only when truly unregistered).
    announce("Connecting to your glasses.", { dedupeMs: 2000 });
    const conn = await connectGlasses();
    if (!conn.ok) {
      glassesAvail = await safeGlassesAvailability();
      if (glassesAvail.registered === false) glassesStatus = "needsRegistration";
      announce(
        conn.error ?? `Could not connect to the glasses ${context}.`,
        { interrupt: true },
      );
      return;
    }
    // Connected via a recovery path (setup return, visibility retry,
    // repair button): the stream only starts once a scan consumer
    // exists, so (re)start scanning here — otherwise the status sticks
    // at "connected" and never reaches "streaming" until the user
    // toggles glasses mode off and on.
    if (glassesMode && running) void restartGlassesScanning();
  }

  /** Wedged-state recovery: tear down, clear this app's Meta AI
   *  registration, run the approval hand-off again, then connect. */
  async function reconnectGlasses(): Promise<void> {
    announce("Repairing the glasses connection. Opening Meta AI to re-approve Pharos.", {
      interrupt: true,
    });
    // Stop the scan pipeline BEFORE tearing registration down — a live
    // scan consumer under a re-registration leaves half the stack
    // pointing at dead objects.
    if (pathScoutActive) {
      if (pathScoutLoopHandle) {
        clearTimeout(pathScoutLoopHandle);
        pathScoutLoopHandle = null;
      }
      await pathScoutStopCamera();
      pathScoutActive = false;
    }
    const rr = await reregisterGlasses();
    if (!rr.ok) {
      announce(rr.error ?? "Re-registration failed. Check the glasses are connected in Meta AI.", {
        interrupt: true,
      });
      return;
    }
    await retryGlassesConnect("after re-registration");
  }

  /** Silent re-entry restore: the user already chose glasses mode, and a
   *  tab visit is not a mode change — no "Glasses mode on" speech, no
   *  connect fanfare. The status watcher announces "connected and
   *  streaming" when it actually happens, and the convergence effect
   *  below starts scanning once a trip is running. */
  async function restoreGlassesMode(): Promise<void> {
    if (glassesMode) return;
    if (depthChoice === "lidar") {
      await changeDepth(depthAvail.downloaded.nano ? "nano" : "off");
    }
    if (!(await setGlassesMode(true))) return;
    glassesMode = true;
    const conn = await connectGlasses();
    if (!conn.ok) {
      glassesAvail = await safeGlassesAvailability();
      if (glassesAvail.registered === false) glassesStatus = "needsRegistration";
      if (conn.error) announce(conn.error, { interrupt: true });
    }
  }

  // Convergence rule for streaming: the stream starts only when a scan
  // consumer exists, and historically scanning was only started from
  // specific call sites (toggle, trip start, recovery) — every ordering
  // that missed those sites stranded the app at "connected". Instead:
  // whenever the state says "should be scanning but isn't", start it.
  $effect(() => {
    if (
      glassesMode &&
      running &&
      pathScoutEnabled &&
      !pathScoutActive &&
      (glassesStatus === "connected" || glassesStatus === "streaming")
    ) {
      void startGlassesScanning();
    }
  });

  async function changeGlassesMode(on: boolean): Promise<void> {
    if (glassesMode === on) return;
    if (on) {
      if (depthChoice === "lidar") {
        await changeDepth(depthAvail.downloaded.nano ? "nano" : "off");
      }
      const ok = await setGlassesMode(true);
      if (!ok) {
        announce("Could not enable glasses mode.", { interrupt: true });
        return;
      }
      glassesMode = true;
      localStorage.setItem("pharos.glassesMode", "1");
      announce("Glasses mode on. Connecting to your glasses.", {
        dedupeMs: 1000,
      });
      // Await the connect and SPEAK any failure -- a silent no-stream
      // state is indistinguishable from a hang for a blind user.
      const conn = await connectGlasses();
      if (!conn.ok) {
        const availability = await safeGlassesAvailability();
        glassesAvail = availability;
        if (availability.registered === false) {
          glassesStatus = "needsRegistration";
        }
        announce(
          conn.error ??
            "Could not connect to the glasses. Check they are paired in the Meta AI app.",
          { interrupt: true },
        );
      }
    } else {
      glassesMode = false;
      localStorage.setItem("pharos.glassesMode", "0");
      await setGlassesMode(false);
      announce("Glasses mode off.", { dedupeMs: 1000 });
    }
    // Rebind the scan camera to the new source if a scan session is live.
    if (pathScoutActive) {
      await pathScoutStopCamera();
      pathScoutActive = false;
      if (pathScoutLoopHandle) { clearTimeout(pathScoutLoopHandle); pathScoutLoopHandle = null; }
      if (glassesMode && running) void startGlassesScanning();
    } else if (glassesMode && running) {
      void startGlassesScanning();
    }
  }

  /** Continuous scanning in glasses mode: no lift gesture -- the glasses
   *  face where the walker faces. */
  async function startGlassesScanning(): Promise<void> {
    if (pathScoutActive || !pathScoutEnabled) return;
    pathScoutActive = true;
    resetGuidancePolicy();
    try {
      await pathScoutStartCamera(PATH_SCOUT_INTERVAL_MS);
      pathScoutLoopHandle = setTimeout(
        () => void runPathScoutLoop(),
        PATH_SCOUT_FIRST_DELAY_MS,
      );
    } catch {
      pathScoutActive = false;
    }
  }

  function retuneDrift(newDrift: number): void {
    if (!trip) return;
    navDriftFt = newDrift;
    const crossingsAlongFt = (trip.crossings ?? []).map(
      (c) => c.distanceAlongRouteFt,
    );
    const tune = tuneDP(trip.route.coords, newDrift, {
      stepFt: 20,
      turnGain: TURN_GAIN,
      cornerThresholdDeg: CORNER_ANCHOR_DEG,
      anchorsAlongFt: [
        ...(trip.forks ?? []).map((f) => f.distanceAlongRouteFt),
        ...crossingsAlongFt,
      ],
    });
    const beaconKinds = classifyBeacons(tune.result.indices, 20, crossingsAlongFt);
    trip = { ...trip, tune, beaconKinds, driftBudgetFt: newDrift };
    void saveCurrentTrip(trip);
    // The map retunes live on every slider tick, but SPEECH waits until
    // the drag settles -- announcing every intermediate position buries
    // the final answer under a stream of half-slid values.
    if (driftAnnounceTimer) clearTimeout(driftAnnounceTimer);
    const count = tune.beaconCount;
    driftAnnounceTimer = setTimeout(() => {
      driftAnnounceTimer = null;
      announce(`${count} beacons at ${newDrift} feet drift.`, { dedupeMs: 500 });
    }, 600);
  }

  async function changeDepth(
    choice: "off" | "lidar" | DepthVariant,
  ): Promise<void> {
    if (depthChoice === choice) return;
    if (choice === "off") {
      depthChoice = "off";
      depthSource = "none";
      depthLatencyMs = null;
      await setDepthEnabled(false);
      announce("Depth off.", { dedupeMs: 1000 });
      return;
    }
    if (choice === "lidar") {
      const ok = await setDepthEnabled(true, undefined, "lidar");
      if (ok) {
        depthChoice = "lidar";
        depthLatencyMs = null;
        announce("Depth on, LiDAR.", { dedupeMs: 1000 });
      }
      return;
    }
    if (!depthAvail.downloaded[choice]) return; // button should be disabled
    // Explicit variant choice FORCES the NN even on LiDAR phones -- the
    // point is comparing the models against LiDAR in the field.
    const ok = await setDepthEnabled(true, choice, "nn");
    if (ok) {
      depthChoice = choice;
      depthLatencyMs = null;
      announce(`Depth on, ${choice} model.`, { dedupeMs: 1000 });
    } else {
      announce("Depth model could not load. Try re-downloading it.", {
        interrupt: true,
      });
    }
  }

  async function downloadDepth(variant: DepthVariant): Promise<void> {
    if (depthDownloading) return;
    depthDownloading = variant;
    const size = DEPTH_VARIANTS.find((v) => v.id === variant)?.mb ?? "?";
    announce(`Downloading the ${variant} depth model, ${size} megabytes.`, {
      interrupt: true,
    });
    let lastPct = 0;
    const ok = await downloadDepthModel(variant, (frac) => {
      const step = progressStep(frac, lastPct);
      if (step != null) {
        lastPct = step;
        announce(`Download ${step} percent.`, { dedupeMs: 4000 });
      }
    });
    depthDownloading = null;
    depthAvail = await safeDepthAvailability();
    if (ok) {
      announce(`${variant} depth model ready.`, { interrupt: true });
      await changeDepth(variant);
    } else {
      announce("Download failed. Check your connection and try again.", {
        interrupt: true,
      });
    }
  }

  async function changeDescriberModel(m: DescriberModelId): Promise<void> {
    if (describerModel === m) return;
    if (await setDescriberModel(m)) {
      describerModel = m;
      localStorage.setItem("pharos.describerModel", m);
      describeAvail = await safeDescribeAvailability();
      announce(
        m === "fastvlm05b" ? "FastVLM model, research build." : "SmolVLM model.",
        { dedupeMs: 1000 },
      );
    }
  }

  async function downloadDescriber(): Promise<void> {
    if (describeDownloading) return;
    describeDownloading = true;
    const size = describerModel === "fastvlm05b"
      ? "one point eight gigabytes"
      : "six hundred megabytes";
    announce(
      `Downloading the scene describer. It is ${size}; Wi-Fi is recommended. I will announce progress.`,
      { interrupt: true },
    );
    let lastPct = 0;
    const ok = await downloadModel((frac) => {
      const step = progressStep(frac, lastPct);
      if (step != null) {
        lastPct = step;
        announce(`Download ${step} percent.`, { dedupeMs: 4000 });
      }
    }, describerModel);
    describeDownloading = false;
    if (ok) {
      describeAvail = await safeDescribeAvailability();
      announce("Scene describer ready. Lift the phone and press Describe scene.", {
        interrupt: true,
      });
    } else {
      announce("Download failed. Check your connection and try again.", {
        interrupt: true,
      });
    }
  }

  function teardownPathScout(): void {
    if (describeTicker) {
      clearInterval(describeTicker);
      describeTicker = null;
    }
    if (postureWatcher) {
      postureWatcher.stop();
      postureWatcher = null;
    }
    if (pathScoutLoopHandle) {
      clearTimeout(pathScoutLoopHandle);
      pathScoutLoopHandle = null;
    }
    if (pathScoutActive) {
      pathScoutActive = false;
      void pathScoutStopCamera();
    }
    pathScoutPreviewSrc = null;
  }

  function nextBeacon(): LonLat | null {
    if (!trip) return null;
    const beacons = trip.tune.result.beacons;
    if (beaconIdx >= beacons.length) return null;
    return beacons[beaconIdx];
  }

  // Map-matching blend: lerp the raw GPS reading toward its projection
  // on the route polyline as accuracy degrades. The route is a strong
  // prior in dense urban areas where GPS routinely drifts 50+ ft
  // sideways. We refuse to snap when the raw position is genuinely
  // far off the polyline -- the user really has wandered, and lying
  // about that would suppress legitimate off-route detection.
  function effectiveUserPos(
    raw: LonLat,
    footPos: LonLat,
    accuracyM: number | null,
    offRouteFt: number,
  ): LonLat {
    return snapBlendPos(raw, footPos, accuracyM, offRouteFt, snapToRoute).pos;
  }

  // ------------------------------------------------------------------ //
  // Steps fallback plumbing                                            //
  // ------------------------------------------------------------------ //

  function noteStepsSource(next: "gps" | "steps" | "none"): void {
    if (next === stepsSource) return;
    const prev = stepsSource;
    stepsSource = next;
    if (!running) return;
    if (next === "steps") {
      announce("GPS weak. Following your steps.", { dedupeMs: 10000 });
    } else if (next === "gps" && prev !== "gps") {
      announce("GPS restored.", { dedupeMs: 10000 });
    } else if (next === "none" && prev === "steps") {
      announce("GPS lost. Position may be stale.", { dedupeMs: 10000 });
    }
  }

  /** Run one fusion step; returns a substituted on-route position when
   *  the steps estimate should drive navigation this instant. */
  function stepsFusionTick(nowMs: number): LonLat | null {
    if (!stepsFallback || !trip || !routeCumFt.length) return null;
    const prevScale = stepsState.strideScale;
    const r = fuseAlongRoute(stepsState, lastGpsProj, pedoTotalFt, nowMs);
    stepsState = r.state;
    if (Math.abs(r.state.strideScale - prevScale) > 0.001) {
      localStorage.setItem("pharos.strideScale", String(r.state.strideScale));
    }
    noteStepsSource(r.source);
    if (r.source === "steps" && r.alongFt != null) {
      return pointAtAlongFt(trip.route.coords, routeCumFt, r.alongFt);
    }
    return null;
  }

  async function changeStepsFallback(on: boolean): Promise<void> {
    if (stepsFallback === on) return;
    if (on) {
      const ok = await startPedometer();
      if (!ok) {
        announce("Could not start step tracking. Check Motion permission in Settings.", {
          interrupt: true,
        });
        return;
      }
      pedoTotalFt = 0;
      stepsState = initialStepsState(storedStrideScale());
      pedoHandle = await watchPedometer((s) => {
        pedoTotalFt = s.totalFt;
        testSession?.step({ totalFt: s.totalFt, atMs: s.atMs });
      });
      stepsFallback = true;
      localStorage.setItem("pharos.stepsFallback", "1");
      announce("Steps fallback on. Your walked distance fills GPS gaps.", {
        dedupeMs: 1000,
      });
    } else {
      stepsFallback = false;
      localStorage.setItem("pharos.stepsFallback", "0");
      await stopPedometer();
      void pedoHandle?.remove();
      pedoHandle = null;
      stepsSource = "gps";
      announce("Steps fallback off.", { dedupeMs: 1000 });
    }
  }

  // Dropout ticker: when no fix arrives at all, nothing upstream runs —
  // this drives the steps estimate through the same update() path.
  $effect(() => {
    if (running && stepsFallback) {
      if (!stepsTicker) {
        stepsTicker = setInterval(() => {
          const nowMs = Date.now();
          if (lastGpsProj && nowMs - lastGpsProj.atMs <= 3500) return;
          const sub = stepsFusionTick(nowMs);
          if (sub && heading) {
            const hd = effectiveHeadingDeg(heading);
            if (hd != null) update(sub, hd, true);
          }
        }, 1500);
      }
    } else if (stepsTicker) {
      clearInterval(stepsTicker);
      stepsTicker = null;
    }
    return () => {
      if (stepsTicker) {
        clearInterval(stepsTicker);
        stepsTicker = null;
      }
    };
  });

  // `update()` runs on every position AND heading fix so the audio pose
  // and on-screen direction stay smooth at ~30 Hz. The debounced
  // navigation logic (crossing, off-route, backtrack, arrival) MUST only
  // run on real GPS fixes (~1-4 Hz) -- otherwise the per-update counters
  // tick at heading rate and the "3-fix" debounces collapse to ~100 ms,
  // causing rapid-fire snap-backs that interrupt their own TTS.
  function update(
    pos: LonLat,
    headingDeg: number,
    isPositionFix: boolean,
    // Test mode only (T2.2): `pos` is the selected GPS strategy's output and
    // this is the position today's app would use. Off-route and backtrack
    // keep running on it (plan ground rule 5); omitted = today's behaviour.
    rawForSafety?: LonLat,
  ): void {
    if (!trip || !engine) return;

    // On the very first GPS fix of a trip, align the target beacon to the
    // user's actual position along the route. Without this, a user who
    // begins already standing at a later beacon gets routed back to
    // beacon 1. Runs once (startSynced), only on a real position fix.
    if (isPositionFix && !startSynced) {
      startSynced = true;
      syncStartBeacon(pos);
    }

    const target = nextBeacon();
    if (!target) return;

    // Project the raw GPS reading onto the route polyline once. The
    // projection drives both the snap-to-route blend below AND the
    // raw-vs-route safety checks (crossings, off-route, backtrack)
    // further down -- those need the *raw* offset, not the snapped one,
    // or off-route detection would silently never fire under snap.
    // Continuity prior: last on-route projection, or the current target
    // beacon's along-position before we have one (fresh trip / resume).
    const prior = lastProjAlongFt ?? beaconAlongFts[beaconIdx] ?? null;
    const proj = routeCumFt.length
      ? projectPointOntoPolylineFt(pos, trip.route.coords, routeCumFt, prior)
      : null;

    // Effective navigation position: raw GPS in good conditions, blended
    // toward the polyline as accuracy degrades. Drives audio pose,
    // distance/bearing display, arrival check, and the on-screen user
    // dot so what the user hears matches what the engine believes.
    // Test mode: the strategy already produced the navigation position
    // (snap-blend = this same blend), so it is used as-is.
    const effPos = rawForSafety !== undefined
      ? pos
      : proj
        ? effectiveUserPos(pos, proj.foot, position?.accuracyM ?? null, proj.offRouteFt)
        : pos;
    userMapPos = effPos;

    const d = haversineFt(effPos, target);
    distanceFt = d;
    const targetBearing = bearingDeg(effPos, target);
    let diff = targetBearing - headingDeg;
    diff = ((diff + 540) % 360) - 180;
    bearingDiff = diff;
    if (testTick && isPositionFix) {
      const along = beaconAlongFts[beaconIdx];
      const onRoute = proj != null && proj.offRouteFt <= SNAP_MAX_OFFROUTE_FT;
      testTick.ran = true;
      testTick.targetIdx = beaconIdx;
      testTick.navProj = proj ? { alongFt: proj.distanceAlongRouteFt, offRouteFt: proj.offRouteFt } : null;
      testTick.eff = effPos;
      testTick.distFt = d;
      testTick.aheadFt = onRoute && along != null ? along - proj.distanceAlongRouteFt : null;
      testTick.targetBearing = targetBearing;
      testTick.bearingDiff = diff;
      testTick.headingDeg = headingDeg;
    }

    // Heading-trust dimming (set by effectiveHeadingDeg just before this
    // tick): full volume on a real source, softened on hold-last.
    engine.setHeadingConfidence(headingConfidence);
    engine.setUserPose(effPos, target, headingDeg);

    // On-path vibration: click when the facing enters the aligned cone.
    maintainAlignedHaptic(diff);

    // Everything below this line depends on a NEW position; skip on
    // heading-only updates so the debounced safety logic isn't ticked
    // ~30x per second by the gyro/magnetometer stream.
    if (!isPositionFix) return;

    // Feed GPS accuracy into the audio engine so the spatial cue gets
    // attenuated when the fix is unreliable -- avoids "audio confidently
    // pointing at noise" when the user is indoors / urban canyon.
    if (position?.accuracyM != null) {
      engine.setGpsAccuracy(position.accuracyM);
    }

    // Track furthest forward progress (position fixes only, on-route) so the
    // backtrack hysteresis below can tell a real regression from transition
    // jitter.
    if (proj && proj.offRouteFt <= SNAP_MAX_OFFROUTE_FT) {
      maxAlongFt = Math.max(maxAlongFt, proj.distanceAlongRouteFt);
      // Only on-route fixes update the continuity prior: a far-off-route
      // projection is a guess, and dragging the prior with it could latch
      // onto the wrong pavement copy when the user rejoins the route.
      lastProjAlongFt = proj.distanceAlongRouteFt;
      userAlongFt = proj.distanceAlongRouteFt;
    }

    checkCrossings(proj);
    checkHazards(proj);
    checkWaypoints(proj, effPos);
    // Safety checks on the raw position in test mode, with their own prior
    // (raw-only history), so the selected strategy cannot move them.
    const safetyProj = rawForSafety !== undefined && routeCumFt.length
      ? projectPointOntoPolylineFt(
          rawForSafety, trip.route.coords, routeCumFt,
          // Before any raw history: the beacon raw GPS would target at the
          // start (today's start rule on the raw fix), not beaconIdx, which
          // follows the selected strategy. Equal to today's prior under raw.
          lastSafetyAlongFt ?? beaconAlongFts[startBeaconFor(rawForSafety)?.idx ?? 0] ?? null,
        )
      : proj;
    if (rawForSafety !== undefined && safetyProj && safetyProj.offRouteFt <= SNAP_MAX_OFFROUTE_FT) {
      lastSafetyAlongFt = safetyProj.distanceAlongRouteFt;
    }
    if (testTick && rawForSafety !== undefined && safetyProj) {
      testTick.safetyProj = { alongFt: safetyProj.distanceAlongRouteFt, offRouteFt: safetyProj.offRouteFt };
    }
    checkOffRoute(safetyProj);
    checkBacktrack(safetyProj);

    const isFinal = beaconIdx === totalBeacons - 1;
    const confirmed = isFinal
      ? d <= arrivalRadiusFt && finalArrivalAllowed(proj)
      : checkTurnBubbles(proj, d);
    if (testTick) {
      testTick.confirmed = confirmed;
      testTick.final = isFinal;
    }
    if (confirmed) {
      missedBeaconCount = 0;
      if (testSession) {
        testEvent("beacon_confirmed", {
          rule: isFinal
            ? "final"
            : turnCues === "precise" && proj != null && proj.offRouteFt <= SNAP_MAX_OFFROUTE_FT
              ? "along"
              : "circle",
          hits: arrivalConfirmer.state.hits,
        });
      }
      if (isFinal) {
        arrived = true;
        testEvent("arrived", { finalIdx: beaconIdx });
        engine.playFinal();
        void finalHaptic();
        announce(
          trip.roundtrip || loopLike
            ? "You have arrived back where you started."
            : "You have arrived at your destination.",
          { interrupt: true },
        );
        void stop();
      } else {
        // Collapse dense beacons inside one (possibly large) GPS radius into
        // a single advance + announcement instead of chattering one beacon
        // per fix: fast-forward to the first beacon still ahead of the user.
        const userAlongFt = proj?.distanceAlongRouteFt ?? null;
        const confirmedTurn = beaconTurnList[beaconIdx] ?? null;
        const confirmedIdx = beaconIdx;
        // Only beacons the walker is already AT (along the route) count as
        // reached too; skipping everything inside the arrival radius ahead
        // jumped the target 30-50 ft forward in poor GPS.
        let landed = beaconIdx + 1;
        if (userAlongFt != null) {
          while (
            landed < totalBeacons - 1 &&
            beaconAlongFts[landed] <= userAlongFt + INNER_ALONG_FT
          ) {
            landed++;
          }
        }
        if (testSession && landed > beaconIdx + 1) {
          testEvent("beacons_skipped", { from: beaconIdx, landed });
        }
        beaconIdx = landed;
        armedIdx = -1;
        approachAnnouncedIdx = -1;
        // Clear any in-flight backtrack candidate so a counter that was
        // accumulating against the just-passed beacon doesn't immediately
        // snap us back. Without this, a user who lingers in the overlap
        // zone between two beacons can hear "Beacon N" then "Returning
        // to beacon N" within a few seconds.
        backtrackCandidate = null;
        engine.playArrival();
        void arrivalHaptic();
        // Speak the count only if we've travelled far enough since the last
        // spoken beacon (or we can't tell where we are). Tightly-clustered
        // beacons still chime + advance above, but stay verbally silent so the
        // spatial audio guidance between them isn't buried under a barrage of
        // "Beacon N of M". See MIN_BEACON_ANNOUNCE_GAP_FT. Exception: a
        // CROSSING beacon (the next target sits at a street crossing) always
        // speaks its safety clause, gap or no gap -- the crossing warning
        // pipeline gives the timed advance notice, this labels the spot.
        const landedAlongFt = beaconAlongFts[beaconIdx] ?? userAlongFt ?? null;
        const nextIsCrossing = trip.beaconKinds?.[beaconIdx] === "crossing";
        // "Turn left now." leads the announcement when the confirmed beacon
        // was a manoeuvre (precise cues only); it always speaks, dense
        // cluster or not -- the turn is the point.
        const turnNow =
          turnCues === "precise" && confirmedTurn && confirmedTurn.kind !== "straight"
            ? `${sentence(confirmedTurn.phrase)} now. `
            : "";
        if (turnNow) {
          testEvent("turn_now", {
            confirmedIdx: confirmedIdx,
            kind: confirmedTurn!.kind,
            phrase: confirmedTurn!.phrase,
          });
        }
        if (nextIsCrossing) {
          if (landedAlongFt != null) lastBeaconAnnounceAlongFt = landedAlongFt;
          announce(
            `${turnNow}Beacon ${beaconIdx} of ${totalBeacons - 1}. Road crossing ahead — use caution.`,
            { interrupt: true, dedupeMs: 4000 },
          );
        } else if (
          turnNow ||
          landedAlongFt == null ||
          landedAlongFt - lastBeaconAnnounceAlongFt >= MIN_BEACON_ANNOUNCE_GAP_FT
        ) {
          if (landedAlongFt != null) lastBeaconAnnounceAlongFt = landedAlongFt;
          announce(
            `${turnNow}Beacon ${beaconIdx} of ${totalBeacons - 1}.`,
            turnNow ? { interrupt: true, dedupeMs: 4000 } : { dedupeMs: 4000 },
          );
        }
      }
    } else {
      checkMissedBeacon(proj);
    }
  }

  // Missed-beacon self-heal (see MISSED_BEACON_FIXES). Only runs when the
  // current fix did NOT arrive: if we're near the route but our projection
  // is more than one arrival radius past the target for several consecutive
  // fixes, the target was bypassed outside its radius. Fast-forward to the
  // first beacon still ahead so the audio leads forward again instead of
  // pointing at a beacon behind the user.
  function checkMissedBeacon(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
  ): void {
    if (!proj || !beaconAlongFts.length) {
      missedBeaconCount = 0;
      return;
    }
    // Final beacon never self-heals, and a projection this far off the
    // polyline is unreliable (could land on a doubled-back stretch).
    if (beaconIdx >= totalBeacons - 1 || proj.offRouteFt > SNAP_MAX_OFFROUTE_FT) {
      missedBeaconCount = 0;
      return;
    }
    const userAlongFt = proj.distanceAlongRouteFt;
    if (userAlongFt - beaconAlongFts[beaconIdx] <= arrivalRadiusFt) {
      missedBeaconCount = 0;
      return;
    }
    missedBeaconCount += 1;
    if (missedBeaconCount < MISSED_BEACON_FIXES) return;
    missedBeaconCount = 0;

    const missed = beaconIdx;
    testEvent("beacon_missed", { missedIdx: missed, passedByFt: userAlongFt - beaconAlongFts[missed] });
    // Same landing rule as the arrival fast-forward: first beacon genuinely
    // ahead of the user, never past the final beacon.
    let landed = beaconIdx + 1;
    while (
      landed < totalBeacons - 1 &&
      beaconAlongFts[landed] <= userAlongFt + arrivalRadiusFt
    ) {
      landed++;
    }
    beaconIdx = landed;
    // Forward progress resumes from here; a stale backtrack candidate
    // against the missed beacon must not immediately rewind us.
    backtrackCandidate = null;
    // Beacon 0 is the start point and is never named in speech (counts run
    // 1..N-1), so skip the "passed" clause when the start itself was missed.
    announce(
      (missed >= 1 ? `Passed beacon ${missed} of ${totalBeacons - 1}. ` : "") +
        `Continuing to beacon ${landed} of ${totalBeacons - 1}.`,
      { interrupt: true, dedupeMs: 5000 },
    );
  }

  function checkCrossings(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
  ): void {
    if (!trip || !engine) return;
    if (!calloutCrossings) return; // muted in the callout menu
    const crossings = trip.crossings;
    if (!crossings || !crossings.length) return;
    if (!proj) return;

    const userAlongFt = proj.distanceAlongRouteFt;

    // If the user is currently traversing any crossing -- i.e. their
    // projection is within IN_CROSSING_FT past one of the snapped
    // crossing points -- swallow new warnings. They're in the middle
    // of a road; the last thing they need is "Crossing ahead in 30 feet"
    // for an adjacent crossing distracting them from the one they're in.
    for (const c of crossings) {
      const d = c.distanceAlongRouteFt - userAlongFt;
      if (d < 0 && d > -IN_CROSSING_FT) return;
    }

    // Warning distance scales with current walking speed so we give
    // ~8 seconds of heads-up regardless of pace, with a hard MIN floor
    // so we still fire when the user is barely moving / at a stop.
    const speedFps =
      Math.max(DEFAULT_SPEED_MPS, position?.speedMps ?? DEFAULT_SPEED_MPS) *
      FT_PER_M;
    const warnFt = Math.max(MIN_WARN_FT, speedFps * WARN_SEC);

    for (let i = 0; i < crossings.length; i++) {
      if (crossingsAnnounced.has(i)) continue;
      const c = crossings[i];
      const aheadFt = c.distanceAlongRouteFt - userAlongFt;
      if (aheadFt < -PASSED_FT) {
        // Already past it; mark seen so we don't yell about it later if
        // GPS bounces backwards.
        crossingsAnnounced.add(i);
        continue;
      }
      if (aheadFt < 0) continue;        // we're on top of it; nothing to warn about
      if (aheadFt > warnFt) break;      // remaining list is farther; sorted by along-route

      crossingsAnnounced.add(i);
      testEvent("crossing_cue", {
        crossingIdx: i,
        crossingAheadFt: aheadFt,
        warnFt,
        kind: c.kind ?? null,
      });
      announceCrossing(c, aheadFt);
      engine.playCrossing();
      void crossingHaptic();
      break;                            // one warning per update tick
    }
  }

  function announceCrossing(c: CrossingWaypoint, aheadFt: number): void {
    const ft = Math.max(0, Math.round(aheadFt));
    const parts: string[] = [];
    parts.push(ft <= 5 ? "Crossing now" : `Crossing ahead in ${ft} feet`);
    if (c.kind === "signals") parts.push("traffic signal");
    else if (c.kind === "marked") parts.push("marked");
    else if (c.kind === "unmarked") parts.push("unmarked, exercise caution");
    if (c.audibleSignal === true) parts.push("with audible signal");
    if (c.refugeIsland) parts.push("with refuge island");
    if (c.tactile === true) parts.push("with tactile paving");
    else if (c.tactile === false) parts.push("no tactile paving");
    const msg = parts.join(", ") + ".";
    announce(msg, { interrupt: true, dedupeMs: 3000 });
  }

  // Off-route detection. We rely on the perpendicular distance from the
  // user to the route polyline -- if the user is genuinely on the
  // sidewalk that the polyline tracks, this stays small even at the
  // tail of the route. Counter-debounced so a single noisy fix doesn't
  // trigger an alert.
  function offRouteThresholdFt(): number {
    const a = position?.accuracyM;
    if (a == null || !Number.isFinite(a) || a <= 0) return OFF_ROUTE_FT;
    return Math.min(
      OFF_ROUTE_MAX_FT,
      Math.max(OFF_ROUTE_FT, a * FT_PER_M * OFF_ROUTE_ACCURACY_MULTIPLIER),
    );
  }

  function checkOffRoute(
    proj: { offRouteFt: number } | null,
  ): void {
    if (!proj) return;
    if (proj.offRouteFt > offRouteThresholdFt()) {
      offRouteCount += 1;
      if (offRouteCount === OFF_ROUTE_FIXES) {
        testEvent("off_route", {
          offRouteFt: proj.offRouteFt,
          thresholdFt: offRouteThresholdFt(),
          fixes: offRouteCount,
        });
        const now = Date.now();
        if (now - lastOffRouteAnnounceAt > OFF_ROUTE_REANNOUNCE_MS) {
          lastOffRouteAnnounceAt = now;
          const ft = Math.round(proj.offRouteFt);
          announce(
            `You appear to be off route. ${ft} feet from the path.` +
              (autoReroute ? " Keep going and I will re-route." : ""),
            { interrupt: true, dedupeMs: 5000 },
          );
        }
      } else if (
        autoReroute &&
        !rerouting &&
        offRouteCount >= OFF_ROUTE_FIXES + REROUTE_AFTER_FIXES &&
        proj.offRouteFt >= REROUTE_MIN_OFF_FT &&
        (position?.accuracyM ?? Infinity) <= REROUTE_MAX_ACCURACY_M &&
        Date.now() - lastRerouteAt > REROUTE_COOLDOWN_MS
      ) {
        void rerouteFromHere("auto");
      }
    } else {
      // Only announce "back on route" if we'd previously crossed the
      // off-route threshold; otherwise this fires on every reset.
      if (offRouteCount >= OFF_ROUTE_FIXES) {
        testEvent("back_on_route", { offRouteFt: proj.offRouteFt, fixesOff: offRouteCount });
        announce("Back on route.", { dedupeMs: 5000 });
      }
      offRouteCount = 0;
    }
  }

  // Find the closest *already-passed* beacon to the user, measured by
  // distance along the route polyline (NOT haversine). Along-route
  // distance is monotonic along the path -- beacon i+1 is always
  // further along than beacon i regardless of how the polyline curves
  // or doubles back. Haversine isn't monotonic, so it can pick
  // beacon[N-2] as "nearest" when the user is genuinely between
  // beacon[N-1] and beacon[N], which then defeats the no-op guard in
  // `snapToBeacon` and causes spurious "Returning to beacon X"
  // announcements.
  function findNearestPastBeacon(
    userAlongFt: number,
  ): { idx: number; distFt: number } | null {
    if (!trip || beaconIdx === 0 || !beaconAlongFts.length) return null;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < beaconIdx; i++) {
      const d = Math.abs(userAlongFt - beaconAlongFts[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) return null;
    return { idx: bestIdx, distFt: bestDist };
  }

  // Backtrack snap-back. If the user lingers near a past beacon for
  // several consecutive fixes, rewind beaconIdx so the audio engine
  // re-targets the beacon AFTER the one they returned to. The radius
  // tracks the same adaptive arrival radius -- consistent definition
  // of "at this beacon" in both directions.
  function checkBacktrack(
    proj: { distanceAlongRouteFt: number } | null,
  ): void {
    if (!proj) return;
    // Only snap back on GENUINE regression -- well behind furthest progress.
    // During a transition the user hovers near peak progress, so jitter that
    // makes a past beacon look "nearest" no longer reverts the target; we
    // stay locked on the next beacon.
    if (maxAlongFt - proj.distanceAlongRouteFt <= arrivalRadiusFt) {
      backtrackCandidate = null;
      return;
    }
    const nearest = findNearestPastBeacon(proj.distanceAlongRouteFt);
    if (!nearest || nearest.distFt > arrivalRadiusFt) {
      backtrackCandidate = null;
      return;
    }
    if (backtrackCandidate && backtrackCandidate.idx === nearest.idx) {
      backtrackCandidate.count += 1;
    } else {
      backtrackCandidate = { idx: nearest.idx, count: 1 };
    }
    if (backtrackCandidate.count >= BACKTRACK_FIXES) {
      snapToBeacon(proj.distanceAlongRouteFt, nearest.idx);
      backtrackCandidate = null;
    }
  }

  // One-shot start alignment. If the user begins the trip already at (or
  // past) a later beacon, advance beaconIdx to the first beacon still
  // ahead of them rather than targeting beacon 1. Mirrors the backtrack
  // projection math but only ever moves forward, and only when the user
  // is actually near the route polyline (otherwise we trust beacon 1).
  /** The first beacon still ahead of `pos` (the start-alignment rule), or
   *  null when `pos` is too far off the route to trust the projection.
   *  Shared by syncStartBeacon and the test-mode safety prior's seed. */
  function startBeaconFor(pos: LonLat): { idx: number; userAlongFt: number } | null {
    if (!trip || !routeCumFt.length || !beaconAlongFts.length) return null;
    // Prior 0: on a loop (or any route that reuses pavement) the start and
    // the end project equally well from the same spot. A fresh trip begins
    // at the beginning, so the tie goes to the start copy -- otherwise the
    // user "starts" at the final beacon and is told they have arrived.
    const proj = projectPointOntoPolylineFt(pos, trip.route.coords, routeCumFt, 0);
    if (proj.offRouteFt > SNAP_MAX_OFFROUTE_FT) return null;
    const userAlongFt = proj.distanceAlongRouteFt;
    const last = totalBeacons - 1;
    let idx = 0;
    while (idx < last && beaconAlongFts[idx] < userAlongFt - PASSED_FT) idx++;
    return { idx, userAlongFt };
  }

  function syncStartBeacon(pos: LonLat): void {
    const start = startBeaconFor(pos);
    if (!trip || !start) return;
    const { idx, userAlongFt } = start;
    if (idx <= beaconIdx) return;   // already targeting this beacon or further

    beaconIdx = idx;
    // Baseline forward progress at the resumed start so backtrack hysteresis
    // is measured from here, not from along-route 0.
    maxAlongFt = userAlongFt;
    // Mute crossings, hazards and named stops that are now behind the
    // resumed start point so we don't announce things already walked past.
    if (trip.crossings && trip.crossings.length) {
      const muted = new Set<number>();
      trip.crossings.forEach((c, i) => {
        if (c.distanceAlongRouteFt <= userAlongFt + PASSED_FT) muted.add(i);
      });
      crossingsAnnounced = muted;
    }
    if (trip.hazards?.length) {
      const muted = new Set<number>();
      trip.hazards.forEach((h, i) => {
        if (h.distanceAlongRouteFt <= userAlongFt + PASSED_FT) muted.add(i);
      });
      hazardsAnnounced = muted;
    }
    if (waypointAlongFts.length) {
      const seen = new Set<number>();
      waypointAlongFts.forEach((a, i) => {
        if (a <= userAlongFt + PASSED_FT) seen.add(i);
      });
      waypointAnnounced = seen;
    }
    announce(
      `Starting from beacon ${idx} of ${totalBeacons - 1}.`,
      { dedupeMs: 4000 },
    );
  }

  function snapToBeacon(userAlongFt: number, pastIdx: number): void {
    if (!trip) return;
    const newBeaconIdx = pastIdx + 1;
    // No-op when the user is genuinely between current beacons; the
    // nearest-past-beacon is just the one immediately behind them.
    if (newBeaconIdx >= beaconIdx) return;

    testEvent("backtrack", {
      fromIdx: beaconIdx,
      toIdx: newBeaconIdx,
      pastIdx,
      maxAlongFt,
      userAlongFt,
    });
    beaconIdx = newBeaconIdx;
    // Re-baseline forward progress from here so subsequent transitions are
    // measured against the new position, not the pre-backtrack peak.
    maxAlongFt = userAlongFt;

    // Re-arm crossing announcements that are now ahead of us again, so
    // the user gets warned about them on the second approach.
    if (trip.crossings && trip.crossings.length) {
      const reArmed = new Set<number>();
      for (const i of crossingsAnnounced) {
        const c = trip.crossings[i];
        if (c.distanceAlongRouteFt <= userAlongFt + PASSED_FT) {
          // Crossing is at or behind us; keep it muted.
          reArmed.add(i);
        }
      }
      crossingsAnnounced = reArmed;
    }

    announce(
      `Returning to beacon ${pastIdx + 1} of ${totalBeacons - 1}.`,
      { interrupt: true, dedupeMs: 5000 },
    );
  }

  async function start(): Promise<void> {
    if (running || !trip) return;
    error = null;
    try {
      if (glassesMode) void connectGlasses();
      // 1. Permissions (must be from this user-gesture handler).
      await requestOrientationPermission();

      // 2. Audio context (also requires user gesture).
      engine = new AudioEngine({ mode, panMode, beaconSound, pulseHz, alignStyle });
      await engine.init();
      if (alignedCue === "only") engine.setBeaconLevel(0);
      alignedInCone = false;

      // 3. Test mode: open the session (and the native raw logger) before
      //    the sensors, so the first fix already gets a gps.jsonl seq.
      if (isTestMode()) {
        startingNav = true;
        try {
          await startTestSession();
        } finally {
          startingNav = false;
        }
      }

      // 4. Sensors.
      const handle = await startSensors();
      stopSensors = handle.stop;

      unsubPos = handle.position.subscribe((raw) => {
        if (!raw) return;
        // Precise fix: a fresh, accurate VPS position replaces raw GPS
        // (policy in lib/geoFix.ts); otherwise identical to before.
        const chosen = choosePosition(raw, vpsFix, Date.now());
        usingVpsPosition = chosen.vps;
        const p = chosen.fix;
        position = p;
        // Steps fallback: project this fix, feed the fusion, and let a
        // steps estimate override a multipath jump (a confident fix that
        // contradicts the walked distance). VPS fixes are cm-accurate and
        // never overridden.
        let navPos = p.position;
        if (stepsFallback && !chosen.vps && trip && routeCumFt.length) {
          // In test mode the raw-only prior (lastProjAlongFt follows the
          // selected strategy there); off: lastProjAlongFt, as before.
          const prior = (testSession ? lastSafetyAlongFt : null)
            ?? lastProjAlongFt ?? beaconAlongFts[beaconIdx] ?? null;
          const proj = projectPointOntoPolylineFt(
            p.position, trip.route.coords, routeCumFt, prior,
          );
          lastGpsProj = {
            alongFt: proj.distanceAlongRouteFt,
            offRouteFt: proj.offRouteFt,
            accuracyM: p.accuracyM ?? null,
            atMs: Date.now(),
          };
          const sub = stepsFusionTick(Date.now());
          if (sub) navPos = sub;
        }
        if (testSession) testTick = {};
        // Test mode (T2.2): GPS strategies turn today's position into the
        // navigation position; today's position stays the safety input.
        let rawForSafety: LonLat | undefined;
        if (testSession && testTick) {
          const r = runTestStrategies(p, navPos);
          testTick.strategies = r.outs;
          testTick.stratMs = r.ms;
          testTick.selectedPos = r.nav;
          rawForSafety = navPos;
          navPos = r.nav;
          testLastNav = { nav: navPos, raw: rawForSafety };
        }
        let skipped: string | null = "no-heading";
        if (heading) {
          const hd = effectiveHeadingDeg(heading);
          if (hd != null) {
            update(navPos, hd, true, rawForSafety);
            skipped = testTick?.ran ? null : !trip || !engine ? "no-trip" : "no-target";
          }
        }
        if (testSession && testTick?.strategies && testShadow) {
          const t0 = performance.now();
          runShadowArrival(testTick.strategies as Record<string, Record<string, number | null>>);
          testTick.stratMs = ((testTick.stratMs as number | undefined) ?? 0) + performance.now() - t0;
        }
        // Place callouts (menu-gated) during navigation: on today's position.
        nearbyTick(rawForSafety ?? navPos);
        if (testSession) logTestFix(raw, chosen.vps, p, rawForSafety ?? navPos, skipped);
      });
      unsubHeading = handle.heading.subscribe((h) => {
        if (!h) return;
        heading = h;
        if (position) {
          const hd = effectiveHeadingDeg(h);
          if (hd != null) {
            // Test mode: keep the audio on the selected strategy's position.
            if (testLastNav) update(testLastNav.nav, hd, false, testLastNav.raw);
            else update(position.position, hd, false);
          }
        }
        if (testSession) {
          const now = Date.now();
          if (now - lastTestHdgMs >= TEST_HDG_INTERVAL_MS) {
            lastTestHdgMs = now;
            testSession.hdg({ ...h, confidence: headingConfidence, headYaw: headYawDeg });
          }
        }
      });

      // 5. Optional VPS session (time-shares the camera with PathScout).
      if (preciseFixEnabled) await startPreciseFix();

      // AirPods head tracking (normal mode only): becomes the facing
      // source once the yaw offset calibrates against course/compass.
      // Resolves to null silently when no motion-capable headphones.
      if (!glassesMode) {
        headCalibrator.reset();
        headYawDeg = null;
        lastPocketHeading = null;
        void startHeadTracking((yaw, at) => {
          headYawDeg = yaw;
          headYawAtMs = at;
        }).then((h) => { headTrackHandle = h; });
      }

      // 5. Audio loop, announced by Soundscape's Route Start one-shot.
      engine.start();
      engine.playRouteStart();

      // 5. Wake lock.
      await acquireWakeLock();

      nearby = new NearbyWatcher();
      running = true;
      if (glassesMode) void startGlassesScanning();
      // Fold the crossings count into the start announcement. Plan.svelte
      // also speaks a "Route ready... N street crossings..." summary, but
      // that one races with this announcement and gets cancelled by the
      // `interrupt: true` here on fast devices. Surfacing the count here
      // guarantees it's spoken even if the Plan summary got cut off.
      const beaconCount = Math.max(0, totalBeacons - 1);
      const crossingCount = trip.crossings?.length ?? 0;
      const beaconPhrase = beaconCount === 1 ? "1 beacon" : `${beaconCount} beacons`;
      const crossingPhrase =
        crossingCount === 0
          ? "no crossings"
          : crossingCount === 1
            ? "1 crossing"
            : `${crossingCount} crossings`;
      announce(
        `Navigation started. ${beaconPhrase} and ${crossingPhrase} ahead. ` +
          `Walk to bring the audio to the centre of your hearing.`,
        { interrupt: true },
      );
    } catch (e) {
      error = `Could not start: ${(e as Error).message}`;
      announce(error, { interrupt: true });
      await stop();
    }
  }

  /** Aware-mode start: the perception session without a route. Mirrors
   *  start() minus everything that needs a beacon target -- no AudioEngine,
   *  no update() loop. Sensors feed the nearby watcher (crossings/places by
   *  proximity) and the status display; OpenPath, scene description, depth,
   *  and glasses run exactly as they do in navigation. */
  async function startAware(): Promise<void> {
    if (running || trip) return;
    error = null;
    try {
      if (glassesMode) void connectGlasses();
      // Permissions must come from this user-gesture handler.
      await requestOrientationPermission();

      const handle = await startSensors();
      stopSensors = handle.stop;
      unsubPos = handle.position.subscribe((raw) => {
        if (!raw) return;
        const chosen = choosePosition(raw, vpsFix, Date.now());
        usingVpsPosition = chosen.vps;
        position = chosen.fix;
        userMapPos = chosen.fix.position;
        nearbyTick(chosen.fix.position);
      });
      unsubHeading = handle.heading.subscribe((h) => {
        if (h) heading = h;
      });

      if (preciseFixEnabled) await startPreciseFix();
      await acquireWakeLock();

      nearby = new NearbyWatcher();
      running = true;
      if (glassesMode) void startGlassesScanning();
      announce(
        "Aware mode on. No route set. Callouts follow the menu on screen; " +
          "lift the phone to scan ahead. Plan a trip any time for beacon guidance.",
        { interrupt: true },
      );
    } catch (e) {
      error = `Could not start: ${(e as Error).message}`;
      announce(error, { interrupt: true });
      await stop();
    }
  }

  async function stop(): Promise<void> {
    running = false;
    nearby = null;
    if (headTrackHandle) {
      const h = headTrackHandle;
      headTrackHandle = null;
      void h.stop();
    }
    headYawDeg = null;
    headingConfidence = 1;
    audioHeading = null;
    if (engine) {
      await engine.stop();
      engine = null;
    }
    if (unsubPos) { unsubPos(); unsubPos = null; }
    if (unsubHeading) { unsubHeading(); unsubHeading = null; }
    if (stopSensors) { await stopSensors(); stopSensors = null; }
    teardownPathScout();
    await stopPreciseFix();
    await releaseWakeLock();
    await endTestSession(arrived ? "arrived" : "stop");
  }

  async function changePathScout(on: boolean): Promise<void> {
    pathScoutEnabled = on;
    if (on) {
      // DeviceOrientation needs an explicit grant on iOS, and this tap is a
      // user gesture, so (re)request here to guarantee the posture watcher
      // actually receives beta even if navigation start didn't get it.
      await requestOrientationPermission();
      announce(
        "OpenPath enabled. Lift the phone upright to scan ahead.",
        { dedupeMs: 1000 },
      );
    } else {
      announce("OpenPath off.", { dedupeMs: 1000 });
    }
  }

  function changePathScoutPreview(on: boolean): void {
    pathScoutPreview = on;
    if (!on) pathScoutPreviewSrc = null;
    announce(on ? "OpenPath preview on." : "OpenPath preview off.", {
      dedupeMs: 1000,
    });
  }

  function changePathScoutEngine(e: PathScoutEngine): void {
    if (pathScoutEngine === e) return;
    pathScoutEngine = e;
    pathScoutLatencyMs = null;   // stale reading belongs to the other engine
    announce(e === "onnx" ? "ONNX engine." : "Core ML engine.", {
      dedupeMs: 800,
    });
  }

  function changeMode(m: AudioMode): void {
    mode = m;
    engine?.setMode(m);
    announce(m === "continuous" ? "Continuous tone." : "Rhythmic mode.", {
      dedupeMs: 500,
    });
  }

  function changePanMode(p: PanMode): void {
    panMode = p;
    engine?.setPanMode(p);
    announce(p === "stereo" ? "Stereo panning." : "HRTF spatial panning.", {
      dedupeMs: 500,
    });
  }

  // --- Test mode (plan.md T1.2): personal field-testing tool, never shipped.
  // Flag off = no visible change: the Test fieldset stays hidden until test
  // mode is on, or until the "GPS" legend is tapped TEST_REVEAL_TAPS times
  // within TEST_REVEAL_WINDOW_MS (a hidden entry; there is no build number
  // on screen to tap). Session start/end on toggle comes with T1.5/T1.6.
  const TEST_REVEAL_TAPS = 5;
  const TEST_REVEAL_WINDOW_MS = 3000;
  const CARRY_LABELS: Record<CarryPosition, string> = {
    hand: "Hand", pocket: "Pocket", lanyard: "Lanyard",
  };
  let testRevealed = $state(false);
  let testRevealTaps: number[] = [];
  let testCarry = $state<CarryPosition>(getCarry());
  let testMotion = $state(getMotion());

  // Recording session (plan.md T1.5/T1.6). Non-null only while navigation
  // runs with test mode on; every hook below is `testSession?.` / `if
  // (testSession)`, so with the flag off nothing is built or written.
  // $state.raw: the Mark corner button shows while a session records.
  let testSession = $state.raw<TestSession | null>(null);
  let testSessionStarting = false;
  let unsubTestNet: (() => void) | null = null;
  // True while start() opens the session (running is not yet true then).
  let startingNav = false;
  // Filled by update() during a position fix while a session records; the
  // position subscriber turns it into the `fix` record after update().
  let testTick: Record<string, unknown> | null = null;
  // Heading samples go to analysis.jsonl at most this often (the full
  // compass stream is native, heading.jsonl).
  const TEST_HDG_INTERVAL_MS = 500;
  let lastTestHdgMs = 0;

  /** App settings at session start, for the `meta` record. */
  function testAppSettings(): Record<string, unknown> {
    return {
      turnCues, snapToRoute, stepsFallback, preciseFixEnabled, glassesMode,
      autoReroute, audioMode: mode, panMode, beaconSound, pulseHz, alignStyle,
      alignedCue,
    };
  }

  async function startTestSession(): Promise<void> {
    if (testSession || testSessionStarting || !trip) return;
    testSessionStarting = true;
    const s = new TestSession({
      onWarning: (m) => {
        error = m;
        announce(m, { dedupeMs: 5000 });
      },
    });
    try {
      await s.start(trip, {
        settings: testAppSettings(),
        derived: testDerived(),
      });
      // Navigation may have stopped (or test mode gone off) meanwhile.
      if (!running && !startingNav) {
        await s.end("stop");
        return;
      }
      testSession = s;
      const ts = getTestSettings();
      testStrategyId = ts.strategy;
      testShadow = ts.shadow;
      testAvgN = ts.avgN;
      testStrategies = new Map();
      testShadowTrackers = new Map();
      testLastOut = {};
      testLastNav = null;
      liveReset();
      testShare = {
        sid: s.sid,
        startedAt: Date.now(),
        endedAt: null,
        planRefs: trip?.planRef ? [trip.planRef] : [],
      };
      markCount = 0;
      clearMarkUndo();
      // Every message that passes announce()'s dedupe = one `speech` event.
      setAnnounceTap((text, info) => testEvent("speech", { text, ...info }));
      // Every server exchange during the walk = one `net` event (the full
      // request/response is in _net/<day>.jsonl under the same netId).
      unsubTestNet = activeNetCapture()?.onRecord((r) => testEvent("net", netSummary(r))) ?? null;
    } catch (e) {
      console.warn("[testLog] session start failed", e);
      announce("Test logging could not start.", { dedupeMs: 5000 });
    } finally {
      testSessionStarting = false;
    }
  }

  async function endTestSession(reason: string): Promise<void> {
    const s = testSession;
    testSession = null;
    testTick = null;
    setAnnounceTap(null);
    testStrategies = new Map();
    testShadowTrackers = new Map();
    testLastNav = null;
    unsubTestNet?.();
    unsubTestNet = null;
    clearMarkUndo();
    if (!s) return;
    const endedAt = Date.now();
    await s.end(reason);
    // Shareable only once the end record and summary.json are on disk.
    if (testShare?.sid === s.sid) testShare = { ...testShare, endedAt };
  }

  // ---- GPS strategies (T2.2): run while a test session records.
  // Saved choices (the Test card shows them before a walk starts too).
  let testStrategyId = $state<StrategyId>(getTestSettings().strategy);
  let testShadow = $state(getTestSettings().shadow);
  let testAvgN = $state<number>(getTestSettings().avgN);
  let testStrategies = new Map<StrategyId, GpsStrategy>();
  /** Each strategy's output at the last fix (for strategy_change). */
  let testLastOut: Partial<Record<StrategyId, LonLat>> = {};
  /** The last fix's navigation and safety positions (heading updates). */
  let testLastNav: { nav: LonLat; raw: LonLat } | null = null;

  function strategyFor(id: StrategyId): GpsStrategy {
    let st = testStrategies.get(id);
    if (!st) {
      st = STRATEGIES[id]({ avgN: testAvgN });
      testStrategies.set(id, st);
    }
    return st;
  }

  /** Run the selected strategy (all of them with shadow on) on one fix.
   *  `pos` is today's navigation position (after VPS and steps fusion). */
  function runTestStrategies(fix: PositionFix, pos: LonLat): {
    nav: LonLat;
    outs: Record<string, Record<string, number | null>>;
    ms: number;
  } {
    const t0 = performance.now();
    const route = trip && routeCumFt.length ? trip.route.coords : [];
    const cumFt = route.length ? routeCumFt : [];
    const prior = lastProjAlongFt ?? beaconAlongFts[beaconIdx] ?? null;
    const ctx: StrategyCtx = {
      route,
      cumFt,
      priorAlongFt: prior,
      nowMs: Date.now(),
      stepsAlongFt: pedoHandle ? pedoTotalFt : null,
      snapToRoute,
      rawProj: route.length ? projectPointOntoPolylineFt(pos, route, cumFt, prior) : null,
    };
    const sfix = { position: pos, accuracyM: fix.accuracyM, timestamp: fix.timestamp };
    const outs: Record<string, Record<string, number | null>> = {};
    let nav = pos;
    for (const id of testShadow ? STRATEGY_ORDER : [testStrategyId]) {
      const o = strategyFor(id).process(sfix, ctx);
      outs[id] = { lon: o.pos[0], lat: o.pos[1], ...o.debug };
      testLastOut[id] = o.pos;
      if (id === testStrategyId) nav = o.pos;
    }
    return { nav, outs, ms: performance.now() - t0 };
  }

  /** Switch the method driving navigation (Test card, driver). A strategy
   *  that was already running in shadow keeps its state (it is warm on this
   *  walk; a reset would jump the position back to the raw fix); a cold one
   *  starts fresh. Logged as strategy_change with both positions. */
  function changeStrategy(id: StrategyId): void {
    const from = testStrategyId;
    if (id === from) return;
    setStrategy(id);
    testStrategyId = id;
    announce(`GPS solution: ${STRATEGY_LABELS[id]}.`, { dedupeMs: 500 });
    if (!testSession) return;
    const warm = testShadow && testLastOut[id] != null;
    if (!warm) strategyFor(id).reset();
    // The old selection becomes a shadow method: its tracker starts at
    // navigation's target; the new selection is navigation itself.
    testShadowTrackers.delete(from);
    testShadowTrackers.delete(id);
    testEvent("strategy_change", {
      from,
      to: id,
      warm,
      fromPos: testLastOut[from] ?? null,
      toPos: warm ? testLastOut[id] ?? null : null,
    });
  }

  // ---- Live trajectory map (T3.2): the walk so far, for the RouteMap
  // layers. Plain arrays appended per fix; `liveVer` tells the map to draw
  // the new points. Capped at LIVE_MAX_FIXES (~2 h at 1 Hz); the oldest
  // LIVE_DROP_FIXES go in one chunk so the map seldom redraws everything.
  // The session files keep every point.
  const LIVE_MAX_FIXES = 7200;
  const LIVE_DROP_FIXES = 600;
  // $state.raw: reassigning (reset, cap) updates the map; appends don't
  // re-render anything, they bump liveVer.
  let liveRaw = $state.raw<{ pos: LonLat; acc: number }[]>([]);
  let liveTracks = $state.raw<Record<string, LonLat[]>>({});
  let liveEvents = $state.raw<{ pos: LonLat; type: string; label: string }[]>([]);
  let liveTruth = $state.raw<{ pos: LonLat; label: string; markId: number }[]>([]);
  let liveVer = $state(0);
  let followMe = $state(false);

  function liveReset(): void {
    liveRaw = [];
    liveTracks = {};
    liveEvents = [];
    liveTruth = [];
    liveVer++;
  }

  function liveFix(raw: LonLat, acc: number, outs: Record<string, Record<string, number | null>> | null): void {
    liveRaw.push({ pos: raw, acc });
    if (outs) {
      for (const [id, o] of Object.entries(outs)) {
        if (o.lon != null && o.lat != null) (liveTracks[id] ??= []).push([o.lon, o.lat]);
      }
    }
    if (liveRaw.length > LIVE_MAX_FIXES + LIVE_DROP_FIXES) {
      liveRaw = liveRaw.slice(LIVE_DROP_FIXES);
      for (const id of Object.keys(liveTracks)) {
        const t = liveTracks[id];
        liveTracks[id] = t.slice(Math.max(0, t.length - LIVE_MAX_FIXES));
      }
    }
    if (showMap) liveVer++;
  }

  function liveEvent(pos: LonLat | null | undefined, type: string, label: string): void {
    if (!pos) return;
    liveEvents.push({ pos, type, label });
    if (liveEvents.length > LIVE_MAX_FIXES) liveEvents = liveEvents.slice(LIVE_DROP_FIXES);
  }

  const earlyLabel = (ft: number | null) =>
    ft == null ? "" : ` · ${Math.round(Math.abs(ft))} ft ${ft >= 0 ? "early" : "late"}`;

  // ---- Shadow arrival confirmers (T2.3): where each non-selected method
  // WOULD confirm each beacon. Logged as shadow_confirm; never steers.
  let testShadowTrackers = new Map<StrategyId, ShadowArrivalTracker>();

  function runShadowArrival(outs: Record<string, Record<string, number | null>>): void {
    const s = testSession;
    if (!s || !trip || !totalBeacons) return;
    const route = trip.route.coords;
    const prior = lastProjAlongFt ?? beaconAlongFts[beaconIdx] ?? null;
    const env = {
      beacons: trip.tune.result.beacons,
      beaconAlongFts,
      arrivalRadiusFt,
      innerRadiusFt,
      passedFt: PASSED_FT,
      maxOffRouteFt: SNAP_MAX_OFFROUTE_FT,
      routeTotalFt,
      loopLike,
      loopMinProgress: LOOP_MIN_PROGRESS,
      precise: turnCues === "precise",
      navIdx: beaconIdx,
    };
    for (const id of STRATEGY_ORDER) {
      if (id === testStrategyId) continue; // the selected one is navigation itself
      const o = outs[id];
      if (!o || o.lon == null || o.lat == null) continue;
      let tr = testShadowTrackers.get(id);
      if (!tr) {
        tr = new ShadowArrivalTracker(beaconIdx);
        testShadowTrackers.set(id, tr);
      }
      const pos: LonLat = [o.lon, o.lat];
      const p = routeCumFt.length ? projectPointOntoPolylineFt(pos, route, routeCumFt, prior) : null;
      const c = tr.update(
        { pos, proj: p ? { alongFt: p.distanceAlongRouteFt, offRouteFt: p.offRouteFt } : null },
        env,
      );
      if (c) {
        liveEvent(pos, "shadow_confirm", `${id} · beacon ${c.beaconIdx}${earlyLabel(c.aheadFt)}`);
        s.shadowConfirm({
          strategy: id,
          beaconIdx: c.beaconIdx,
          aheadFt: c.aheadFt,
          distFt: c.distFt,
          rule: c.rule,
          navIdx: beaconIdx,
          raw: position?.position ?? null,
          pos,
        });
      }
    }
  }

  /** Shadow on: every strategy runs on every fix (logged); off: only the
   *  selected one. Strategies that start later start cold. */
  function changeShadow(on: boolean): void {
    setShadow(on);
    testShadow = on;
    testShadowTrackers = new Map();
    announce(on ? "Shadow all methods on." : "Shadow all methods off.", { dedupeMs: 500 });
  }

  /** avg-n window (3 / 5 / 8): the running avg-n restarts with it. */
  function changeAvgN(n: AvgN): void {
    setAvgN(n);
    testAvgN = n;
    testStrategies.delete("avg-n");
    delete testLastOut["avg-n"];
    announce(`Rolling average of ${n} fixes.`, { dedupeMs: 500 });
  }

  // ---- Share (T1.10): the last session, once it has ended.
  let testShare = $state<{
    sid: string;
    startedAt: number;
    endedAt: number | null;
    planRefs: string[];
  } | null>(null);
  let sharing = $state(false);
  // Live map layers: shown while test mode is on, from the first recorded
  // walk of this visit (a just-finished walk stays on the map).
  const liveOn = $derived($testModeStore && testShare != null);

  /** Zip the last test session (+ its plan and network files) and open
   *  the share sheet. `present:false` only builds the zip (driver). */
  async function shareTestSession(present = true): Promise<ShareSessionResult | null> {
    const info = testShare;
    if (!info || info.endedAt == null || sharing) return null;
    sharing = true;
    try {
      await writeSessionExports(info.sid); // GeoJSON + GPX into the zip (T4.1)
      const r = await safeShareSession(
        info.sid,
        shareExtras(info.planRefs, info.startedAt, info.endedAt),
        present,
      );
      if (!r) announce("Could not share the test log. Sharing needs the iPhone app.", { interrupt: true });
      return r;
    } finally {
      sharing = false;
    }
  }

  // ---- Mark corner (T1.8): ground-truth taps while a session records.
  let markCount = 0;
  /** The last mark, while "Undo mark" is offered (MARK_UNDO_MS). */
  let lastMark = $state<{ id: number; at: number } | null>(null);
  let markUndoTimer: ReturnType<typeof setTimeout> | null = null;

  function clearMarkUndo(): void {
    if (markUndoTimer) clearTimeout(markUndoTimer);
    markUndoTimer = null;
    lastMark = null;
  }

  /** "I am at the corner now": log a truth record measured against the
   *  nearest beacon. Returns false when no session is recording. */
  function markCorner(): boolean {
    const s = testSession;
    if (!s || !trip) return false;
    markCount += 1;
    const now = Date.now();
    s.truth(buildTruthRecord({
      markId: markCount,
      raw: position?.position ?? null,
      accM: position?.accuracyM ?? null,
      fixAgeMs: position ? Math.round(now - position.timestamp) : null,
      nav: userMapPos ?? null,
      navAlongFt: userAlongFt,
      targetIdx: beaconIdx,
      beacons: trip.tune.result.beacons,
      beaconAlongFts,
    }), now);
    clearMarkUndo();
    lastMark = { id: markCount, at: now };
    if (position) liveTruth.push({ pos: position.position, label: `mark ${markCount}`, markId: markCount });
    liveVer++;
    markUndoTimer = setTimeout(clearMarkUndo, MARK_UNDO_MS);
    void tickHaptic();
    announce("Marked.", { interrupt: true, dedupeMs: 0 });
    return true;
  }

  /** Cancel the last mark within MARK_UNDO_MS: a second truth record with
   *  undone:true (the first is kept). */
  function undoMark(): boolean {
    const s = testSession;
    const m = lastMark;
    const now = Date.now();
    if (!s || !m || now - m.at > MARK_UNDO_MS) return false;
    s.truth({ markId: m.id, undone: true, undoneAfterMs: now - m.at }, now);
    liveTruth = liveTruth.filter((t) => t.markId !== m.id);
    liveVer++;
    clearMarkUndo();
    announce("Mark undone.", { interrupt: true, dedupeMs: 0 });
    return true;
  }

  /** Trip data derived in this component (not stored on the Trip): logged
   *  in `meta` and again with each `reroute`. */
  function testDerived(): Record<string, unknown> {
    return {
      totalBeacons,
      routeTotalFt,
      beaconAlongFts: [...beaconAlongFts],
      beaconTurns: beaconTurnList,
      arrivalRadiusFt,
      innerRadiusFt,
    };
  }

  /** Log one `event` (test mode only) with the shared context plus the
   *  type's own fields. A no-op when no session is recording, so the
   *  call sites cost one null check with the flag off. */
  function testEvent(type: string, extra: Record<string, unknown> = {}): void {
    const s = testSession;
    if (!s) return;
    const ctx = testEventCtx();
    s.event(type, { ...ctx, ...extra });
    if (type === "turn_now") {
      const idx = extra.confirmedIdx as number;
      const along = beaconAlongFts[idx];
      liveEvent(ctx.nav as LonLat | null, type,
        `turn now${earlyLabel(along != null && userAlongFt != null ? along - userAlongFt : null)}`);
    } else if (type === "beacon_confirmed") {
      liveEvent(ctx.nav as LonLat | null, type, `beacon ${ctx.beaconIdx} confirmed (${extra.rule})`);
    }
  }

  /** The context every test event carries (beacon, distances, positions). */
  function testEventCtx(): EventContext {
    const along = beaconAlongFts[beaconIdx];
    return {
      beaconIdx,
      aheadFt: userAlongFt != null && along != null ? along - userAlongFt : null,
      distFt: distanceFt,
      raw: position?.position ?? null,
      nav: userMapPos ?? null,
    };
  }

  /** Build and record the `fix` record for one position fix (test mode). */
  function logTestFix(
    gps: PositionFix,
    vps: boolean,
    nav: PositionFix,
    navPos: LonLat,
    skipped: string | null,
  ): void {
    const s = testSession;
    if (!s) return;
    const t0 = performance.now();
    const tick = testTick ?? {};
    testTick = null;
    // Raw projection = the GPS fix itself; it differs from the nav
    // projection when VPS or the steps fallback replaced the position.
    const navProj = (tick.navProj as { alongFt: number; offRouteFt: number } | null) ?? null;
    let rawProj = navProj;
    if ((vps || navPos !== gps.position) && trip && routeCumFt.length) {
      const pr = projectPointOntoPolylineFt(gps.position, trip.route.coords, routeCumFt, lastSafetyAlongFt ?? lastProjAlongFt);
      rawProj = { alongFt: pr.distanceAlongRouteFt, offRouteFt: pr.offRouteFt };
    }
    const source: FixSource = vps ? "vps" : gps.raw ? "bg-native" : "web";
    liveFix(navPos, gps.accuracyM, (tick.strategies as Record<string, Record<string, number | null>> | undefined) ?? null);
    const conf = arrivalConfirmer.state;
    s.fix(gps, source, {
      raw: gps.raw ?? null,
      vps: vps ? { lon: nav.position[0], lat: nav.position[1], acc: nav.accuracyM } : null,
      nav: navPos,
      steps: stepsFallback
        ? {
            source: stepsSource,
            substituted: !vps && navPos !== gps.position,
            totalFt: pedoTotalFt,
            strideScale: stepsState.strideScale,
          }
        : null,
      // T2.2: every strategy run on this fix (all with shadow on), the one
      // driving navigation, its position, and the safety projection.
      strategies: tick.strategies ?? null,
      selected: testStrategyId,
      selectedPos: tick.selectedPos ?? null,
      safetyProj: tick.safetyProj ?? null,
      rawProj,
      navProj,
      eff: tick.eff ?? null,
      targetIdx: tick.targetIdx ?? null,
      beaconIdx,
      distFt: tick.distFt ?? null,
      aheadFt: tick.aheadFt ?? null,
      targetBearing: tick.targetBearing ?? null,
      bearingDiff: tick.bearingDiff ?? null,
      arrival: {
        radiusFt: arrivalRadiusFt,
        innerRadiusFt,
        armedIdx,
        confirmerIdx: conf.idx,
        hits: conf.hits,
        path: tick.ran ? (tick.aheadFt == null ? "circle" : "along") : null,
        confirmed: tick.confirmed ?? null,
        final: tick.final ?? null,
      },
      arrived,
      heading: {
        deg: tick.headingDeg ?? null,
        source: heading?.source ?? null,
        confidence: headingConfidence,
        headYaw: headYawDeg,
      },
      audio: engine ? engine.debugSnapshot() : null,
      skipped,
      procMs: +(performance.now() - t0 + ((tick.stratMs as number | undefined) ?? 0)).toFixed(3),
    });
  }

  function testRevealTap(): void {
    const now = Date.now();
    testRevealTaps = [...testRevealTaps.filter((t) => now - t < TEST_REVEAL_WINDOW_MS), now];
    if (testRevealTaps.length >= TEST_REVEAL_TAPS && !testRevealed) {
      testRevealed = true;
      testRevealTaps = [];
      announce("Test settings shown.", { dedupeMs: 500 });
    }
  }

  // Flag flipped while navigating (Test card or the Simulator driver):
  // start or end the recording session. At mount `running` is false, so
  // the immediate first call does nothing.
  const unsubTestMode = testModeStore.subscribe((on) => {
    if (!running) return;
    if (on) void startTestSession();
    else {
      testEvent("test_mode_off");
      void endTestSession("test_mode_off");
    }
  });
  onDestroy(unsubTestMode);

  function changeTestMode(on: boolean): void {
    // Keep the card on screen after "Off" so it doesn't vanish under the tap.
    testRevealed = true;
    setTestMode(on);
    announce(on ? "Test mode on." : "Test mode off.", { dedupeMs: 500 });
  }

  function changeCarry(c: CarryPosition): void {
    testCarry = c;
    setCarry(c);
    announce(`Carry position: ${CARRY_LABELS[c]}.`, { dedupeMs: 500 });
  }

  function changeTestMotion(on: boolean): void {
    testMotion = on;
    setMotion(on);
    announce(on ? "Motion sensors will be recorded from the next walk." : "Motion sensors off.",
      { dedupeMs: 500 });
  }

  function changeSnap(on: boolean): void {
    snapToRoute = on;
    announce(on ? "Snap to route enabled." : "Raw GPS.", { dedupeMs: 500 });
  }

  function changeBeaconSound(s: BeaconSound): void {
    beaconSound = s;
    engine?.setBeaconSound(s);
    const labels: Record<BeaconSound, string> = {
      tone: "Tone beacon.",
      sonar: "Sonar beacon.",
      tick: "Tick beacon.",
      classic: "Classic beacon.",
      mallet: "Mallet beacon.",
      new: "New beacon.",
      ping: "Ping beacon.",
      signal: "Signal beacon.",
    };
    announce(labels[s], { dedupeMs: 500 });
  }

  function changeAlignStyle(s: AlignStyle): void {
    if (alignStyle === s) return;
    alignStyle = s;
    localStorage.setItem("pharos.alignStyle", s);
    engine?.setAlignStyle(s);
    announce(
      s === "inverted"
        ? "Inverted beacon: calm on path, insistent off path."
        : "Standard beacon: brightest when facing it.",
      { dedupeMs: 500 },
    );
  }

  function changeAlignedCue(m: AlignedCueMode): void {
    if (alignedCue === m) return;
    alignedCue = m;
    localStorage.setItem("pharos.alignedCue", m);
    engine?.setBeaconLevel(m === "only" ? 0 : 1);
    // Re-arm the cone so enabling mid-alignment gives immediate feedback.
    alignedInCone = false;
    const labels: Record<AlignedCueMode, string> = {
      off: "On-path vibration off.",
      on: "On-path vibration on.",
      only: "Vibration only: beacon sound muted, chimes stay on.",
    };
    announce(labels[m], { dedupeMs: 500 });
  }

  // Live-update the engine as the slider moves (oninput). The audible rate
  // change is the feedback while dragging -- deliberately NO spoken
  // announcement here, or it would read out every value the slider passes.
  function setPulseRateLive(hz: number): void {
    pulseHz = hz;
    engine?.setPulseRate(hz);
  }

  // Speak only the value the user lands on (onchange fires once, on release).
  function announcePulseRate(hz: number): void {
    announce(`Rate ${hz.toFixed(1)} per second.`, { dedupeMs: 300 });
  }

  function changeSpeech(on: boolean): void {
    speechOn = on;
    // Set first so that when turning OFF, the confirmation below is suppressed
    // (aria-live still carries it); when turning ON it speaks normally.
    setSpeechEnabled(on);
    announce(on ? "Voice announcements on." : "Voice announcements off.", {
      dedupeMs: 300,
    });
  }

  onDestroy(() => { void stop(); });

  // Simulator driver (VITE_SIMTEST=1 builds only; see lib/simTest.ts): the
  // same start/stop the buttons call, plus a state snapshot for dump-state.
  if (__SIMTEST__) {
    let unregisterSim: (() => void) | null = null;
    let simDestroyed = false;
    void import("./lib/simTest").then((m) => {
      if (simDestroyed) return;
      unregisterSim = m.registerSimHooks({
        start: () => start(),
        stop: () => stop(),
        markCorner: () => markCorner(),
        shareSession: (present) => shareTestSession(present),
        setStrategy: (id) => changeStrategy(id as StrategyId),
        setShadow: (on) => changeShadow(on),
        setAvgN: (n) => changeAvgN(n as AvgN),
        setMap: (on, follow) => {
          showMap = on;
          if (follow != null) followMe = follow;
          liveVer++;
        },
        undoMark: () => undoMark(),
        navState: () => ({
          running, arrived, beaconIdx, totalBeacons, error,
          autoStarted, distanceFt,
          testSid: testSession?.sid ?? null,
          strategy: testStrategyId,
          shadow: testShadow,
          avgN: testAvgN,
          showMap,
          followMe,
          liveFixes: liveRaw.length,
        }),
      });
    });
    onDestroy(() => {
      simDestroyed = true;
      unregisterSim?.();
    });
  }

  /**
   * Two-bubble confirmation for a non-final beacon. Returns true when the
   * beacon counts as reached. Side effects: the approach cue and the
   * "coming up" cue, each once per beacon. In "standard" mode this is the
   * plain outer-radius test the app always had.
   */
  function checkTurnBubbles(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
    d: number,
  ): boolean {
    if (turnCues !== "precise") return d <= arrivalRadiusFt;
    const idx = beaconIdx;
    const turn = beaconTurnList[idx] ?? null;
    const along = beaconAlongFts[idx];
    const onRoute = proj != null && proj.offRouteFt <= SNAP_MAX_OFFROUTE_FT;
    const aheadFt = onRoute && along != null ? along - proj.distanceAlongRouteFt : null;
    const speaksTurn = turn != null && turn.kind !== "straight";

    // 1. Approach cue, once, while still outside the outer bubble.
    if (speaksTurn && approachAnnouncedIdx !== idx && aheadFt != null) {
      const speedFps =
        Math.max(DEFAULT_SPEED_MPS, position?.speedMps ?? DEFAULT_SPEED_MPS) * FT_PER_M;
      const approachFt = Math.max(APPROACH_MIN_FT, speedFps * APPROACH_SEC);
      if (aheadFt > arrivalRadiusFt && aheadFt <= approachFt) {
        approachAnnouncedIdx = idx;
        testEvent("approach_cue", { turnIdx: idx, kind: turn.kind, cueAheadFt: aheadFt, approachFt });
        announce(`${sentence(turn.phrase)} in about ${roundFt(aheadFt)} feet.`, {
          dedupeMs: 4000,
        });
      }
    }

    // 2. Outer bubble: arm. Approach history: along the route the user must
    //    arrive from behind the beacon (a fix that jumps in from past it does
    //    not arm). Without a usable projection, proximity alone arms, as before.
    const inOuter =
      d <= arrivalRadiusFt || (aheadFt != null && Math.abs(aheadFt) <= arrivalRadiusFt);
    if (inOuter && armedIdx !== idx && (aheadFt == null || aheadFt >= -PASSED_FT)) {
      armedIdx = idx;
      if (speaksTurn) {
        testEvent("coming_up", { turnIdx: idx, kind: turn.kind, cueAheadFt: aheadFt });
        const comingUp =
          turn.kind === "uturn" ? "U-turn coming up." : `${sentence(turn.side!)} turn coming up.`;
        announce(comingUp, { interrupt: true, dedupeMs: 3000 });
      }
    }

    // 3. Reached along the route (or, without a usable projection, inside
    //    the inner bubble), or armed and clearly past it: confirmed once
    //    consecutive fixes agree (lib/arrival.ts).
    return arrivalConfirmer.update(idx, {
      aheadFt,
      distFt: d,
      innerRadiusFt,
      arrivalRadiusFt,
      passedFt: PASSED_FT,
      armed: armedIdx === idx,
    });
  }

  function changeTurnCues(mode: TurnCues): void {
    turnCues = mode;
    localStorage.setItem("pharos.turnCues", mode);
    announce(
      mode === "precise"
        ? "Precise turn cues: turn direction on approach, turn now at the corner."
        : "Standard beacon cues.",
      { dedupeMs: 500 },
    );
  }

  // Destination arrival must be real: within the radius of the end point
  // AND near the end ALONG the route. On a loop the end point is also the
  // start point, so the haversine test alone fires the moment navigation
  // begins; the along-route test (plus a "walked at least half of it"
  // floor for loops) waits until the user has actually come around. For
  // A -> B -> C walks whose path brushes past C early, the along-route
  // test likewise keeps the arrival for the real end of the route.
  function finalArrivalAllowed(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
  ): boolean {
    if (!proj || routeTotalFt <= 0) return true;
    // Far off the polyline the projection is a guess; trust proximity.
    if (proj.offRouteFt > SNAP_MAX_OFFROUTE_FT) return !loopLike;
    const nearEndAlong =
      routeTotalFt - proj.distanceAlongRouteFt <= Math.max(2 * arrivalRadiusFt, 100);
    if (!nearEndAlong) return false;
    if (loopLike && maxAlongFt < LOOP_MIN_PROGRESS * routeTotalFt) return false;
    return true;
  }

  /** Named intermediate stops ("a water fountain", "Bethesda Fountain"):
   *  announce arrival prominently and say what comes next and how far. */
  function checkWaypoints(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
    effPos: LonLat,
  ): void {
    const t = trip;
    if (!t?.waypoints || !t.waypointLabels || !engine) return;
    const onRoute = proj != null && proj.offRouteFt <= SNAP_MAX_OFFROUTE_FT;
    for (let i = 0; i < t.waypoints.length; i++) {
      const label = t.waypointLabels[i];
      if (!label || waypointAnnounced.has(i)) continue;
      const along = waypointAlongFts[i];
      const reached =
        (onRoute && proj.distanceAlongRouteFt >= along - arrivalRadiusFt) ||
        haversineFt(effPos, t.waypoints[i]) <= arrivalRadiusFt;
      if (!reached) continue;
      waypointAnnounced = new Set([...waypointAnnounced, i]);
      let nextIdx = -1;
      for (let j = i + 1; j < t.waypoints.length; j++) {
        if (t.waypointLabels[j] && !waypointAnnounced.has(j)) {
          nextIdx = j;
          break;
        }
      }
      const nextLabel = nextIdx >= 0 ? t.waypointLabels[nextIdx]! : null;
      const aheadFt = nextIdx >= 0 ? waypointAlongFts[nextIdx] - along : routeTotalFt - along;
      const dest = t.roundtrip || loopLike ? "back to your start" : "your destination";
      engine.playArrival();
      void arrivalHaptic();
      announce(
        `You have reached ${label}. ` +
          (nextLabel ? `Next stop, ${nextLabel}, ` : `Then ${dest}, `) +
          `${fmtDist(Math.max(0, aheadFt))} ahead.`,
        { interrupt: true, dedupeMs: 5000 },
      );
      break;
    }
  }

  /** Mapped construction / closures ahead: heads-up plus the re-route
   *  offer (the button is on screen; auto re-route also kicks in if the
   *  closure pushes them off the path). */
  function checkHazards(
    proj: { distanceAlongRouteFt: number; offRouteFt: number } | null,
  ): void {
    const hazards = trip?.hazards;
    if (!hazards?.length || !proj || !engine) return;
    const userAlong = proj.distanceAlongRouteFt;
    const speedFps =
      Math.max(DEFAULT_SPEED_MPS, position?.speedMps ?? DEFAULT_SPEED_MPS) * FT_PER_M;
    const warnFt = Math.max(HAZARD_MIN_WARN_FT, speedFps * HAZARD_WARN_SEC);
    for (let i = 0; i < hazards.length; i++) {
      if (hazardsAnnounced.has(i)) continue;
      const h: HazardWaypoint = hazards[i];
      const aheadFt = h.distanceAlongRouteFt - userAlong;
      if (aheadFt < -PASSED_FT) {
        hazardsAnnounced.add(i);
        continue;
      }
      if (aheadFt > warnFt) break;
      hazardsAnnounced.add(i);
      testEvent("hazard_cue", {
        hazardIdx: i,
        hazardAheadFt: aheadFt,
        warnFt,
        description: h.description,
      });
      void crossingHaptic();
      announce(
        `Caution: ${h.description} mapped ${fmtDist(Math.max(0, aheadFt))} ahead. ` +
          `If the way is blocked, tap Re-route from here.`,
        { interrupt: true, dedupeMs: 4000 },
      );
      break;
    }
  }

  /** Swap in a new trip mid-walk and reset every per-trip counter so the
   *  first fix re-syncs against the new polyline. */
  function adoptTrip(next: Trip): void {
    trip = next;
    testShadowTrackers = new Map(); // new beacons: shadow trackers start over
    void saveCurrentTrip(next);
    beaconIdx = 0;
    startSynced = false;
    maxAlongFt = 0;
    lastProjAlongFt = null;
    lastSafetyAlongFt = null;
    armedIdx = -1;
    approachAnnouncedIdx = -1;
    userAlongFt = null;
    offRouteCount = 0;
    backtrackCandidate = null;
    missedBeaconCount = 0;
    arrivalConfirmer.reset();
    crossingsAnnounced = new Set();
    hazardsAnnounced = new Set();
    waypointAnnounced = new Set();
    lastBeaconAnnounceAlongFt = -Infinity;
  }

  /**
   * Plan a fresh route from the user's current position through the
   * stops not yet reached to the original destination, with the trip's
   * own profile, drift budget and step. Automatic after a persistent
   * off-route, or on demand (construction, a closed gate, "I'd rather go
   * this way").
   */
  async function rerouteFromHere(reason: "auto" | "manual"): Promise<void> {
    const t = trip;
    if (!t || rerouting) return;
    const pos = userMapPos ?? position?.position ?? null;
    if (!pos) {
      announce("I don't have your position yet. Try again in a moment.", { interrupt: true });
      return;
    }
    rerouting = true;
    lastRerouteAt = Date.now();
    testEvent("reroute_start", { reason });
    announce(
      reason === "auto" ? "Off route. Re-routing from here." : "Re-routing from here.",
      { interrupt: true },
    );
    try {
      const along = userAlongFt ?? maxAlongFt;
      const remaining: number[] = [];
      (t.waypoints ?? []).forEach((_, i) => {
        if (waypointAlongFts[i] > along + PASSED_FT && !waypointAnnounced.has(i)) {
          remaining.push(i);
        }
      });
      const next = await buildTrip({
        start: { pos, label: t.startLabel },
        end: { pos: t.end, label: t.endLabel },
        vias: remaining.map((i) => t.waypoints![i]),
        viaLabels: remaining.map((i) => t.waypointLabels?.[i] ?? null),
        roundtrip: t.roundtrip,
        nlUtterance: t.nlUtterance,
        profile: t.profile ?? "pedestrian",
        driftFt: t.driftBudgetFt,
        stepFt: t.stepFt ?? 20,
        targetLengthFt: t.targetLengthFt,
        rerouteCount: (t.rerouteCount ?? 0) + 1,
      });
      adoptTrip(next);
      // The new trip replaces the one in `meta`: fixes after this event
      // index into these beacons.
      if (testShare && next.planRef) testShare = { ...testShare, planRefs: [...testShare.planRefs, next.planRef] };
      testEvent("reroute", {
        reason,
        ok: true,
        planRef: next.planRef ?? null,
        trip: next,
        derived: testDerived(),
      });
      const beacons = Math.max(0, next.tune.result.beacons.length - 1);
      const lenFt = polylineLengthFt(next.route.coords);
      const dest = next.roundtrip ? "back to your start" : "to your destination";
      announce(
        `New route ready. ${beacons} beacons, ${fmtDist(lenFt)} ${dest}. ` +
          `Walk to bring the audio to the centre of your hearing.`,
        { interrupt: true },
      );
    } catch (e) {
      const msg = e instanceof PlanError ? e.message : (e as Error).message;
      testEvent("reroute", { reason, ok: false, error: msg });
      announce(`Re-routing failed: ${msg} Keep following the original route.`, {
        interrupt: true,
      });
    } finally {
      rerouting = false;
    }
  }

  function toggleAutoReroute(on: boolean): void {
    autoReroute = on;
    localStorage.setItem("pharos.autoReroute", on ? "1" : "0");
    announce(on ? "Automatic re-routing on." : "Automatic re-routing off.", {
      dedupeMs: 500,
    });
  }

  /** Speakable distance: feet when close, miles when far. */
  function fmtDist(ft: number): string {
    if (ft < 1000) return `${Math.max(10, Math.round(ft / 10) * 10)} feet`;
    return `${(ft / 5280).toFixed(1)} miles`;
  }

  /** "Where am I?": the three distances, kept distinct on purpose -- the
   *  next beacon is a steering cue, the next stop and the destination are
   *  how much walk is left. */
  function announceProgress(): void {
    const t = trip;
    if (!t) return;
    const parts: string[] = [];
    if (distanceFt != null && beaconIdx < totalBeacons) {
      parts.push(`Next beacon, ${beaconIdx} of ${totalBeacons - 1}, ${fmtDist(distanceFt)} ${fmtBearing(bearingDiff)}.`);
    }
    if (nextStop) parts.push(`Next stop, ${nextStop.label}, ${fmtDist(nextStop.aheadFt)} ahead.`);
    if (remainingToEndFt != null) {
      const minutes = Math.max(1, Math.round(remainingToEndFt / 256));
      const dest = t.roundtrip || loopLike ? "Back to your start" : "Your destination";
      parts.push(`${dest}, ${fmtDist(remainingToEndFt)}, about ${minutes} minutes.`);
    } else {
      parts.push("Waiting for a GPS fix to measure the route.");
    }
    announce(parts.join(" "), { interrupt: true });
  }

  function fmtBearing(diff: number | null): string {
    if (diff == null) return "--";
    const abs = Math.abs(diff);
    if (abs < 10) return "straight ahead";
    if (diff > 0) return `${Math.round(abs)}° to your right`;
    return `${Math.round(abs)}° to your left`;
  }
</script>

<section class="screen" aria-labelledby="nav-title">
  <h1 id="nav-title">Navigate</h1>

  <!-- Live callout menu: which channels may speak. Rendered in both aware
       and navigation sessions; changes apply immediately. -->
  {#snippet calloutMenu()}
    <fieldset class="mode-switch">
      <legend>Callout: obstacles (OpenPath)</legend>
      <button type="button" class:selected={!calloutObstacles}
              aria-pressed={!calloutObstacles}
              onclick={() => changeCallout("obstacles", false)}>Off</button>
      <button type="button" class:selected={calloutObstacles}
              aria-pressed={calloutObstacles}
              onclick={() => changeCallout("obstacles", true)}>On</button>
    </fieldset>
    <fieldset class="mode-switch">
      <legend>Callout: street crossings</legend>
      <button type="button" class:selected={!calloutCrossings}
              aria-pressed={!calloutCrossings}
              onclick={() => changeCallout("crossings", false)}>Off</button>
      <button type="button" class:selected={calloutCrossings}
              aria-pressed={calloutCrossings}
              onclick={() => changeCallout("crossings", true)}>On</button>
    </fieldset>
    <fieldset class="mode-switch">
      <legend>Callout: places of interest</legend>
      <button type="button" class:selected={!calloutPois}
              aria-pressed={!calloutPois}
              onclick={() => changeCallout("pois", false)}>Off</button>
      <button type="button" class:selected={calloutPois}
              aria-pressed={calloutPois}
              onclick={() => changeCallout("pois", true)}>On</button>
    </fieldset>
  {/snippet}

  <!-- Perception controls shared by aware and navigation sessions:
       precise fix, glasses, voice, OpenPath (engine/preview/depth),
       steps fallback (trips only), describer, describe button. -->
  {#snippet perceptionControls()}
      {#if geoFixAvailable}
        <fieldset class="mode-switch">
          <legend>
            Precise fix (VPS){#if usingVpsPosition} (active){/if}
          </legend>
          <button type="button" class:selected={!preciseFixEnabled}
                  aria-pressed={!preciseFixEnabled}
                  onclick={() => void changePreciseFix(false)}>Off</button>
          <button type="button" class:selected={preciseFixEnabled}
                  aria-pressed={preciseFixEnabled}
                  onclick={() => void changePreciseFix(true)}>On</button>
        </fieldset>
        {#if preciseFixEnabled}
          <p class="muted scout-note">
            Uses the camera and Google's Street View features to refine
            position and heading where coverage exists. Camera frames are
            processed by Google's ARCore service.
          </p>
        {/if}
      {/if}

      {#if glassesAvail.supported}
        <fieldset class="mode-switch">
          <legend>
            Meta glasses{#if glassesMode}&nbsp;({glassesStatus}){/if}
          </legend>
          <button type="button" class:selected={!glassesMode}
                  aria-pressed={!glassesMode}
                  onclick={() => void changeGlassesMode(false)}>Off</button>
          <button type="button" class:selected={glassesMode}
                  aria-pressed={glassesMode}
                  onclick={() => void changeGlassesMode(true)}>On</button>
        </fieldset>
        {#if glassesMode}
          <!-- One context-aware action: setup when unregistered, repair
               when registered-but-stuck, nothing while streaming. -->
          {#if glassesStatus !== "streaming"}
            {#if glassesStatus === "needsRegistration" || glassesAvail.registered === false}
              <button type="button" onclick={() => void finishGlassesSetup()}>
                Set up glasses in Meta AI
              </button>
            {:else}
              <button type="button" onclick={() => void reconnectGlasses()}>
                Repair glasses connection (re-approve in Meta AI)
              </button>
            {/if}
          {/if}
          <p class="muted scout-note">
            Camera and audio come from your glasses; scanning runs
            continuously and only speaks when something changes. Precise
            fix still works when you hold the phone out to look around --
            pocketed, positioning falls back to GPS. LiDAR depth needs
            the phone camera and is unavailable. Continuous audio mode is
            recommended over Bluetooth.
          </p>
        {/if}
      {/if}

      <fieldset class="mode-switch">
        <legend>Voice announcements</legend>
        <button type="button" class:selected={speechOn}
                aria-pressed={speechOn}
                onclick={() => changeSpeech(true)}>On</button>
        <button type="button" class:selected={!speechOn}
                aria-pressed={!speechOn}
                onclick={() => changeSpeech(false)}>Off</button>
      </fieldset>

      <fieldset class="mode-switch">
        <legend>
          OpenPath{#if !pathScoutAvailable} (unavailable){:else if pathScoutActive} (scanning){/if}
        </legend>
        <button type="button" class:selected={!pathScoutEnabled}
                aria-pressed={!pathScoutEnabled}
                onclick={() => void changePathScout(false)}>Off</button>
        <button type="button" class:selected={pathScoutEnabled}
                aria-pressed={pathScoutEnabled}
                onclick={() => void changePathScout(true)}>On</button>
      </fieldset>
      {#if !pathScoutAvailable}
        <p class="muted scout-note">
          OpenPath needs a model (Core ML and/or ONNX) bundled and the app
          rebuilt on a device. It is inactive until then.
        </p>
      {:else}
        <fieldset class="mode-switch">
          <legend>Obstacle guidance</legend>
          <button type="button" class:selected={obstacleGuidance === "speech"}
                  aria-pressed={obstacleGuidance === "speech"}
                  onclick={() => changeObstacleGuidance("speech")}>Speech</button>
          <button type="button" class:selected={obstacleGuidance === "sound"}
                  aria-pressed={obstacleGuidance === "sound"}
                  onclick={() => changeObstacleGuidance("sound")}>Sound</button>
          <button type="button" class:selected={obstacleGuidance === "sound-haptics"}
                  aria-pressed={obstacleGuidance === "sound-haptics"}
                  onclick={() => changeObstacleGuidance("sound-haptics")}>Sound + haptics</button>
        </fieldset>
        {#if obstacleGuidance !== "speech"}
          <p class="muted scout-note">
            Obstacles play as a low buzz from their real direction, blended
            with the beacon audio — louder and higher as they get closer;
            step or turn until it moves aside. Curb, road, and lost-path
            warnings are still spoken. In aware mode (no route), obstacles
            stay spoken.
          </p>
        {/if}
        <fieldset class="mode-switch">
          <legend>
            Engine{#if pathScoutLatencyMs != null} ({pathScoutLatencyMs.toFixed(0)} ms){/if}
          </legend>
          <button type="button" class:selected={pathScoutEngine === "coreml"}
                  aria-pressed={pathScoutEngine === "coreml"}
                  disabled={!engineAvail.coreml}
                  onclick={() => changePathScoutEngine("coreml")}>Core ML</button>
          <button type="button" class:selected={pathScoutEngine === "onnx"}
                  aria-pressed={pathScoutEngine === "onnx"}
                  disabled={!engineAvail.onnx}
                  onclick={() => changePathScoutEngine("onnx")}>ONNX</button>
        </fieldset>
        <fieldset class="mode-switch">
          <legend>Preview (debug)</legend>
          <button type="button" class:selected={!pathScoutPreview}
                  aria-pressed={!pathScoutPreview}
                  onclick={() => changePathScoutPreview(false)}>Off</button>
          <button type="button" class:selected={pathScoutPreview}
                  aria-pressed={pathScoutPreview}
                  onclick={() => changePathScoutPreview(true)}>On</button>
        </fieldset>
        {#if depthAvail.supported}
          <fieldset class="mode-switch">
            <legend>
              Depth{#if depthChoice !== "off"}{#if depthSource === "lidar"}
                &nbsp;(LiDAR){:else if depthLatencyMs != null}
                &nbsp;({depthLatencyMs.toFixed(0)} ms){/if}{/if}
            </legend>
            <button type="button" class:selected={depthChoice === "off"}
                    aria-pressed={depthChoice === "off"}
                    onclick={() => void changeDepth("off")}>Off</button>
            {#if depthAvail.lidarCapable}
              <button type="button" class:selected={depthChoice === "lidar"}
                      aria-pressed={depthChoice === "lidar"}
                      disabled={glassesMode}
                      onclick={() => void changeDepth("lidar")}>LiDAR</button>
            {/if}
            {#each DEPTH_VARIANTS as v (v.id)}
              <button type="button" class:selected={depthChoice === v.id}
                      aria-pressed={depthChoice === v.id}
                      disabled={!depthAvail.downloaded[v.id]}
                      onclick={() => void changeDepth(v.id)}>{v.label}</button>
            {/each}
          </fieldset>
          {#if depthAvail.lidarCapable && depthChoice !== "off"}
            <p class="muted scout-note">
              LiDAR needs no download and no Precise fix. Picking Nano or
              Small forces that model instead (for comparing against
              LiDAR); the legend shows which source is live.
            </p>
          {/if}
          {#each DEPTH_VARIANTS as v (v.id)}
            {#if !depthAvail.downloaded[v.id]}
              <button type="button" onclick={() => void downloadDepth(v.id)}
                      disabled={depthDownloading != null}>
                {depthDownloading === v.id
                  ? `Downloading ${v.id} depth model...`
                  : `Download depth model — ${v.id} (${v.mb} MB)`}
              </button>
            {/if}
          {/each}
        {/if}
        {#if pedoAvailable && trip}
          <fieldset class="mode-switch">
            <legend>
              Steps fallback{#if stepsFallback && stepsSource === "steps"}&nbsp;(active){/if}
            </legend>
            <button type="button" class:selected={!stepsFallback}
                    aria-pressed={!stepsFallback}
                    onclick={() => void changeStepsFallback(false)}>Off</button>
            <button type="button" class:selected={stepsFallback}
                    aria-pressed={stepsFallback}
                    onclick={() => void changeStepsFallback(true)}>On</button>
          </fieldset>
          {#if stepsFallback}
            <p class="muted scout-note">
              When GPS drops out or jumps — under scaffolding, between tall
              buildings — your walked distance keeps you placed along the
              route. Covers short gaps only; normal GPS resumes
              automatically.
            </p>
          {/if}
        {/if}
        {#if describeAvail.available}
          <fieldset class="mode-switch">
            <legend>Describer model</legend>
            <button type="button" class:selected={describerModel === "smolvlm2"}
                    aria-pressed={describerModel === "smolvlm2"}
                    onclick={() => void changeDescriberModel("smolvlm2")}>SmolVLM2</button>
            <button type="button" class:selected={describerModel === "fastvlm05b"}
                    aria-pressed={describerModel === "fastvlm05b"}
                    onclick={() => void changeDescriberModel("fastvlm05b")}>FastVLM (research)</button>
          </fieldset>
        {/if}
        {#if describeAvail.available && !describeAvail.downloaded}
          <button type="button" onclick={() => void downloadDescriber()}
                  disabled={describeDownloading}>
            {describeDownloading
              ? "Downloading scene describer..."
              : describerModel === "fastvlm05b"
                ? "Download FastVLM describer (1.8 GB, Wi-Fi strongly recommended, research license)"
                : "Download scene describer (600 MB, Wi-Fi recommended)"}
          </button>
        {/if}
      {/if}

      {#if pathScoutPreview && pathScoutPreviewSrc}
        <div class="scout-preview" role="group" aria-label="OpenPath segmentation preview">
          <p class="scout-meta">
            {pathScoutEngine === "onnx" ? "ONNX" : "Core ML"}{#if pathScoutLatencyMs != null} · {pathScoutLatencyMs.toFixed(0)} ms{/if}
          </p>
          <img src={pathScoutPreviewSrc} alt="OpenPath segmentation preview" />
          <ul class="scout-legend" aria-hidden="true">
            <li><span class="sw" style="background:#ff3b30"></span>curb down</li>
            <li><span class="sw" style="background:#ff9500"></span>curb up</li>
            <li><span class="sw" style="background:#007aff"></span>road</li>
            <li><span class="sw" style="background:#34c759"></span>sidewalk</li>
          </ul>
          <button type="button" class="scout-close"
                  onclick={() => changePathScoutPreview(false)}>Close preview</button>
        </div>
      {/if}

      {#if pathScoutAvailable && describeAvail.downloaded}
        <button type="button" class="big"
                onclick={() => void onDescribeScene()}
                disabled={describeBusy || !pathScoutActive}>
          {describeBusy
            ? "Describing..."
            : pathScoutActive
              ? "Describe scene"
              : "Describe scene (lift the phone first)"}
          {#if describeLatencyMs != null && !describeBusy}
            <span class="muted"> · {(describeLatencyMs / 1000).toFixed(1)} s</span>
          {/if}
        </button>
      {/if}
  {/snippet}

  {#if !trip}
    {#if !running}
      <p class="muted">
        No route set. Start aware mode for obstacle, crossing, and place
        callouts plus scene description with no destination — or plan a
        trip for beacon navigation.
      </p>
      <button type="button" class="primary big" onclick={() => void startAware()}>
        {error ? "Retry aware mode" : "Start aware mode"}
      </button>
      <button type="button" class="big" onclick={onExit}>Plan a trip</button>
    {:else}
      <p class="route">Aware mode — no route set</p>
      <div class="status-grid" role="group" aria-label="Aware status">
        <div class="cell">
          <span class="label">GPS</span>
          <span class="value">
            {position == null
              ? "..."
              : `±${usingVpsPosition && position.accuracyM < 1 ? position.accuracyM.toFixed(1) : Math.round(position.accuracyM)} m${usingVpsPosition ? " VPS" : ""}`}
          </span>
        </div>
        <div class="cell">
          <span class="label">Heading</span>
          <span class="value">
            {heading == null
              ? "..."
              : `${Math.round(heading.headingDeg)}° (${heading.source})`}
          </span>
        </div>
        <div class="cell wide">
          <span class="label">Scanning</span>
          <span class="value">
            {pathScoutActive
              ? "scanning"
              : glassesMode
                ? glassesStatus
                : "lift the phone"}
          </span>
        </div>
      </div>
      {#if audioRouteDebug}
        <p class="muted small">Audio route: {audioRouteDebug}</p>
      {/if}
      {@render calloutMenu()}
      {@render perceptionControls()}
      <button type="button" class="big" onclick={onExit}>
        Add a destination (plan a trip)
      </button>
      <button type="button" class="danger big" onclick={stop}>Stop</button>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  {:else}
    <p class="route">
      {trip.startLabel ?? "Start"} <span aria-hidden="true">→</span> {trip.endLabel ?? "End"}
    </p>

    <div class="row">
      <button type="button" onclick={() => (showMap = !showMap)}
              aria-pressed={showMap}>
        {showMap ? "Hide map" : "Show map"}
      </button>
      <button type="button" onclick={() => void onLogRoute()} disabled={logBusy}>
        {logBusy ? "Logging..." : "Log route"}
      </button>
    </div>
    {#if logStatus}
      <p class="muted small" aria-live="polite">{logStatus}</p>
    {/if}
    {#if showMap}
      <RouteMap
        routeCoords={trip.route.coords}
        beacons={trip.tune.result.beacons}
        beaconKinds={trip.beaconKinds ?? []}
        nextBeaconIdx={beaconIdx}
        userPos={userMapPos ?? position?.position ?? null}
        accuracyM={position?.accuracyM ?? null}
        arrivalRadiusFt={arrivalRadiusFt}
        crossings={trip.crossings ?? []}
        surface={trip.surface ?? []}
        rawFixes={liveOn ? liveRaw : []}
        tracks={liveOn ? liveTracks : {}}
        selectedTrack={testStrategyId}
        events={liveOn ? liveEvents : []}
        truthMarks={liveOn ? liveTruth : []}
        layerVersion={liveVer}
        follow={followMe}
      />
      {#if liveOn}
        <label class="test-check">
          <input type="checkbox" checked={followMe} onchange={(e) => (followMe = e.currentTarget.checked)} />
          Follow me
        </label>
      {/if}
    {/if}

    {#if !running && !arrived}
      {#if error}
        <p class="muted">Navigation could not start.</p>
        <button type="button" class="primary big" onclick={() => void start()}>
          Retry
        </button>
      {:else if autoStarted}
        <p class="muted">Navigation paused.</p>
        <button type="button" class="primary big" onclick={() => void start()}>
          Resume
        </button>
      {:else}
        <p class="muted">Starting navigation...</p>
      {/if}
    {:else if running}
      <div class="status-grid" role="group" aria-label="Navigation status">
        <div class="cell">
          <span class="label">Beacon</span>
          <span class="value">{beaconIdx} / {totalBeacons - 1}</span>
        </div>
        <div class="cell">
          <span class="label">Distance</span>
          <span class="value">
            {distanceFt == null ? "--" : `${Math.round(distanceFt)} ft`}
          </span>
        </div>
        <div class="cell wide">
          <span class="label">Direction</span>
          <span class="value">{fmtBearing(bearingDiff)}</span>
        </div>
        <div class="cell">
          <span class="label">{trip.roundtrip || loopLike ? "To start" : "To destination"}</span>
          <span class="value">
            {remainingToEndFt == null ? "--" : fmtDist(remainingToEndFt)}
          </span>
        </div>
        <div class="cell">
          <span class="label">Next stop</span>
          <span class="value">
            {nextStop ? `${nextStop.label} · ${fmtDist(nextStop.aheadFt)}` : "—"}
          </span>
        </div>
        <div class="cell">
          <span class="label">GPS</span>
          <span class="value">
            {position == null
              ? "..."
              : `±${usingVpsPosition && position.accuracyM < 1 ? position.accuracyM.toFixed(1) : Math.round(position.accuracyM)} m${usingVpsPosition ? " VPS" : ""}`}
          </span>
        </div>
        <div class="cell">
          <span class="label">Heading</span>
          <span class="value">
            {audioHeading == null
              ? heading == null
                ? "..."
                : `${Math.round(heading.headingDeg)}° (${heading.source})`
              : audioHeading.source === "last" || audioHeading.source === "course-replay"
                ? `${Math.round(audioHeading.deg)}° held` +
                  (heading?.compassDeg != null
                    ? ` (compass ${Math.round(heading.compassDeg)}°)`
                    : "")
                : `${Math.round(audioHeading.deg)}° (${audioHeading.source})`}
          </span>
        </div>
      </div>
      {#if testSession}
        <div class="row">
          <button type="button" class="big mark" onclick={markCorner}>Mark corner</button>
          {#if lastMark}
            <button type="button" class="big" onclick={undoMark}>Undo mark</button>
          {/if}
        </div>
      {/if}
      <div class="row">
        <button type="button" class="big" onclick={announceProgress}>
          Where am I?
        </button>
        <button type="button" class="big" onclick={() => void rerouteFromHere("manual")}
                disabled={rerouting}>
          {rerouting ? "Re-routing..." : "Re-route from here"}
        </button>
      </div>
      {#if trip.rerouteCount}
        <p class="muted small">
          Re-routed {trip.rerouteCount === 1 ? "once" : `${trip.rerouteCount} times`} this walk.
        </p>
      {/if}
      {#if audioRouteDebug}
        <p class="muted small">Audio route: {audioRouteDebug}</p>
      {/if}

      <fieldset class="mode-switch">
        <legend>Audio mode</legend>
        <button type="button" class:selected={mode === "continuous"}
                aria-pressed={mode === "continuous"}
                onclick={() => changeMode("continuous")}>Continuous</button>
        <button type="button" class:selected={mode === "rhythmic"}
                aria-pressed={mode === "rhythmic"}
                onclick={() => changeMode("rhythmic")}>Rhythmic</button>
      </fieldset>

      <fieldset class="mode-switch rate-fieldset">
        <legend>Beacon rate</legend>
        <div class="rate-row">
          <span class="rate-end" aria-hidden="true">Slow</span>
          <input
            type="range"
            class="rate-slider"
            min="0.5"
            max="4"
            step="0.1"
            value={pulseHz}
            disabled={mode !== "rhythmic" || isBandSound(beaconSound)}
            aria-label="Beacon pulse rate, pulses per second"
            aria-valuetext={`${pulseHz.toFixed(1)} per second`}
            oninput={(e) => setPulseRateLive(+e.currentTarget.value)}
            onchange={(e) => announcePulseRate(+e.currentTarget.value)}
          />
          <span class="rate-end" aria-hidden="true">Fast</span>
          <span class="rate-value" aria-hidden="true">{pulseHz.toFixed(1)}/s</span>
        </div>
        {#if isBandSound(beaconSound)}
          <p class="rate-hint">This beacon has a built-in rhythm.</p>
        {:else if mode !== "rhythmic"}
          <p class="rate-hint">Rate applies in Rhythmic mode.</p>
        {/if}
      </fieldset>

      <fieldset class="mode-switch rate-fieldset">
        <legend>Beacon density</legend>
        <label for="navDrift">
          Maximum drift: <strong>{navDriftFt} ft</strong> &mdash; {trip?.tune.beaconCount ?? 0} beacons
        </label>
        <input id="navDrift" type="range" min="1" max="150" step="1"
               value={navDriftFt}
               aria-valuemin="1" aria-valuemax="150" aria-valuenow={navDriftFt}
               aria-valuetext="{navDriftFt} feet"
               oninput={(e) => retuneDrift(Number((e.target as HTMLInputElement).value))} />
      </fieldset>

      <fieldset class="mode-switch">
        <legend>Beacon</legend>
        <button type="button" class:selected={beaconSound === "tone"}
                aria-pressed={beaconSound === "tone"}
                onclick={() => changeBeaconSound("tone")}>Tone</button>
        <button type="button" class:selected={beaconSound === "sonar"}
                aria-pressed={beaconSound === "sonar"}
                onclick={() => changeBeaconSound("sonar")}>Sonar</button>
        <button type="button" class:selected={beaconSound === "tick"}
                aria-pressed={beaconSound === "tick"}
                onclick={() => changeBeaconSound("tick")}>Tick</button>
        <!-- Soundscape band sets: alignment picked by track (Behind / A /
             A+ with its perfect-alignment ding), not by pitch bend. -->
        <button type="button" class:selected={beaconSound === "classic"}
                aria-pressed={beaconSound === "classic"}
                onclick={() => changeBeaconSound("classic")}>Classic</button>
        <button type="button" class:selected={beaconSound === "mallet"}
                aria-pressed={beaconSound === "mallet"}
                onclick={() => changeBeaconSound("mallet")}>Mallet</button>
        <button type="button" class:selected={beaconSound === "new"}
                aria-pressed={beaconSound === "new"}
                onclick={() => changeBeaconSound("new")}>New</button>
        <button type="button" class:selected={beaconSound === "ping"}
                aria-pressed={beaconSound === "ping"}
                onclick={() => changeBeaconSound("ping")}>Ping</button>
        <button type="button" class:selected={beaconSound === "signal"}
                aria-pressed={beaconSound === "signal"}
                onclick={() => changeBeaconSound("signal")}>Signal</button>
      </fieldset>

      <fieldset class="mode-switch">
        <legend>Beacon style</legend>
        <button type="button" class:selected={alignStyle === "normal"}
                aria-pressed={alignStyle === "normal"}
                onclick={() => changeAlignStyle("normal")}>Standard</button>
        <button type="button" class:selected={alignStyle === "inverted"}
                aria-pressed={alignStyle === "inverted"}
                onclick={() => changeAlignStyle("inverted")}>Calm on path</button>
      </fieldset>

      <fieldset class="mode-switch">
        <legend>On-path vibration</legend>
        <button type="button" class:selected={alignedCue === "off"}
                aria-pressed={alignedCue === "off"}
                onclick={() => changeAlignedCue("off")}>Off</button>
        <button type="button" class:selected={alignedCue === "on"}
                aria-pressed={alignedCue === "on"}
                onclick={() => changeAlignedCue("on")}>With sound</button>
        <button type="button" class:selected={alignedCue === "only"}
                aria-pressed={alignedCue === "only"}
                onclick={() => changeAlignedCue("only")}>Vibration only</button>
      </fieldset>

      <fieldset class="mode-switch">
        <legend>Spatial</legend>
        <button type="button" class:selected={panMode === "stereo"}
                aria-pressed={panMode === "stereo"}
                onclick={() => changePanMode("stereo")}>Stereo</button>
        <button type="button" class:selected={panMode === "hrtf"}
                aria-pressed={panMode === "hrtf"}
                onclick={() => changePanMode("hrtf")}>HRTF</button>
      </fieldset>

      <fieldset class="mode-switch">
        <!-- Hidden entry to the Test fieldset (plan.md T1.2): 5 quick taps.
             Deliberately not announced as a control. -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <legend onclick={testRevealTap}>GPS</legend>
        <button type="button" class:selected={!snapToRoute}
                aria-pressed={!snapToRoute}
                onclick={() => changeSnap(false)}>Raw</button>
        <button type="button" class:selected={snapToRoute}
                aria-pressed={snapToRoute}
                onclick={() => changeSnap(true)}>Snap to route</button>
      </fieldset>

      {#if $testModeStore || testRevealed}
        <fieldset class="mode-switch test-fieldset">
          <legend>Test</legend>
          <button type="button" class:selected={!$testModeStore}
                  aria-pressed={!$testModeStore}
                  onclick={() => changeTestMode(false)}>Off</button>
          <button type="button" class:selected={$testModeStore}
                  aria-pressed={$testModeStore}
                  onclick={() => changeTestMode(true)}>On</button>
          {#if $testModeStore}
            <div class="test-sub" role="group" aria-label="Carry position">
              <span class="test-sub-label">Carry</span>
              {#each CARRY_POSITIONS as c (c)}
                <button type="button" class:selected={testCarry === c}
                        aria-pressed={testCarry === c}
                        onclick={() => changeCarry(c)}>{CARRY_LABELS[c]}</button>
              {/each}
            </div>
            <label class="test-check">
              <input type="checkbox" checked={testMotion}
                     onchange={(e) => changeTestMotion(e.currentTarget.checked)} />
              Motion sensors <span class="test-hint">(~20 MB/h, from the next walk)</span>
            </label>
            <label class="test-select">
              GPS solution
              <select value={testStrategyId}
                      onchange={(e) => changeStrategy(e.currentTarget.value as StrategyId)}>
                {#each STRATEGY_ORDER as id (id)}
                  <option value={id}>{STRATEGY_LABELS[id]}</option>
                {/each}
              </select>
            </label>
            {#if testStrategyId === "avg-n"}
              <label class="test-select">
                Average over
                <select value={String(testAvgN)}
                        onchange={(e) => changeAvgN(Number(e.currentTarget.value) as AvgN)}>
                  {#each AVG_N_CHOICES as n (n)}
                    <option value={String(n)}>{n} fixes</option>
                  {/each}
                </select>
              </label>
            {/if}
            <label class="test-check">
              <input type="checkbox" checked={testShadow}
                     onchange={(e) => changeShadow(e.currentTarget.checked)} />
              Shadow all methods <span class="test-hint">(log every method on every fix)</span>
            </label>
          {/if}
        </fieldset>
      {/if}

      <fieldset class="mode-switch">
        <legend>Off route</legend>
        <button type="button" class:selected={!autoReroute}
                aria-pressed={!autoReroute}
                onclick={() => toggleAutoReroute(false)}>Warn only</button>
        <button type="button" class:selected={autoReroute}
                aria-pressed={autoReroute}
                onclick={() => toggleAutoReroute(true)}>Auto re-route</button>
      </fieldset>

      <fieldset class="mode-switch">
        <legend>Turn cues</legend>
        <button type="button" class:selected={turnCues === "standard"}
                aria-pressed={turnCues === "standard"}
                onclick={() => changeTurnCues("standard")}>Standard</button>
        <button type="button" class:selected={turnCues === "precise"}
                aria-pressed={turnCues === "precise"}
                onclick={() => changeTurnCues("precise")}>Precise</button>
      </fieldset>

      {@render calloutMenu()}
      {@render perceptionControls()}
      <button type="button" class="danger big" onclick={stop}>Stop</button>
    {:else}
      <p class="ok big">Arrived.</p>
      <button type="button" onclick={onExit}>Back to plan</button>
    {/if}

    {#if testShare?.endedAt != null && !running}
      <button type="button" class="big" onclick={() => void shareTestSession()} disabled={sharing}>
        {sharing ? "Preparing test log..." : "Share test log"}
      </button>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  {/if}
</section>

<style>
  .screen {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding: 1rem;
    max-width: 38rem;
    margin: 0 auto;
  }
  h1 { font-size: 1.5rem; font-weight: 700; margin: 0.25rem 0 0; }
  .route { font-size: 1.05rem; margin: 0; color: var(--text-muted); }
  .muted { color: var(--text-muted); }
  .small { font-size: 0.9rem; }
  .row { display: flex; gap: 0.5rem; }
  .row button { flex: 1; }
  .scout-note { font-size: 0.9rem; margin: 0.25rem 0 0; }
  .scout-preview {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    margin: 0.5rem 0;
    padding: 0.6rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    background: #000; /* camera-frame viewer stays black in both schemes */
    box-shadow: var(--shadow-1);
  }
  .scout-preview img {
    width: 100%;
    max-width: 320px;
    aspect-ratio: 1 / 1;
    object-fit: contain;
    border-radius: var(--radius-s);
    image-rendering: pixelated;
  }
  .scout-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 0.8rem;
    color: #fff; /* on the black preview card */
  }
  .scout-legend li { display: flex; align-items: center; gap: 0.3rem; }
  .scout-legend .sw {
    width: 0.9rem;
    height: 0.9rem;
    border-radius: 3px;
    display: inline-block;
  }
  .scout-close { font-size: 0.9rem; }
  .scout-meta {
    margin: 0;
    align-self: flex-start;
    font-size: 0.8rem;
    font-weight: 600;
    color: #fff; /* on the black preview card */
  }
  .ok { color: var(--success-text); font-weight: 700; }
  .big { font-size: 1.15rem; min-height: 4rem; }
  .mark { min-height: 88px; flex: 2; }
  .error { color: var(--danger-text); font-weight: 500; }

  /* Stat tiles ---------------------------------------------------- */
  .status-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 0.6rem;
  }
  .cell {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    padding: 0.65rem 0.85rem;
    background: var(--surface);
    box-shadow: var(--shadow-1);
  }
  .cell.wide { grid-column: 1 / -1; }
  .cell .label {
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--text-muted);
    text-transform: uppercase;
  }
  .cell .value {
    font-size: 1.5rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    font-variant-numeric: tabular-nums;
  }

  /* Fieldsets as cards; buttons inside behave like segmented controls.
     Floating the legend removes its "on the border" rendering so it
     flows as the card's heading (first wrapped flex row). */
  .mode-switch {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: var(--shadow-1);
    padding: 0.7rem 0.75rem 0.75rem;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .mode-switch legend {
    float: left;
    width: 100%;
    padding: 0;
    margin: 0 0 0.35rem;
    font-size: 0.8rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .mode-switch button {
    flex: 1;
    min-height: 3rem;
    border: none;
    background: var(--surface-2);
    font-weight: 600;
  }
  .mode-switch button:active { background: var(--border); }
  .mode-switch label { font-weight: 500; }

  /* Test mode (personal tool): sub-rows inside the Test card. */
  .test-sub { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; align-items: center; }
  .test-sub-label { width: 100%; font-size: 0.8rem; color: var(--text-muted); }
  .test-check { display: flex; align-items: center; gap: 0.5rem; width: 100%; min-height: 2.75rem; }
  .test-hint { font-size: 0.8rem; color: var(--text-muted); }
  .test-select { display: flex; align-items: center; gap: 0.5rem; width: 100%; min-height: 2.75rem; }
  .test-select select { flex: 1; min-height: 2.75rem; font-size: 1rem; }

  /* Beacon-rate slider: a listenability control, distinct from the
     button-group toggles above. */
  .rate-fieldset { flex-direction: column; align-items: stretch; flex-wrap: nowrap; }
  .rate-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
  }
  .rate-slider { flex: 1; min-height: 2.75rem; }
  .rate-slider:disabled { opacity: 0.45; }
  .rate-end { font-size: 0.8rem; color: var(--text-muted); }
  .rate-value {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    min-width: 3.2rem;
    text-align: right;
  }
  .rate-hint { margin: 0.35rem 0 0; font-size: 0.8rem; color: var(--text-muted); }

  button {
    min-height: 2.75rem;
    padding: 0.6rem 1rem;
    font-family: inherit;
    font-size: 1rem;
    font-weight: 500;
    color: var(--text);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    border-radius: var(--radius-s);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease,
      border-color 0.15s ease, transform 0.1s ease;
  }
  button:active { background: var(--surface-2); transform: scale(0.98); }
  @media (prefers-reduced-motion: reduce) {
    button:active { transform: none; }
  }
  button[disabled] { opacity: 0.5; cursor: not-allowed; }
  button.primary {
    background: var(--accent);
    color: var(--on-accent);
    border-color: transparent;
    font-weight: 700;
  }
  button.primary:active { background: var(--accent-press); }
  button.danger {
    background: var(--danger);
    color: var(--on-accent);
    border-color: transparent;
    font-weight: 700;
  }
  button.danger:active { background: var(--danger-press); }
  button.selected, button[aria-pressed="true"] {
    background: var(--accent);
    border-color: transparent;
    color: var(--on-accent);
  }
  button.selected:active, button[aria-pressed="true"]:active {
    background: var(--accent-press);
  }
</style>
