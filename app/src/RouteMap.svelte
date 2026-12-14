<script lang="ts">
  /**
   * Live debug/visualization map for the navigation flow.
   *
   * Shows:
   *   - the OSRM/Valhalla pedestrian polyline (blue)
   *   - every beacon (numbered circle; the next-target beacon is filled
   *     in green so you can see what the audio engine is steering toward)
   *   - the user's current GPS fix (red dot + accuracy radius circle)
   *
   * It exists primarily to debug "why hasn't beacon 1 arrived yet?" -- you
   * can usually see at a glance that the start of the polyline is on the
   * sidewalk 30+ ft from the building centroid, and/or that the GPS fix
   * has a ±20m accuracy ring drowning the 15 ft arrival radius.
   *
   * No native dependency: pure Leaflet over OSM tiles. Works in PWA and
   * Capacitor iOS/Android WKWebView/WebView.
   *
   * Test mode layers (plan.md T3.1; all props default empty, so the
   * production map is unchanged): raw fixes as canvas-rendered dots
   * coloured by accuracy (thousands of points stay fast), one polyline per
   * GPS strategy (the selected one solid, the others thin dashed), event
   * pins (turn now / beacon confirmed / shadow confirm, labelled "turn now
   * · 12 ft early"), truth taps as squares, and a scrub cursor. Live
   * walks pass growing arrays plus `layerVersion`; only the new points are
   * drawn. Each layer can be shown or hidden with the checkbox list under
   * the map, or by a parent through `setLayer(id, on)` (ids: raw, rings,
   * events, truth, track:<strategy>).
   */
  import { onDestroy, onMount } from "svelte";
  import L from "leaflet";
  import "leaflet/dist/leaflet.css";

  import type { BeaconKind, LonLat } from "./lib/beacon";
  import { accColor, TRACK_COLORS } from "./lib/testLogStats";
  import type { CrossingWaypoint } from "./lib/crossings";
  import {
    mergeSurfaceSpans,
    summarizeSurface,
    type SurfaceClass,
    type SurfaceSegment,
  } from "./lib/surface";

  interface Props {
    routeCoords: readonly LonLat[];
    beacons: readonly LonLat[];
    /** Parallel to beacons; "crossing" renders amber (street-crossing
     *  safety beacon). Shorter/absent = all normal (legacy trips). */
    beaconKinds?: readonly BeaconKind[];
    nextBeaconIdx: number;
    userPos: LonLat | null;
    accuracyM: number | null;
    arrivalRadiusFt: number;
    crossings?: readonly CrossingWaypoint[];
    surface?: readonly SurfaceSegment[];
    // ---- test mode layers (T3.1)
    rawFixes?: readonly { pos: LonLat; acc: number }[];
    tracks?: Readonly<Record<string, readonly LonLat[]>>;
    selectedTrack?: string;
    events?: readonly { pos: LonLat; type: string; label: string }[];
    truthMarks?: readonly { pos: LonLat; label: string }[];
    /** Bump when the arrays above grew in place (live walk). */
    layerVersion?: number;
    /** Scrub cursor (Test logs session view). */
    cursor?: LonLat | null;
    /** Keep the map centred on userPos. */
    follow?: boolean;
    /** Taller map for the session view. */
    tall?: boolean;
  }

  const {
    routeCoords,
    beacons,
    beaconKinds = [],
    nextBeaconIdx,
    userPos,
    accuracyM,
    arrivalRadiusFt,
    crossings = [],
    surface = [],
    rawFixes = [],
    tracks = {},
    selectedTrack = "",
    events = [],
    truthMarks = [],
    layerVersion = 0,
    cursor = null,
    follow = false,
    tall = false,
  }: Props = $props();

  // ---- test mode layers (T3.1)
  const EVENT_COLORS: Record<string, string> = {
    turn_now: "#dc2626",
    beacon_confirmed: "#111827",
    shadow_confirm: "#9333ea",
  };
  const hasTestLayers = $derived(
    rawFixes.length > 0 || Object.keys(tracks).length > 0 || events.length > 0 || truthMarks.length > 0,
  );
  /** Layer visibility (ids: raw, rings, events, truth, track:<id>). */
  let visible = $state<Record<string, boolean>>({ rings: false });
  const isOn = (id: string) => visible[id] ?? true;
  const layerIds = $derived([
    ...(rawFixes.length ? ["raw", "rings"] : []),
    ...Object.keys(tracks).map((t) => `track:${t}`),
    ...(events.length ? ["events"] : []),
    ...(truthMarks.length ? ["truth"] : []),
  ]);

  /** Show or hide one layer (Test logs screen, Simulator driver). */
  export function setLayer(id: string, on: boolean): void {
    visible = { ...visible, [id]: on };
  }
  /** Current visibility, for dump-state. */
  export function layerState(): Record<string, boolean> {
    return Object.fromEntries(layerIds.map((id) => [id, isOn(id)]));
  }

  let canvas: L.Renderer | null = null;
  let rawLayer: L.LayerGroup | null = null;
  let ringLayer: L.LayerGroup | null = null;
  let eventLayer: L.LayerGroup | null = null;
  let truthLayer: L.LayerGroup | null = null;
  const trackLines = new Map<string, L.Polyline>();
  let drawnRaw = 0;
  let drawnEvents = 0;
  let drawnTruth = 0;
  const drawnTrack = new Map<string, number>();
  let cursorMarker: L.CircleMarker | null = null;
  const ll = (p: LonLat): L.LatLngTuple => [p[1], p[0]];

  // Surface palette: paved = the usual route blue, unpaved = warm brown,
  // unknown = grey dashed (OSM has no surface tag here — missing data, not a
  // claim either way). Kept distinct from the crossings green/amber/red.
  const SURFACE_COLORS: Record<SurfaceClass, string> = {
    paved: "#246",
    unpaved: "#b4530a",
    unknown: "#999",
  };

  // Derived once per surface change: contiguous same-class spans for drawing,
  // and a summary for the legend.
  const surfaceSpans = $derived(mergeSurfaceSpans(surface));
  const surfaceSummary = $derived(summarizeSurface(surface));
  const hasSurface = $derived(surface.length > 0);

  const FT_PER_M = 3.28084;

  let mapEl: HTMLDivElement;
  let map: L.Map | null = null;
  let routeLine: L.Polyline | null = null;
  let surfaceLayer: L.LayerGroup | null = null;
  let beaconLayer: L.LayerGroup | null = null;
  let crossingLayer: L.LayerGroup | null = null;
  let userMarker: L.CircleMarker | null = null;
  let userAccuracy: L.Circle | null = null;
  let arrivalRing: L.Circle | null = null;
  let didFitBounds = false;

  onMount(() => {
    map = L.map(mapEl, {
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);

    routeLine = L.polyline(
      routeCoords.map(([lng, lat]) => [lat, lng] as L.LatLngTuple),
      { color: "#246", weight: 4, opacity: 0.85 },
    ).addTo(map);

    surfaceLayer = L.layerGroup().addTo(map);
    beaconLayer = L.layerGroup().addTo(map);
    crossingLayer = L.layerGroup().addTo(map);
    redrawSurface();
    redrawBeacons();
    redrawCrossings();

    canvas = L.canvas({ padding: 0.5 });
    rawLayer = L.layerGroup();
    ringLayer = L.layerGroup();
    eventLayer = L.layerGroup();
    truthLayer = L.layerGroup();
    syncTestLayers();

    // Initial fit: route bounds.
    if (routeLine.getBounds().isValid()) {
      map.fitBounds(routeLine.getBounds(), { padding: [24, 24] });
      didFitBounds = true;
    }
  });

  onDestroy(() => {
    map?.remove();
    map = null;
  });

  function redrawSurface(): void {
    if (!surfaceLayer || !routeLine) return;
    surfaceLayer.clearLayers();

    // No surface data: leave the plain blue route line as-is.
    if (!hasSurface) {
      routeLine.setStyle({ opacity: 0.85 });
      return;
    }

    // Surface data present: the colored spans cover the whole route, so hide
    // the base line (kept only for fitBounds) and draw a polyline per span.
    routeLine.setStyle({ opacity: 0 });
    for (const span of surfaceSpans) {
      const pts = routeCoords
        .slice(span.fromIdx, span.toIdx + 1)
        .map(([lng, lat]) => [lat, lng] as L.LatLngTuple);
      if (pts.length < 2) continue;
      const color = SURFACE_COLORS[span.surface];
      L.polyline(pts, {
        color,
        weight: 5,
        opacity: 0.9,
        dashArray: span.surface === "unknown" ? "5 6" : undefined,
      })
        .bindTooltip(
          `${span.surface}${span.rawValue ? ` (${span.rawValue})` : ""} · ${Math.round(span.lengthFt)} ft`,
          { direction: "top", offset: [0, -4], className: "surface-label" },
        )
        .addTo(surfaceLayer!);
    }
  }

  function redrawBeacons(): void {
    if (!beaconLayer || !map) return;
    beaconLayer.clearLayers();
    beacons.forEach(([lng, lat], i) => {
      const isNext = i === nextBeaconIdx;
      const isPast = i < nextBeaconIdx;
      const isCrossing = beaconKinds[i] === "crossing";
      // Crossing beacons stay amber even when past (the safety context of
      // the walked route is still legible); the next-target ring + radius
      // still marks which one is live.
      const fill = isCrossing
        ? isPast ? "#fcd34d" : "#f59e0b"
        : isNext ? "#1a6" : isPast ? "#bbb" : "#fff";
      const stroke = isCrossing
        ? isPast ? "#b45309" : "#92400e"
        : isNext ? "#0a4" : isPast ? "#888" : "#246";
      const m = L.circleMarker([lat, lng], {
        radius: isNext ? 9 : 6,
        color: stroke,
        weight: 2,
        fillColor: fill,
        fillOpacity: 1,
      }).bindTooltip(isCrossing ? `${i + 1} ⚠` : `${i + 1}`, {
        permanent: true,
        direction: "top",
        offset: [0, -6],
        className: "beacon-label",
      });
      m.addTo(beaconLayer!);
    });

    // Also render the arrival-radius ring around the next target beacon
    // so the GPS-accuracy-vs-radius mismatch is visible.
    if (arrivalRing) {
      arrivalRing.remove();
      arrivalRing = null;
    }
    const next = beacons[nextBeaconIdx];
    if (next) {
      const [lng, lat] = next;
      arrivalRing = L.circle([lat, lng], {
        radius: arrivalRadiusFt / FT_PER_M, // metres
        color: "#1a6",
        weight: 1,
        opacity: 0.6,
        fillOpacity: 0.08,
        dashArray: "4 4",
      });
      if (map) arrivalRing.addTo(map);
    }
  }

  function redrawCrossings(): void {
    if (!crossingLayer) return;
    crossingLayer.clearLayers();
    crossings.forEach((c) => {
      const [lng, lat] = c.pos;
      // Use orange/red palette for crossings so they stand out from
      // beacons (blue/green) and the user dot (red+white outline).
      const fill =
        c.kind === "signals" ? "#1a6" : // green: traffic-signalled
        c.kind === "marked"  ? "#d80" : // amber: marked but no signal
        c.kind === "unmarked" ? "#c33" : // red: unmarked, dangerous
        "#888";                          // grey: unknown
      const tooltip = describeCrossing(c);
      L.circleMarker([lat, lng], {
        radius: 6,
        color: "#fff",
        weight: 2,
        fillColor: fill,
        fillOpacity: 1,
      })
        .bindTooltip(tooltip, {
          direction: "top",
          offset: [0, -6],
          className: "crossing-label",
        })
        .addTo(crossingLayer!);
    });
  }

  function describeCrossing(c: CrossingWaypoint): string {
    const parts: string[] = [];
    if (c.kind === "signals") parts.push("signal");
    else if (c.kind === "marked") parts.push("marked");
    else if (c.kind === "unmarked") parts.push("unmarked");
    else parts.push("crossing");
    if (c.tactile === true) parts.push("tactile");
    if (c.audibleSignal === true) parts.push("audible");
    if (c.refugeIsland) parts.push("island");
    return parts.join(" / ");
  }

  /** Draw what is new in the test layers (everything after a shrink). */
  function syncTestLayers(): void {
    if (!map || !rawLayer || !ringLayer || !eventLayer || !truthLayer || !canvas) return;
    if (rawFixes.length < drawnRaw) { rawLayer.clearLayers(); ringLayer.clearLayers(); drawnRaw = 0; }
    for (let i = drawnRaw; i < rawFixes.length; i++) {
      const f = rawFixes[i];
      const color = accColor(f.acc);
      L.circleMarker(ll(f.pos), {
        renderer: canvas, radius: 3, weight: 0, fillColor: color, fillOpacity: 0.85,
      }).addTo(rawLayer);
      if (f.acc > 0) {
        L.circle(ll(f.pos), { renderer: canvas, radius: f.acc, color, weight: 1, opacity: 0.25, fill: false })
          .addTo(ringLayer);
      }
    }
    drawnRaw = rawFixes.length;

    for (const [id, pts] of Object.entries(tracks)) {
      const sel = id === selectedTrack;
      let line = trackLines.get(id);
      const style = {
        color: TRACK_COLORS[id] ?? "#444",
        weight: sel ? 4 : 2,
        opacity: sel ? 0.95 : 0.75,
        dashArray: sel ? undefined : "6 5",
      };
      if (!line) {
        line = L.polyline(pts.map(ll), style);
        trackLines.set(id, line);
        drawnTrack.set(id, pts.length);
      } else {
        line.setStyle(style);
        const n = drawnTrack.get(id) ?? 0;
        if (pts.length < n || pts.length - n > 50) line.setLatLngs(pts.map(ll));
        else for (let i = n; i < pts.length; i++) line.addLatLng(ll(pts[i]));
        drawnTrack.set(id, pts.length);
      }
    }
    for (const [id, line] of trackLines) {
      if (!(id in tracks)) { line.remove(); trackLines.delete(id); drawnTrack.delete(id); }
    }

    if (events.length < drawnEvents) { eventLayer.clearLayers(); drawnEvents = 0; }
    for (let i = drawnEvents; i < events.length; i++) {
      const e = events[i];
      L.circleMarker(ll(e.pos), {
        renderer: canvas, // thousands of pins on a 2 h walk: canvas, not SVG
        radius: e.type === "shadow_confirm" ? 4 : 6,
        color: "#fff", weight: 1.5, fillColor: EVENT_COLORS[e.type] ?? "#444", fillOpacity: 1,
      }).bindTooltip(e.label, { direction: "top", offset: [0, -6], className: "beacon-label" }).addTo(eventLayer);
    }
    drawnEvents = events.length;

    if (truthMarks.length < drawnTruth) { truthLayer.clearLayers(); drawnTruth = 0; }
    for (let i = drawnTruth; i < truthMarks.length; i++) {
      const m = truthMarks[i];
      L.marker(ll(m.pos), {
        icon: L.divIcon({ className: "truth-pin", iconSize: [14, 14], iconAnchor: [7, 7] }),
        keyboard: false,
      }).bindTooltip(m.label, { direction: "top", offset: [0, -8], className: "beacon-label" }).addTo(truthLayer);
    }
    drawnTruth = truthMarks.length;
    applyVisibility();
  }

  function applyVisibility(): void {
    if (!map) return;
    const show = (layer: L.Layer | null, on: boolean) => {
      if (!layer || !map) return;
      if (on && !map.hasLayer(layer)) layer.addTo(map);
      if (!on && map.hasLayer(layer)) layer.remove();
    };
    show(rawLayer, rawFixes.length > 0 && isOn("raw"));
    show(ringLayer, rawFixes.length > 0 && isOn("rings"));
    show(eventLayer, events.length > 0 && isOn("events"));
    show(truthLayer, truthMarks.length > 0 && isOn("truth"));
    for (const [id, line] of trackLines) show(line, isOn(`track:${id}`));
  }

  function updateCursor(): void {
    if (!map) return;
    if (!cursor) { cursorMarker?.remove(); cursorMarker = null; return; }
    if (!cursorMarker) {
      cursorMarker = L.circleMarker(ll(cursor), {
        radius: 10, color: "#111", weight: 3, fillOpacity: 0,
      }).addTo(map);
    } else {
      cursorMarker.setLatLng(ll(cursor));
    }
  }

  function updateUser(): void {
    if (!map) return;
    if (!userPos) {
      userMarker?.remove();
      userAccuracy?.remove();
      userMarker = null;
      userAccuracy = null;
      return;
    }
    const [lng, lat] = userPos;
    if (!userMarker) {
      userMarker = L.circleMarker([lat, lng], {
        radius: 7,
        color: "#fff",
        weight: 2,
        fillColor: "#c33",
        fillOpacity: 1,
      }).addTo(map);
    } else {
      userMarker.setLatLng([lat, lng]);
    }

    if (accuracyM != null && Number.isFinite(accuracyM) && accuracyM > 0) {
      if (!userAccuracy) {
        userAccuracy = L.circle([lat, lng], {
          radius: accuracyM,
          color: "#c33",
          weight: 1,
          opacity: 0.4,
          fillOpacity: 0.08,
        }).addTo(map);
      } else {
        userAccuracy.setLatLng([lat, lng]);
        userAccuracy.setRadius(accuracyM);
      }
    } else if (userAccuracy) {
      userAccuracy.remove();
      userAccuracy = null;
    }

    if (follow) map.panTo([lat, lng], { animate: false });

    // First time we get a fix, expand bounds to include the user so
    // they're not staring at a route on the other side of the screen.
    if (!didFitBounds && routeLine) {
      const b = routeLine.getBounds().extend([lat, lng]);
      map.fitBounds(b, { padding: [24, 24] });
      didFitBounds = true;
    }
  }

  $effect(() => {
    void nextBeaconIdx; // dependency
    void beacons;
    redrawBeacons();
  });

  $effect(() => {
    void crossings;
    redrawCrossings();
  });

  $effect(() => {
    void surface;
    redrawSurface();
  });

  $effect(() => {
    void userPos;
    void accuracyM;
    void follow;
    updateUser();
  });

  $effect(() => {
    void layerVersion;
    void rawFixes;
    void tracks;
    void selectedTrack;
    void events;
    void truthMarks;
    syncTestLayers();
  });

  $effect(() => {
    void visible;
    applyVisibility();
  });

  $effect(() => {
    void cursor;
    updateCursor();
  });

  const LAYER_LABELS: Record<string, string> = {
    raw: "Raw fixes", rings: "Accuracy rings", events: "Event pins", truth: "Mark corner taps",
  };
</script>

<div class="map" class:tall bind:this={mapEl} role="img" aria-label="Route map (visual only)"></div>

{#if hasTestLayers}
  <fieldset class="layer-list">
    <legend>Map layers</legend>
    {#each layerIds as id (id)}
      <label class="layer-item">
        <input type="checkbox" checked={isOn(id)} onchange={(e) => setLayer(id, e.currentTarget.checked)} />
        {#if id.startsWith("track:")}
          <span class="swatch" style:background={TRACK_COLORS[id.slice(6)] ?? "#444"}></span>
          {id.slice(6)}{id.slice(6) === selectedTrack ? " (selected)" : ""}
        {:else}
          {LAYER_LABELS[id] ?? id}
        {/if}
      </label>
    {/each}
    {#if rawFixes.length}
      <span class="acc-legend" aria-hidden="true">
        <span class="dot" style:background="#16a34a"></span>&lt;5 m
        <span class="dot" style:background="#eab308"></span>5–10
        <span class="dot" style:background="#f97316"></span>10–20
        <span class="dot" style:background="#dc2626"></span>&gt;20 m
      </span>
    {/if}
  </fieldset>
{/if}

{#if hasSurface}
  <div class="surface-legend" aria-hidden="true">
    <span class="swatch paved"></span> Paved
    <span class="swatch unpaved"></span> Unpaved
    <span class="swatch unknown"></span> Unknown
    <span class="legend-stat">
      {#if surfaceSummary.pavedFt + surfaceSummary.unpavedFt === 0}
        surface unknown
      {:else}
        {Math.round(surfaceSummary.unpavedFraction * 100)}% unpaved
      {/if}
    </span>
  </div>
{/if}

<style>
  .map {
    width: 100%;
    height: 16rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    overflow: hidden;
    box-shadow: var(--shadow-1);
    background: var(--surface-2);
  }
  .map.tall { height: 28rem; }
  .layer-list {
    display: flex; flex-wrap: wrap; gap: 0.25rem 0.9rem; align-items: center;
    margin-top: 0.4rem; font-size: 0.85rem; border: 1px solid var(--border);
    border-radius: var(--radius-m); padding: 0.3rem 0.6rem;
  }
  .layer-item { display: inline-flex; align-items: center; gap: 0.3rem; min-height: 2.75rem; }
  .layer-item .swatch { display: inline-block; width: 0.9rem; height: 0.25rem; border-radius: 1px; }
  .acc-legend { display: inline-flex; align-items: center; gap: 0.25rem; color: var(--text-muted); }
  .acc-legend .dot { display: inline-block; width: 0.55rem; height: 0.55rem; border-radius: 50%; margin-left: 0.3rem; }
  :global(.truth-pin) { background: #facc15; border: 2px solid #111; transform: rotate(45deg); }
  /* Dark mode: gently dim the OSM tiles so the map doesn't glare next
     to dark surfaces. Deliberately subtle -- no invert/hue-rotate --
     so the route/beacon/crossing colors stay exactly as coded. */
  @media (prefers-color-scheme: dark) {
    .map :global(.leaflet-tile) {
      filter: brightness(0.86) contrast(1.04);
    }
  }
  /* Leaflet beacon labels: small bold black-on-white pills. */
  :global(.beacon-label) {
    background: #fff;
    color: #111;
    border: 1px solid #888;
    border-radius: 0.25rem;
    padding: 0 0.25rem;
    font-size: 0.7rem;
    font-weight: 700;
    box-shadow: none;
  }
  :global(.beacon-label::before) {
    display: none;
  }
  :global(.crossing-label) {
    background: #fffbe6;
    color: #5a3a00;
    border: 1px solid #d80;
    border-radius: 0.25rem;
    padding: 0 0.3rem;
    font-size: 0.7rem;
    font-weight: 600;
    box-shadow: none;
  }
  :global(.crossing-label::before) {
    display: none;
  }
  :global(.surface-label) {
    background: #fff;
    color: #111;
    border: 1px solid #888;
    border-radius: 0.25rem;
    padding: 0 0.3rem;
    font-size: 0.7rem;
    font-weight: 600;
    box-shadow: none;
  }
  :global(.surface-label::before) {
    display: none;
  }

  .surface-legend {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-wrap: wrap;
    margin-top: 0.4rem;
    font-size: 0.8rem;
    color: var(--text-muted);
  }
  .surface-legend .swatch {
    display: inline-block;
    width: 0.9rem;
    height: 0.25rem;
    border-radius: 1px;
  }
  .surface-legend .swatch.paved {
    background: #246;
  }
  .surface-legend .swatch.unpaved {
    background: #b4530a;
  }
  .surface-legend .swatch.unknown {
    background: repeating-linear-gradient(
      90deg,
      #999 0,
      #999 4px,
      transparent 4px,
      transparent 8px
    );
  }
  .surface-legend .legend-stat {
    margin-left: auto;
    font-weight: 600;
  }
</style>
