<script lang="ts">
  import { onDestroy } from "svelte";

  import { Geolocation } from "@capacitor/geolocation";

  import { haversineFt, polylineLengthFt, type LonLat } from "./lib/beacon";
  import {
    fetchRoute,
    geocode,
    sortByDistance,
    type GeocodeResult,
    type RouteResult,
  } from "./lib/routing";
  import { summarizeSurface } from "./lib/surface";
  import {
    describeLengthFt,
    getPlaceContext,
    LOOP_OVERLAP_MAX,
    loopOverlapFraction,
    NlRouteError,
    prewarmNlProxy,
    refineLoopVias,
    resolveNlRequest,
    withTimeout,
    type NlPlan,
  } from "./lib/nlRoute";
  import { buildTrip, PlanError, summarizeTrip } from "./lib/planTrip";
  import { saveCurrentTrip, type Trip } from "./lib/storage";
  import {
    safeSpeechAvailable,
    startListening,
    type ListenHandle,
  } from "./lib/speech";
  import { announce, tickHaptic } from "./lib/a11y";
  import { debugAudioRoute } from "./lib/audio";
  import PickPointMap from "./PickPointMap.svelte";

  type StartMode = "search" | "coords" | "current";
  type EndMode = "search" | "coords" | "map";

  interface CurrentLoc {
    pos: LonLat;
    accuracyM: number;
  }

  interface Props {
    onPlanned: (trip: Trip) => void;
    /** Planning was attempted and failed: the app must not keep offering
     *  the previously planned route as if it were the new one. */
    onPlanFailed?: () => void;
    /** Enter aware mode: the perception session with no route. */
    onAware?: () => void;
  }

  let { onPlanned, onPlanFailed, onAware }: Props = $props();

  let startMode = $state<StartMode>("search");
  let endMode = $state<EndMode>("search");

  let startQuery = $state("");
  let endQuery = $state("");
  let startCoordsText = $state("");
  let endCoordsText = $state("");

  let startResults = $state<GeocodeResult[]>([]);
  let endResults = $state<GeocodeResult[]>([]);
  let startSel = $state<GeocodeResult | null>(null);
  let endSel = $state<GeocodeResult | null>(null);

  let currentLoc = $state<CurrentLoc | null>(null);
  let endMapPos = $state<LonLat | null>(null);

  let driftFt = $state(5);
  let stepFt = $state(20);
  let routePref = $state<"shortest" | "smoothest">("shortest");

  let busy = $state(false);
  let locBusy = $state(false);
  let error = $state<string | null>(null);
  let summary = $state<string | null>(null);

  // Pregenerated test routes: the exact ruleset-conformant segments
  // published on the gh-pages comparison page (Sheldon Central Park V2 +
  // Russ/Robbie Prospect Park), bundled at build time by
  // tools/gen_app_presets.mts so testers walk the same geometry the page
  // shows. Planning one skips the routing backend entirely.
  interface PresetRoute {
    name: string;
    expert: string;
    park: string;
    coords: LonLat[];
    smoothCoords: LonLat[] | null;
  }
  let presets = $state<PresetRoute[] | null>(null);
  let presetSel = $state("");

  $effect(() => {
    void fetch("presets/routes.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j: { routes: PresetRoute[] }) => (presets = j.routes))
      .catch(() => (presets = []));
  });

  const presetGroups = $derived.by(() => {
    const groups = new Map<string, PresetRoute[]>();
    for (const p of presets ?? []) {
      const key = `${p.park} (${p.expert})`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(p);
    }
    return [...groups.entries()];
  });

  async function planPreset() {
    const p = presets?.find((r) => r.name === presetSel);
    if (!p) {
      error = "Pick a pregenerated route first.";
      return;
    }
    // The Tuning tab's Smoothest preference applies only when the segment
    // actually has a distinct published smoothest polyline.
    const useSmooth = routePref === "smoothest" && p.smoothCoords != null;
    const coords = useSmooth ? p.smoothCoords! : p.coords;
    await planWith(
      { pos: coords[0], label: `${p.name} — start` },
      { pos: coords[coords.length - 1], label: `${p.name} — end` },
      {
        profile: useSmooth ? "pedestrian-smooth" : "pedestrian",
        presetName: p.name,
        // Testers must walk the same geometry the gh-pages comparison
        // shows, so the routing backend is skipped entirely.
        route: {
          coords,
          backend: "preset",
          distanceFt: polylineLengthFt(coords),
          durationSec: null,
        },
      },
    );
  }

  // Natural-language mode: utterance -> LLM intent (via the pharos-nl
  // proxy) -> geocoded plan awaiting spoken confirmation.
  let nlText = $state("");
  let nlBusy = $state(false);
  let nlPlan = $state<NlPlan | null>(null);
  // Co-planning: a question the model needs answered before it can plan
  // ("the Zoo or the center of the park?"), or several candidate walks
  // for an open-ended request ("a 20 minute walk") to choose between.
  /** Spoken/visible failure of the last Understand, shown right under the
   *  buttons (the page-level status line is at the bottom of the screen,
   *  which testers missed). */
  let nlError = $state<string | null>(null);
  let nlClarify = $state<{ question: string; options: string[] } | null>(null);
  let nlOptions = $state<Array<{ label: string; plan: NlPlan }> | null>(null);
  /** The utterance the current question refers to; the chosen answer is
   *  appended to it so the model applies it instead of asking again. */
  let nlPendingUtterance = "";
  let micAvailable = $state(false);
  let listening = $state(false);
  let listenHandle: ListenHandle | null = null;

  $effect(() => {
    void safeSpeechAvailable().then((ok) => (micAvailable = ok));
  });

  /** "lon,lat" / "lat,lon" / "lat lon" / "lat; lon" -- any single
   *  separator, so a keyboard without a comma key still works. */
  function parseCoords(s: string): LonLat | null {
    const m = s.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
    if (!m) return null;
    const a = parseFloat(m[1]);
    const b = parseFloat(m[2]);
    // Accept both lon,lat and lat,lon by sniffing magnitude.
    if (Math.abs(a) <= 90 && Math.abs(b) > 90) return [b, a];
    return [a, b];
  }

  function resolveStart(): { pos: LonLat; label?: string } | null {
    if (startMode === "coords") {
      const p = parseCoords(startCoordsText);
      return p ? { pos: p, label: startCoordsText } : null;
    }
    if (startMode === "current") {
      return currentLoc
        ? {
            pos: currentLoc.pos,
            label: `Current location (\u00b1${Math.round(currentLoc.accuracyM)} m)`,
          }
        : null;
    }
    return startSel ? { pos: startSel.position, label: startSel.display } : null;
  }

  function resolveEnd(): { pos: LonLat; label?: string } | null {
    if (endMode === "coords") {
      const p = parseCoords(endCoordsText);
      return p ? { pos: p, label: endCoordsText } : null;
    }
    if (endMode === "map") {
      return endMapPos
        ? {
            pos: endMapPos,
            label: `Map: ${endMapPos[1].toFixed(5)}, ${endMapPos[0].toFixed(5)}`,
          }
        : null;
    }
    return endSel ? { pos: endSel.position, label: endSel.display } : null;
  }

  async function useCurrentLocation() {
    locBusy = true;
    error = null;
    try {
      const perm = await Geolocation.checkPermissions();
      if (perm.location !== "granted") {
        const r = await Geolocation.requestPermissions();
        if (r.location !== "granted") {
          throw new Error("Location permission denied");
        }
      }
      // Raced against our own clock: the plugin ignores `timeout` on iOS
      // and, after one location error, never answers again.
      const pos = await withTimeout(
        Geolocation.getCurrentPosition({
          enableHighAccuracy: true,
          timeout: 10_000,
          maximumAge: 0,
        }),
        LOCATION_WAIT_MS + 4_000,
        null,
      );
      if (!pos) throw new Error("no GPS fix in time. Move outdoors and try again");
      currentLoc = {
        pos: [pos.coords.longitude, pos.coords.latitude],
        accuracyM: pos.coords.accuracy ?? Number.NaN,
      };
      announce(
        `Current location acquired, accuracy ${
          Number.isFinite(currentLoc.accuracyM)
            ? Math.round(currentLoc.accuracyM) + " metres"
            : "unknown"
        }.`,
      );
    } catch (e) {
      error = `Could not get location: ${(e as Error).message}`;
    } finally {
      locBusy = false;
    }
  }

  /**
   * Search-box geocoding, nearest first. Places within about 3 miles of
   * the anchor are searched first (hard-bounded), and only if nothing is
   * there does the search go worldwide, still biased toward the anchor.
   * Either way the list is sorted by distance, so "library" shows the
   * one down the street at the top instead of one in another state.
   */
  async function nearbyGeocode(query: string, anchor: LonLat | null): Promise<GeocodeResult[]> {
    if (!anchor) return geocode(query);
    const local = await geocode(query, { near: anchor, bounded: true, limit: 8 }).catch(() => []);
    const hits = local.length ? local : await geocode(query, { near: anchor, limit: 8 });
    return sortByDistance(hits, anchor);
  }

  /** Where search results are ranked from: the walker for the start, the
   *  chosen start (else the walker) for the destination. */
  let startAnchor = $state<LonLat | null>(null);
  let endAnchor = $state<LonLat | null>(null);

  function distanceLabel(r: GeocodeResult, anchor: LonLat | null): string {
    if (!anchor) return "";
    const ft = haversineFt(anchor, r.position);
    return ft < 1000 ? ` · ${Math.round(ft / 10) * 10} ft` : ` · ${(ft / 5280).toFixed(1)} mi`;
  }

  async function searchStart() {
    if (!startQuery.trim()) return;
    busy = true;
    error = null;
    try {
      startAnchor = await bestEffortLocation();
      startResults = await nearbyGeocode(startQuery, startAnchor);
      if (!startResults.length) error = "No results for start";
    } catch (e) {
      error = `Geocode failed: ${(e as Error).message}`;
    } finally {
      busy = false;
    }
  }

  async function searchEnd() {
    if (!endQuery.trim()) return;
    busy = true;
    error = null;
    try {
      endAnchor = resolveStart()?.pos ?? (await bestEffortLocation());
      endResults = await nearbyGeocode(endQuery, endAnchor);
      if (!endResults.length) error = "No results for end";
    } catch (e) {
      error = `Geocode failed: ${(e as Error).message}`;
    } finally {
      busy = false;
    }
  }

  async function plan() {
    const s = resolveStart();
    const e = resolveEnd();
    if (!s || !e) {
      error = "Pick a start and an end first.";
      return;
    }
    await planWith(s, e, {
      profile: routePref === "smoothest" ? "pedestrian-smooth" : "pedestrian",
    });
  }

  interface PlanExtras {
    profile: "pedestrian" | "pedestrian-smooth";
    vias?: LonLat[];
    /** Speakable names parallel to `vias` (null = silent geometric via). */
    viaLabels?: (string | null)[];
    roundtrip?: boolean;
    /** NL utterance that produced this plan; stored on the trip so "Log
     *  route" can pair the generated route with its input. */
    nlUtterance?: string;
    /** Pregenerated route: exact polyline to use instead of calling the
     *  routing backend (gh-pages comparison segments, for testers). */
    presetName?: string;
    /** Already-fetched route (presets, refined open-ended loops). */
    route?: RouteResult;
    targetLengthFt?: number;
  }

  async function planWith(
    s: { pos: LonLat; label?: string },
    e: { pos: LonLat; label?: string },
    extras: PlanExtras,
  ) {
    busy = true;
    error = null;
    summary = null;
    announce("Planning route.", { interrupt: true });
    try {
      // Shared with mid-walk re-routing (lib/planTrip.ts): route fetch,
      // best-effort OSM enrichments, corner-first beacon placement.
      const trip = await buildTrip({
        start: s,
        end: e,
        vias: extras.vias,
        viaLabels: extras.viaLabels,
        roundtrip: extras.roundtrip,
        nlUtterance: extras.nlUtterance,
        presetName: extras.presetName,
        profile: extras.profile,
        driftFt,
        stepFt,
        route: extras.route,
        targetLengthFt: extras.targetLengthFt,
      });
      await saveCurrentTrip(trip);
      const surf = summarizeSurface(trip.surface ?? []);
      const surfaceSummary =
        surf.pavedFt + surf.unpavedFt === 0
          ? "Surface unknown"
          : `${Math.round(surf.unpavedFraction * 100)}% unpaved`;
      summary = `${summarizeTrip(trip)} ${surfaceSummary}.`;
      // Don't speak the summary here -- Navigate.svelte:start() will
      // announce "Navigation started. X beacons and Y crossings ahead..."
      // immediately after this returns, and using `interrupt: true` here
      // would cancel that. The summary is still visible on-screen and in
      // the aria-live region for screen readers.
      onPlanned(trip);
    } catch (err) {
      // A failed plan must never leave the previous route in play: a tester
      // who taps Navigate after "Routing failed" would otherwise be guided
      // along last time's walk with no indication anything went wrong.
      const reason =
        err instanceof PlanError ? err.message : `Routing failed: ${(err as Error).message}`;
      error = `${reason} No route is loaded.`;
      announce(`${reason} No route is loaded. Fix the request and plan again.`, {
        interrupt: true,
      });
      onPlanFailed?.();
    } finally {
      busy = false;
    }
  }

  /** Longest we wait for a one-shot GPS fix before carrying on without. */
  const LOCATION_WAIT_MS = 7_000;

  /** Best-effort location for "from here" utterances: reuse a fix we
   *  already have, else try a quiet one-shot grab. Never blocks the NL
   *  flow — resolveNlPlan speaks a clear error if it truly needs one. */
  async function bestEffortLocation(): Promise<LonLat | null> {
    if (currentLoc) return currentLoc.pos;
    try {
      // The Capacitor Geolocation plugin ignores `timeout` on iOS, and
      // after its first location error it stops delivering fixes, so this
      // promise can stay pending forever. Racing it against our own clock
      // is what keeps "Understanding..." from hanging before any network
      // request is made.
      const pos = await withTimeout(
        Geolocation.getCurrentPosition({
          enableHighAccuracy: true,
          timeout: 6_000,
          maximumAge: 60_000,
        }),
        LOCATION_WAIT_MS,
        null,
      );
      if (!pos) return null;
      currentLoc = {
        pos: [pos.coords.longitude, pos.coords.latitude],
        accuracyM: pos.coords.accuracy ?? Number.NaN,
      };
      return currentLoc.pos;
    } catch {
      return null;
    }
  }

  /** Warm everything "Understand" will need: the Fly proxy, and the
   *  park/nearby-places context for the user's position (cached). */
  function prewarmNl(): void {
    prewarmNlProxy();
    void bestEffortLocation().then((loc) => {
      if (loc) void getPlaceContext(loc);
    });
  }

  async function understand(utterance = nlText) {
    if (!utterance.trim() || nlBusy) return;
    // Tapping Understand while dictating is a normal flow (the partials
    // already filled the field). End the mic first so the recognizer
    // doesn't outlive planning and doesn't transcribe our own TTS.
    await stopListeningNow();
    nlBusy = true;
    nlPlan = null;
    nlClarify = null;
    nlOptions = null;
    nlError = null;
    error = null;
    try {
      const loc = await bestEffortLocation();
      const outcome = await resolveNlRequest(utterance, loc, (msg) =>
        announce(msg, { interrupt: true }),
      );
      if (outcome.kind === "clarify") {
        nlPendingUtterance = utterance;
        nlClarify = { question: outcome.question, options: outcome.options };
        const spokenOpts = outcome.options
          .map((o, i) => `${i + 1}: ${o}`)
          .join(". ");
        announce(`${outcome.question} ${spokenOpts}. Tap an answer, or say it again.`, {
          interrupt: true,
        });
        return;
      }
      if (outcome.kind === "options") {
        // Route every candidate now, so a loop the router cannot build is
        // never offered (field report: "suggested three, one failed to
        // plan") and each option speaks its real length.
        announce("Checking those loops.", { interrupt: true });
        const routed = await routeLoopOptions(outcome.options);
        if (!routed.length) {
          nlError =
            "I couldn't route any of those loops from here. Try naming a place to walk around.";
          announce(nlError, { interrupt: true });
          return;
        }
        if (routed.length === 1) {
          nlPlan = routed[0].plan;
          announce(`Planning: ${routed[0].plan.spokenSummary}. Press Confirm to plan.`, {
            interrupt: true,
          });
          return;
        }
        nlOptions = routed;
        announce(
          `I found ${routed.length} loops. ${routed.map((o) => o.label).join(". ")}. Tap one to plan it.`,
          { interrupt: true },
        );
        return;
      }
      nlPlan = outcome.plan;
      const confirmHint = outcome.plan.warnings.length
        ? "Press Confirm to plan anyway, or Cancel."
        : "Press Confirm to plan.";
      announce(`Planning: ${outcome.plan.spokenSummary}. ${confirmHint}`, {
        interrupt: true,
      });
    } catch (e) {
      const spoken =
        e instanceof NlRouteError
          ? e.spoken
          : "Something went wrong understanding that. Try the search boxes instead.";
      nlError = spoken;
      announce(spoken, { interrupt: true });
    } finally {
      nlBusy = false;
    }
  }

  /**
   * Route every suggested loop in parallel. Drops the ones the router
   * rejects, prefers real loops over ones that collapsed into an
   * out-and-back (when at least one real loop survives), orders by
   * closeness to the requested length, and attaches the routed polyline so
   * Confirm does not route again.
   */
  async function routeLoopOptions(
    options: Array<{ label: string; plan: NlPlan }>,
  ): Promise<Array<{ label: string; plan: NlPlan }>> {
    const results = await Promise.all(
      options.map(async (o) => {
        const p = o.plan;
        const profile =
          p.profile === "pedestrian-smooth" || routePref === "smoothest"
            ? "pedestrian-smooth"
            : "pedestrian";
        try {
          const refined = await refineLoopVias(
            p.start.pos, p.vias, p.targetLengthFt ?? 0,
            (v) => fetchRoute(p.start.pos, p.end.pos, profile, v),
            { synthetic: p.synthetic ?? false },
          );
          const lenFt = refined.route.distanceFt ?? polylineLengthFt(refined.route.coords);
          return {
            o, vias: refined.vias, route: refined.route, lenFt,
            overlap: loopOverlapFraction(refined.route.coords),
          };
        } catch {
          return null;
        }
      }),
    );
    const ok = results.filter((r): r is NonNullable<typeof r> => r != null);
    const real = ok.filter((r) => r.overlap <= LOOP_OVERLAP_MAX);
    const keep = real.length ? real : ok;
    const miss = (r: (typeof keep)[number]) =>
      Math.abs(r.lenFt - (r.o.plan.targetLengthFt ?? r.lenFt));
    keep.sort((a, b) => miss(a) - miss(b));
    return keep.map((r, i) => {
      const base = r.o.label.replace(/^Option \d+: /, "");
      const note = r.overlap > LOOP_OVERLAP_MAX ? ", mostly out and back" : "";
      const length = describeLengthFt(r.lenFt);
      return {
        label: `Option ${i + 1}: ${base}, ${length}${note}`,
        plan: {
          ...r.o.plan,
          vias: r.vias,
          route: r.route,
          spokenSummary: `${r.o.plan.spokenSummary}, ${length}${note}`,
        },
      };
    });
  }

  /** The user picked an answer to the model's question: re-run with the
   *  answer attached (the prompt treats "To clarify: X" as final). */
  async function answerClarify(option: string) {
    nlClarify = null;
    const base = nlPendingUtterance || nlText;
    await understand(`${base}. To clarify: ${option}`);
  }

  /** The user picked one of the candidate open-ended loops. */
  function chooseOption(i: number) {
    const o = nlOptions?.[i];
    if (!o) return;
    nlOptions = null;
    nlPlan = o.plan;
    announce(`Planning: ${o.plan.spokenSummary}. Press Confirm to plan.`, {
      interrupt: true,
    });
  }

  async function confirmNlPlan() {
    if (!nlPlan) return;
    const p = nlPlan;
    nlPlan = null;
    // An explicit "smoothest" ask in the utterance wins; otherwise follow
    // the Tuning tab's route preference.
    const profile =
      p.profile === "pedestrian-smooth" || routePref === "smoothest"
        ? "pedestrian-smooth"
        : "pedestrian";
    let vias = p.vias;
    let route: RouteResult | undefined = p.route;
    if (p.targetLengthFt && !route) {
      // Open-ended loop: route it now and (for synthetic corners) rescale
      // toward the requested length, then hand the final polyline to the
      // trip builder so the user hears the real duration before walking.
      busy = true;
      error = null;
      announce("Measuring the loop.", { interrupt: true });
      try {
        const refined = await refineLoopVias(
          p.start.pos, p.vias, p.targetLengthFt,
          (v) => fetchRoute(p.start.pos, p.end.pos, profile, v),
          { synthetic: p.synthetic ?? false },
        );
        vias = refined.vias;
        route = refined.route;
        const len = route.distanceFt ?? polylineLengthFt(route.coords);
        announce(`This loop is ${describeLengthFt(len)}.`, { interrupt: true });
      } catch (err) {
        busy = false;
        error = `Routing failed: ${(err as Error).message} No route is loaded.`;
        announce(error, { interrupt: true });
        onPlanFailed?.();
        return;
      }
    }
    await planWith(p.start, p.end, {
      profile,
      vias,
      viaLabels: p.viaLabels,
      roundtrip: p.roundtrip,
      nlUtterance: nlText.trim(),
      route,
      targetLengthFt: p.targetLengthFt,
    });
  }

  function cancelNlPlan() {
    nlPlan = null;
    nlClarify = null;
    nlOptions = null;
    announce("Cancelled.", { interrupt: true });
  }

  // Routing debug: live session category + hardware route, sampled right
  // after dictation and again once the restore/announcements settle.
  // Diagnoses "audio from the phone speaker with glasses connected".
  let audioRouteDebug = $state<string | null>(null);

  function refreshRouteDebug(): void {
    void debugAudioRoute().then((s) => { if (s) audioRouteDebug = s; });
    setTimeout(() => {
      void debugAudioRoute().then((s) => {
        if (s) audioRouteDebug = s;
      });
    }, 2500);
  }

  /**
   * Stop an in-flight dictation NOW, on whatever path leaves it behind.
   * Since build 29 the recognizer survives indefinitely (pre-29 a session
   * race killed it within ~1 s, which accidentally guaranteed it never
   * outlived this screen). An un-stopped recognizer keeps the shared
   * audio session in .playAndRecord — mic live (orange indicator), every
   * sound routed to the phone speaker instead of the glasses — for the
   * entire navigation that follows. So: stop it on mic-button toggle, on
   * Understand, and on unmount; startListening's finish() then restores
   * the session to playback.
   */
  async function stopListeningNow(): Promise<void> {
    listening = false;
    const h = listenHandle;
    listenHandle = null;
    await h?.stop();
  }

  onDestroy(() => { void stopListeningNow(); });

  // Simulator driver (VITE_SIMTEST=1 builds only; lib/simTest.ts): plan the
  // way the buttons do, for the T1.9 / CP2 planning-capture tests. Each
  // returns what happened; a planned trip opens Navigate as usual.
  if (__SIMTEST__) {
    let unregisterSim: (() => void) | null = null;
    let simDestroyed = false;
    void import("./lib/simTest").then((m) => {
      if (simDestroyed) return;
      unregisterSim = m.registerSimHooks({
        planPreset: async (name) => {
          for (let i = 0; i < 50 && presets == null; i++) {
            await new Promise((r) => setTimeout(r, 100)); // presets still loading
          }
          if (!presets?.some((p) => p.name === name)) return `no preset named ${name}`;
          presetSel = name;
          await planPreset();
          return error ? `failed: ${error}` : "planned";
        },
        planNl: async (text) => {
          nlText = text;
          await understand(text);
          if (nlClarify) return `clarify: ${nlClarify.question}`;
          if (nlOptions) return "options offered";
          if (nlError) return `failed: ${nlError}`;
          if (!nlPlan) return error ? `failed: ${error}` : "no plan";
          await confirmNlPlan();
          return error ? `failed: ${error}` : "planned";
        },
      });
    });
    onDestroy(() => {
      simDestroyed = true;
      unregisterSim?.();
    });
  }

  async function toggleListening() {
    if (listening) {
      await stopListeningNow();
      refreshRouteDebug();
      return;
    }
    prewarmNl();
    // Haptic + aria-live only, deliberately NOT spoken: a spoken prompt
    // here holds the shared audio session, gets cancelled milliseconds
    // later by startListening's own cancelSpeech(), and its trailing
    // session release raced the recognizer's mic activation — dictation
    // died after a brief window whenever the release landed second.
    void tickHaptic();
    announce("Listening. Tap again when you're done.",
             { interrupt: true, silent: true });
    listening = true;
    listenHandle = await startListening(
      (partial) => (nlText = partial),
      (finalText) => {
        listening = false;
        listenHandle = null;
        refreshRouteDebug();
        if (finalText) {
          nlText = finalText;
          void understand();
        }
      },
    );
    if (!listenHandle) listening = false;
  }
</script>

<section class="screen" aria-labelledby="plan-title">
  <h1 id="plan-title">Plan a trip</h1>
  <p class="muted">Enter where you're starting and where you're going.</p>

  {#if onAware}
    <button type="button" onclick={onAware}>
      Explore without a route — aware mode
    </button>
    <p class="muted small">
      Obstacle, crossing, and place callouts plus scene description, with no
      destination set. You can plan a trip at any time for beacon guidance.
    </p>
  {/if}

  <fieldset>
    <legend>Describe your walk</legend>
    <label for="nl-q">Say or type where you want to walk</label>
    <input id="nl-q" type="text" bind:value={nlText}
           enterkeyhint="go"
           aria-describedby="nl-help"
           placeholder="From the 90th Street entrance around the reservoir and back"
           onfocus={prewarmNl}
           onkeydown={(e) => e.key === "Enter" && understand()} />
    <p id="nl-help" class="muted small">
      Use the keyboard's microphone key to dictate. Loops, landmarks, and
      open-ended walks work: "around the reservoir and back", "a 20 minute
      walk". Pharos asks when a place is ambiguous and offers choices.
    </p>
    {#if audioRouteDebug}
      <p class="muted small">Audio route: {audioRouteDebug}</p>
    {/if}
    <div class="tabs">
      {#if micAvailable}
        <button type="button" onclick={toggleListening} aria-pressed={listening}>
          {listening ? "Stop listening" : "Speak"}
        </button>
      {/if}
      <button type="button" onclick={() => void understand()} disabled={nlBusy}>
        {nlBusy ? "Understanding..." : "Understand"}
      </button>
    </div>
    {#if nlError}
      <p class="error" role="alert">{nlError}</p>
    {/if}
    {#if nlClarify}
      <p class="ok" role="status">{nlClarify.question}</p>
      <div class="choices" role="group" aria-label="Answers">
        {#each nlClarify.options as opt, i (opt)}
          <button type="button" class="primary" onclick={() => void answerClarify(opt)}>
            {i + 1}. {opt}
          </button>
        {/each}
        <button type="button" onclick={cancelNlPlan}>Cancel</button>
      </div>
    {/if}
    {#if nlOptions}
      <p class="ok" role="status">Choose a walk:</p>
      <div class="choices" role="group" aria-label="Walk options">
        {#each nlOptions as o, i (o.label)}
          <button type="button" class="primary" onclick={() => chooseOption(i)}>
            {o.label}
          </button>
        {/each}
        <button type="button" onclick={cancelNlPlan}>Cancel</button>
      </div>
    {/if}
    {#if nlPlan}
      <p class="ok">{nlPlan.spokenSummary}</p>
      <p class="muted small">
        From {nlPlan.start.label} to {nlPlan.end.label}{nlPlan.vias.length
          ? ` via ${nlPlan.vias.length} waypoint${nlPlan.vias.length === 1 ? "" : "s"}`
          : ""}.
      </p>
      {#if nlPlan.warnings.length}
        <ul class="warnings" aria-label="Before you confirm">
          {#each nlPlan.warnings as w (w)}
            <li class="warn small">{w}</li>
          {/each}
        </ul>
      {/if}
      <div class="tabs">
        <button type="button" class="primary" onclick={confirmNlPlan} disabled={busy}>
          {busy ? "Planning..." : nlPlan.warnings.length ? "Confirm anyway and plan" : "Confirm and plan"}
        </button>
        <button type="button" onclick={cancelNlPlan}>Cancel</button>
      </div>
    {/if}
  </fieldset>

  <fieldset>
    <legend>Pregenerated test routes</legend>
    <label for="preset-sel">Expert comparison route</label>
    <select id="preset-sel" bind:value={presetSel}
            aria-describedby="preset-help"
            disabled={presets == null || presets.length === 0}>
      <option value="" disabled>
        {presets == null
          ? "Loading routes..."
          : presets.length === 0
            ? "Routes unavailable"
            : "Choose a route"}
      </option>
      {#each presetGroups as [group, routes] (group)}
        <optgroup label={group}>
          {#each routes as p (p.name)}
            <option value={p.name}>{p.name}</option>
          {/each}
        </optgroup>
      {/each}
    </select>
    <p id="preset-help" class="muted small">
      The exact routes from the beacon comparison page (Central Park and
      Prospect Park). Uses the published path as-is; beacons follow your
      drift setting below.
    </p>
    <button type="button" onclick={planPreset} disabled={busy || !presetSel}>
      {busy ? "Planning..." : "Plan pregenerated route"}
    </button>
  </fieldset>

  <fieldset>
    <legend>Start</legend>
    <div class="tabs" role="tablist" aria-label="Start input mode">
      <button type="button" role="tab" aria-selected={startMode === "search"}
              onclick={() => (startMode = "search")}>Search</button>
      <button type="button" role="tab" aria-selected={startMode === "coords"}
              onclick={() => (startMode = "coords")}>Coords</button>
      <button type="button" role="tab" aria-selected={startMode === "current"}
              onclick={() => (startMode = "current")}>Current</button>
    </div>
    {#if startMode === "search"}
      <label for="start-q">Address or place</label>
      <input id="start-q" type="search" bind:value={startQuery}
             aria-describedby="start-help"
             onkeydown={(e) => e.key === "Enter" && searchStart()} />
      <button type="button" onclick={searchStart} disabled={busy}>Find start</button>
      <p id="start-help" class="muted small">
        Results are listed nearest to you first. Powered by OpenStreetMap Nominatim.
      </p>
      {#if startResults.length}
        <ul class="results" role="listbox" aria-label="Start search results">
          {#each startResults as r (r.display)}
            <li>
              <button type="button"
                      class:selected={startSel === r}
                      aria-pressed={startSel === r}
                      onclick={() => (startSel = r)}>{r.display}{distanceLabel(r, startAnchor)}</button>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if startMode === "coords"}
      <label for="start-c">Start coordinates (lon,lat or lat,lon)</label>
      <!-- Plain text keyboard on purpose: iOS's decimal pad has no comma,
           minus, or Done key, which trapped testers in this field. A space
           or semicolon separator is accepted too. -->
      <input id="start-c" type="text" inputmode="text" autocomplete="off"
             autocapitalize="off" spellcheck="false" enterkeyhint="done"
             placeholder="-73.97, 40.77"
             bind:value={startCoordsText}
             onkeydown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()} />
      <p class="muted small">Paste or type both numbers; a space works instead of a comma.</p>
    {:else}
      <button type="button" onclick={useCurrentLocation} disabled={locBusy}>
        {locBusy ? "Getting GPS fix..." : currentLoc ? "Refresh current location" : "Use current location"}
      </button>
      {#if currentLoc}
        <p class="ok small">
          {currentLoc.pos[1].toFixed(5)}, {currentLoc.pos[0].toFixed(5)}
          {#if Number.isFinite(currentLoc.accuracyM)}
            (&plusmn;{Math.round(currentLoc.accuracyM)} m)
          {/if}
        </p>
      {:else}
        <p class="muted small">
          Grabs a one-shot GPS fix. iOS / Android will prompt for location
          permission the first time.
        </p>
      {/if}
    {/if}
  </fieldset>

  <fieldset>
    <legend>Destination</legend>
    <div class="tabs" role="tablist" aria-label="End input mode">
      <button type="button" role="tab" aria-selected={endMode === "search"}
              onclick={() => (endMode = "search")}>Search</button>
      <button type="button" role="tab" aria-selected={endMode === "coords"}
              onclick={() => (endMode = "coords")}>Coords</button>
      <button type="button" role="tab" aria-selected={endMode === "map"}
              onclick={() => (endMode = "map")}>Map</button>
    </div>
    {#if endMode === "search"}
      <label for="end-q">Address or place</label>
      <input id="end-q" type="search" bind:value={endQuery}
             onkeydown={(e) => e.key === "Enter" && searchEnd()} />
      <button type="button" onclick={searchEnd} disabled={busy}>Find destination</button>
      {#if endResults.length}
        <ul class="results" role="listbox" aria-label="Destination search results">
          {#each endResults as r (r.display)}
            <li>
              <button type="button"
                      class:selected={endSel === r}
                      aria-pressed={endSel === r}
                      onclick={() => (endSel = r)}>{r.display}{distanceLabel(r, endAnchor)}</button>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if endMode === "coords"}
      <label for="end-c">Destination coordinates (lon,lat or lat,lon)</label>
      <input id="end-c" type="text" inputmode="text" autocomplete="off"
             autocapitalize="off" spellcheck="false" enterkeyhint="done"
             placeholder="-73.96, 40.78"
             bind:value={endCoordsText}
             onkeydown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()} />
      <p class="muted small">Paste or type both numbers; a space works instead of a comma.</p>
    {:else}
      <p class="muted small">Tap the map to drop a destination pin.</p>
      <PickPointMap
        initialCenter={endMapPos ?? currentLoc?.pos ?? null}
        picked={endMapPos}
        onPick={(p) => (endMapPos = p)}
      />
      {#if endMapPos}
        <p class="ok small">
          Destination: {endMapPos[1].toFixed(5)}, {endMapPos[0].toFixed(5)}
        </p>
      {/if}
    {/if}
  </fieldset>

  <fieldset>
    <legend>Tuning</legend>
    <label for="drift-slider">
      Maximum drift: <strong>{driftFt} ft</strong>
    </label>
    <input id="drift-slider" type="range" min="1" max="150" step="1"
           bind:value={driftFt}
           aria-valuemin="1" aria-valuemax="150" aria-valuenow={driftFt}
           aria-valuetext="{driftFt} feet" />
    <p class="muted small">
      Lower drift = more beacons placed closer together. 5 ft is a good
      default; 1 ft hugs the path tightly but adds ~2x the beacons. High
      values keep only a handful of beacons at the sharpest corners
      (~90 ft approaches an expert's count).
    </p>

    <span id="route-pref-label" class="label">Route preference</span>
    <div class="tabs" role="tablist" aria-labelledby="route-pref-label">
      <button type="button" role="tab" aria-selected={routePref === "shortest"}
              onclick={() => (routePref = "shortest")}>Shortest</button>
      <button type="button" role="tab" aria-selected={routePref === "smoothest"}
              onclick={() => (routePref = "smoothest")}>Smoothest</button>
    </div>
    <p class="muted small">
      Shortest takes the shortest mapped footpath. Smoothest trades a little
      extra distance (about 1% on average) for noticeably fewer sharp turns at
      junctions -- easier to follow with audio guidance.
    </p>

    <p class="muted small">
      Beacons anchor at the sharpest turns first (corner-first), so audio cues
      land where you change heading.
    </p>
  </fieldset>

  <button type="button" class="primary" onclick={plan} disabled={busy}
          aria-describedby="plan-status">
    {busy ? "Planning..." : "Plan route"}
  </button>

  <p id="plan-status" class="status" aria-live="polite">
    {#if error}<span class="error">{error}</span>
    {:else if summary}<span class="ok">{summary}</span>
    {/if}
  </p>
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
  .muted { color: var(--text-muted); }
  .small { font-size: 0.9rem; }

  /* Fieldsets as cards. Floating the legend removes its special
     "on the border" rendering so it flows as the card's heading. */
  fieldset {
    margin: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    background: var(--surface);
    box-shadow: var(--shadow-1);
    padding: 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  legend {
    float: left;
    width: 100%;
    padding: 0;
    margin: 0 0 0.1rem;
    font-size: 0.8rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  label, .label { font-weight: 500; }

  input[type="search"], input[type="text"], select {
    -webkit-appearance: none;
    appearance: none;
    padding: 0.65rem 0.75rem;
    font-family: inherit;
    font-size: 1rem;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-s);
    min-height: 2.75rem;
  }
  input[type="search"]::placeholder, input[type="text"]::placeholder {
    color: var(--text-muted);
    opacity: 0.8;
  }
  input[type="range"] { width: 100%; }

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
    font-weight: 600;
    min-height: 4rem;
    font-size: 1.15rem;
  }
  button.primary:active { background: var(--accent-press); }
  /* Toggle buttons outside tablists (Speak, result rows): accent tint. */
  button[aria-pressed="true"], button.selected {
    background: var(--accent-tint);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .tabs { display: flex; gap: 0.5rem; }
  /* Co-planning answers / walk options: one full-width button per
     choice so each is a big, VoiceOver-friendly target. */
  .choices { display: flex; flex-direction: column; gap: 0.5rem; }
  .choices button { text-align: left; }
  .warnings { margin: 0; padding-left: 1.2rem; }
  .warn { color: var(--danger-text); }
  .tabs button { flex: 1; }
  /* Mode switchers as iOS-style segmented controls: inset track,
     selected segment filled with accent. */
  .tabs[role="tablist"] {
    background: var(--surface-2);
    border-radius: calc(var(--radius-s) + 3px);
    padding: 3px;
    gap: 3px;
  }
  .tabs[role="tablist"] button {
    border: none;
    background: transparent;
    font-weight: 600;
    border-radius: var(--radius-s);
  }
  .tabs[role="tablist"] button:active { background: var(--border); }
  .tabs[role="tablist"] [aria-selected="true"] {
    background: var(--accent);
    color: var(--on-accent);
  }
  .tabs[role="tablist"] [aria-selected="true"]:active {
    background: var(--accent-press);
  }

  .results {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    max-height: 16rem;
    overflow-y: auto;
  }
  .results button {
    text-align: left;
    width: 100%;
    white-space: normal;
  }
  .status { min-height: 1.5rem; margin: 0; }
  .error { color: var(--danger-text); font-weight: 500; }
  .ok    { color: var(--success-text); font-weight: 500; }
</style>
