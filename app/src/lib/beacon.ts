/**
 * Direct port of beacon_placement.py.
 *
 * Same names, same algorithms, same parameters; tested for byte-identical
 * output against the Python reference impl in app/test/parity.test.ts.
 *
 * Coordinates are everywhere [longitude, latitude] tuples in degrees.
 */

export type LonLat = readonly [number, number];

export const EARTH_RADIUS_FT = 20_902_231.0;
const DEG_TO_FT = (Math.PI / 180.0) * EARTH_RADIUS_FT;

// --------------------------------------------------------------------------- //
// Geo helpers
// --------------------------------------------------------------------------- //

export function haversineFt(p: LonLat, q: LonLat): number {
  const lon1 = (p[0] * Math.PI) / 180;
  const lat1 = (p[1] * Math.PI) / 180;
  const lon2 = (q[0] * Math.PI) / 180;
  const lat2 = (q[1] * Math.PI) / 180;
  const dlat = lat2 - lat1;
  const dlon = lon2 - lon1;
  const a =
    Math.sin(dlat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dlon / 2) ** 2;
  return 2 * EARTH_RADIUS_FT * Math.asin(Math.sqrt(a));
}

export function bearingDeg(p: LonLat, q: LonLat): number {
  const lon1 = (p[0] * Math.PI) / 180;
  const lat1 = (p[1] * Math.PI) / 180;
  const lon2 = (q[0] * Math.PI) / 180;
  const lat2 = (q[1] * Math.PI) / 180;
  const dlon = lon2 - lon1;
  const x = Math.sin(dlon) * Math.cos(lat2);
  const y =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dlon);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

export function angleDiffDeg(a: number, b: number): number {
  return Math.abs(((a - b + 540) % 360) - 180);
}

// --------------------------------------------------------------------------- //
// Resampling
// --------------------------------------------------------------------------- //

export function resamplePolyline(
  coords: readonly LonLat[],
  stepFt: number,
): LonLat[] {
  if (coords.length < 2) return coords.map((c) => [c[0], c[1]] as LonLat);
  const out: LonLat[] = [[coords[0][0], coords[0][1]]];
  let leftover = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const seg = haversineFt(a, b);
    if (seg === 0) continue;
    let d = stepFt - leftover;
    while (d <= seg) {
      const t = d / seg;
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      d += stepFt;
    }
    leftover = seg - (d - stepFt);
  }
  const last = coords[coords.length - 1];
  const tail = out[out.length - 1];
  if (tail[0] !== last[0] || tail[1] !== last[1]) {
    out.push([last[0], last[1]]);
  }
  return out;
}

// --------------------------------------------------------------------------- //
// Beacon placement (greedy forward walk)
// --------------------------------------------------------------------------- //

export interface BeaconResult {
  beacons: LonLat[];
  samples: LonLat[];
  indices: number[];
}

export function placeBeacons(
  coords: readonly LonLat[],
  angleThresholdDeg = 8.0,
  stepFt = 20.0,
  maxChordFt: number | null = null,
): BeaconResult {
  const samples = resamplePolyline(coords, stepFt);
  if (samples.length < 2) {
    return {
      beacons: samples.map((s) => [s[0], s[1]] as LonLat),
      samples,
      indices: samples.map((_, i) => i),
    };
  }

  const beacons: LonLat[] = [samples[0]];
  const indices: number[] = [0];
  let anchor = 0;
  while (anchor < samples.length - 1) {
    const ref = bearingDeg(samples[anchor], samples[anchor + 1]);
    let nextAnchor = samples.length - 1; // default: jump to the end
    for (let i = anchor + 2; i < samples.length; i++) {
      const cur = bearingDeg(samples[anchor], samples[i]);
      const angleOver = angleDiffDeg(cur, ref) > angleThresholdDeg;
      const chordOver =
        maxChordFt !== null &&
        haversineFt(samples[anchor], samples[i]) > maxChordFt;
      if (angleOver || chordOver) {
        nextAnchor = i - 1;
        break;
      }
    }
    beacons.push(samples[nextAnchor]);
    indices.push(nextAnchor);
    anchor = nextAnchor;
  }
  return { beacons, samples, indices };
}

// --------------------------------------------------------------------------- //
// Drift measurement
// --------------------------------------------------------------------------- //

export function chordDriftFt(
  samples: readonly LonLat[],
  indices: readonly number[],
): number {
  let worst = 0;
  for (let k = 0; k < indices.length - 1; k++) {
    const a = samples[indices[k]];
    const b = samples[indices[k + 1]];
    const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const bx = (b[0] - a[0]) * sx;
    const by = (b[1] - a[1]) * sy;
    const L = Math.hypot(bx, by) || 1.0;
    for (let j = indices[k] + 1; j < indices[k + 1]; j++) {
      const p = samples[j];
      const px = (p[0] - a[0]) * sx;
      const py = (p[1] - a[1]) * sy;
      const d = Math.abs(px * by - py * bx) / L;
      if (d > worst) worst = d;
    }
  }
  return worst;
}

// --------------------------------------------------------------------------- //
// Min-spacing post-process
// --------------------------------------------------------------------------- //

export function enforceMinSpacing(
  result: BeaconResult,
  minSpacingFt: number,
): BeaconResult {
  if (minSpacingFt <= 0 || result.beacons.length <= 2) return result;
  const keep: number[] = [0];
  let last = result.beacons[0];
  for (let i = 1; i < result.beacons.length - 1; i++) {
    if (haversineFt(last, result.beacons[i]) >= minSpacingFt) {
      keep.push(i);
      last = result.beacons[i];
    }
  }
  keep.push(result.beacons.length - 1);
  return {
    beacons: keep.map((i) => result.beacons[i]),
    samples: result.samples,
    indices: keep.map((i) => result.indices[i]),
  };
}

// --------------------------------------------------------------------------- //
// Autotune (Pareto search over angle x max_chord x min_spacing)
// --------------------------------------------------------------------------- //

export interface TuneResult {
  /** Placement method. Absent (legacy trips) means "greedy" autotune. */
  method?: "greedy" | "dp";
  /** Greedy-walk parameters; 0 / null placeholders for method "dp". */
  angleDeg: number;
  maxChordFt: number | null;
  minSpacingFt: number | null;
  driftFt: number;
  beaconCount: number;
  result: BeaconResult;
}

export const AUTOTUNE_ANGLES: readonly number[] = [
  1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0, 24.0,
];
export const AUTOTUNE_CAPS: readonly (number | null)[] = [
  60.0, 90.0, 120.0, 150.0, 200.0, 300.0, 500.0, 800.0, 1500.0, null,
];
export const AUTOTUNE_MIN_SPACINGS: readonly (number | null)[] = [
  null, 30.0, 50.0, 65.0, 100.0, 150.0, 200.0, 300.0, 500.0,
];

export interface ParetoOptions {
  stepFt?: number;
  angles?: readonly number[];
  maxChords?: readonly (number | null)[];
  minSpacings?: readonly (number | null)[];
}

export function paretoFrontier(
  coords: readonly LonLat[],
  opts: ParetoOptions = {},
): TuneResult[] {
  const stepFt = opts.stepFt ?? 20.0;
  const angles = opts.angles ?? AUTOTUNE_ANGLES;
  const maxChords = opts.maxChords ?? AUTOTUNE_CAPS;
  const minSpacings = opts.minSpacings ?? AUTOTUNE_MIN_SPACINGS;

  const points: TuneResult[] = [];
  for (const ang of angles) {
    for (const cap of maxChords) {
      const base = placeBeacons(coords, ang, stepFt, cap);
      for (const ms of minSpacings) {
        const r = !ms ? base : enforceMinSpacing(base, ms);
        const d = chordDriftFt(r.samples, r.indices);
        points.push({
          angleDeg: ang,
          maxChordFt: cap,
          minSpacingFt: ms,
          driftFt: d,
          beaconCount: r.beacons.length,
          result: r,
        });
      }
    }
  }
  // Sort by drift ascending; tie-break by beacon count ascending.
  points.sort((a, b) => a.driftFt - b.driftFt || a.beaconCount - b.beaconCount);
  const pareto: TuneResult[] = [];
  let bestB = Infinity;
  for (const p of points) {
    if (p.beaconCount < bestB) {
      pareto.push(p);
      bestB = p.beaconCount;
    }
  }
  return pareto;
}

export interface AutotuneOptions extends ParetoOptions {
  minSpacingFt?: number | null;
}

export function autotune(
  coords: readonly LonLat[],
  maxDriftFt: number,
  opts: AutotuneOptions = {},
): TuneResult {
  const stepFt = opts.stepFt ?? 20.0;
  const paretoOpts: ParetoOptions = {
    stepFt,
    angles: opts.angles,
    maxChords: opts.maxChords,
    minSpacings: opts.minSpacings,
  };
  if (opts.minSpacingFt != null) {
    paretoOpts.minSpacings = [opts.minSpacingFt];
  }
  const points = paretoFrontier(coords, paretoOpts);
  const feasible = points.filter((p) => p.driftFt <= maxDriftFt);
  if (feasible.length > 0) {
    // Tie-breaker: fewer beacons, then larger min-spacing.
    feasible.sort((a, b) => {
      if (a.beaconCount !== b.beaconCount) {
        return a.beaconCount - b.beaconCount;
      }
      return -((a.minSpacingFt ?? 0) - (b.minSpacingFt ?? 0));
    });
    return feasible[0];
  }
  return points.reduce((best, p) => (p.driftFt < best.driftFt ? p : best));
}

// --------------------------------------------------------------------------- //
// Corner-first placement (Douglas-Peucker)
//
// NOT part of the beacon_placement.py parity surface (parity.test.ts). The
// greedy walk above places beacons where its chord "breaks" -- the farthest
// point still within the angle threshold -- which often lands mid-straight
// while the actual turn apex is swallowed inside the next chord. DP inverts
// that: start with just the endpoints and repeatedly add the sample with the
// worst perpendicular deviation from the current chords, so the sharpest
// corners get beacons first.
// --------------------------------------------------------------------------- //

/** Default corner bias for DP placement (see DpOptions.turnGain). At 2, a
 *  right-angle corner outranks a straight-line sample of 3x its deviation,
 *  so high drift budgets spend their sparse beacons on turn apexes instead
 *  of long gentle arcs. Shared by Plan.svelte and the compare-page
 *  generator so the public page matches the app exactly. */
export const TURN_GAIN = 2.0;

export interface DpOptions {
  stepFt?: number;
  /** Stop once every chord's worst drift is <= this (ft). Default 0: keep
   *  splitting until maxCount (or perfectly collinear). */
  maxDriftFt?: number;
  /** Hard cap on beacon count, endpoints included. Default unbounded. */
  maxCount?: number;
  /** Corner bias: selection priority becomes
   *  deviation x (1 + turnGain x turnAngle / 90deg), so a right-angle corner
   *  with turnGain=2 outranks a straight-line sample of 3x its deviation.
   *  Deviation measures how far a chord strays; it under-values corners whose
   *  detour is shallow (a sharp jog that returns to the line within ~50 ft
   *  loses to a gentle arc bowing out hundreds). The bias spends the beacon
   *  budget on turn apexes first. maxDriftFt still applies to RAW deviation,
   *  so the drift guarantee is unchanged. Default 0: pure deviation. */
  turnGain?: number;
  /** Turn angle (deg) at/above which apexes become MANDATORY anchors,
   *  regardless of drift budget (see cornerAnchorIndices). turnGain only
   *  reorders drift splits; a sharp corner whose deviation is under budget
   *  still gets skipped without this. Default undefined/0: disabled. */
  cornerThresholdDeg?: number;
  /** Mandatory anchors as distance along the route polyline (ft) -- e.g.
   *  walkway forks from lib/forks.ts. Snapped to the nearest resampled
   *  sample (sample m sits at exactly m x stepFt along the polyline). */
  anchorsAlongFt?: readonly number[];
}

interface DpSpan {
  i: number;
  j: number;
  /** Interior sample with max selection score for chord i-j (-1 if none). */
  k: number;
  /** Selection score at k: raw deviation x turn factor. */
  d: number;
  /** Max RAW deviation over the span, for the maxDriftFt stop criterion. */
  dRaw: number;
}

/** Turn angle (deg) at each sample: direction change between the incoming and
 *  outgoing legs over a +-window samples span. 0 = straight, 180 = U-turn.
 *  The window smooths over resampling noise (default 3 samples = 60 ft at
 *  the 20 ft step). */
export function turnAnglesDeg(
  samples: readonly LonLat[],
  window = 3,
): Float64Array {
  const n = samples.length;
  const out = new Float64Array(n);
  for (let m = 1; m < n - 1; m++) {
    const a = samples[Math.max(0, m - window)];
    const p = samples[m];
    const b = samples[Math.min(n - 1, m + window)];
    const lat0 = (p[1] * Math.PI) / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const ux = (p[0] - a[0]) * sx;
    const uy = (p[1] - a[1]) * sy;
    const vx = (b[0] - p[0]) * sx;
    const vy = (b[1] - p[1]) * sy;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu === 0 || lv === 0) continue;
    const cos = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / (lu * lv)));
    out[m] = (Math.acos(cos) * 180) / Math.PI;
  }
  return out;
}

/** Default sharpness threshold for mandatory corner anchors: total turn
 *  of a corner cluster at/above this becomes a mandatory beacon. 30: a
 *  heading change you would notice and could mis-walk without a cue
 *  (field feedback flagged unmarked 39-46 degree bends). Shared by
 *  Plan.svelte, Navigate.svelte, and the compare-page generator. */
export const CORNER_ANCHOR_DEG = 30;

/** Raw-vertex corner clustering guards: only vertices turning at least
 *  this much can join a corner cluster (a smooth arc's 2-10 degree
 *  vertices never chain into a false corner)... */
const CORNER_VERTEX_MIN_DEG = 15;
/** ...consecutive same-direction vertices within this gap merge into one
 *  physical corner (routers often draw one bend as 2-3 vertices -- field
 *  case: a visually-single 100 degree hook drawn as 39+61 degree vertices
 *  41 ft apart)... */
const CORNER_CLUSTER_GAP_FT = 55;
/** ...and a cluster wider than this is a curve, not a corner. */
const CORNER_CLUSTER_MAX_SPAN_FT = 110;

/** Signed turn (deg) at vertex i of the raw polyline: + right, - left. */
function signedTurnDeg(prev: LonLat, at: LonLat, next: LonLat): number {
  const b1 = bearingDeg(prev, at);
  const b2 = bearingDeg(at, next);
  return ((b2 - b1 + 540) % 360) - 180;
}

/**
 * Corner positions (distance along the route, ft) extracted from the RAW
 * polyline vertices -- where the router put the actual corner points.
 *
 * The previous resample-then-window detector was structurally lossy: a
 * vertex falling between 20 ft samples split its turn across two samples
 * (a 74-degree corner read as two ~37s), wide windows let adjacent
 * opposite turns cancel, and window-sized NMS suppressed real corners 60
 * ft from a sharper neighbor. Field result: beacons bracketing corners
 * that never got their own anchor. Raw vertices have none of those
 * failure modes: exact angle at the exact point.
 *
 * Consecutive vertices turning the SAME direction within
 * CORNER_CLUSTER_GAP_FT merge into one physical corner (total angle,
 * apex = sharpest vertex); opposite-direction neighbors are distinct
 * corners and BOTH report. Clusters below thresholdDeg total, or wider
 * than CORNER_CLUSTER_MAX_SPAN_FT (a curve), are dropped.
 */
export interface CornerAnchor {
  alongFt: number;
  /** The exact raw-polyline vertex of the cluster apex -- beacons for
   *  corner anchors are placed AT this point, not at the nearest 20 ft
   *  resample position. */
  pos: LonLat;
  totalDeg: number;
}

export function cornerAnchorsAlongFt(
  coords: readonly LonLat[],
  thresholdDeg: number,
): CornerAnchor[] {
  const n = coords.length;
  if (n < 3) return [];
  interface V { alongFt: number; turn: number; pos: LonLat }
  const verts: V[] = [];
  let along = 0;
  for (let i = 1; i < n - 1; i++) {
    along += haversineFt(coords[i - 1], coords[i]);
    const turn = signedTurnDeg(coords[i - 1], coords[i], coords[i + 1]);
    if (Math.abs(turn) >= CORNER_VERTEX_MIN_DEG) {
      verts.push({ alongFt: along, turn, pos: coords[i] });
    }
  }

  const out: CornerAnchor[] = [];
  let k = 0;
  while (k < verts.length) {
    let total = verts[k].turn;
    let apex = verts[k];
    const first = verts[k];
    let last = verts[k];
    let j = k + 1;
    while (
      j < verts.length &&
      Math.sign(verts[j].turn) === Math.sign(first.turn) &&
      verts[j].alongFt - last.alongFt <= CORNER_CLUSTER_GAP_FT
    ) {
      total += verts[j].turn;
      if (Math.abs(verts[j].turn) > Math.abs(apex.turn)) apex = verts[j];
      last = verts[j];
      j++;
    }
    if (
      Math.abs(total) >= thresholdDeg &&
      last.alongFt - first.alongFt <= CORNER_CLUSTER_MAX_SPAN_FT
    ) {
      out.push({ alongFt: apex.alongFt, pos: apex.pos, totalDeg: Math.abs(total) });
    }
    k = j;
  }
  // Micro-jog merge: a street-corner curb cut is often drawn as two
  // opposite (or same) bends 10-25 ft apart -- one physical corner, and
  // two beacons that close are indistinguishable at GPS accuracy (field
  // case: doubled beacons after a crossing). Keep the sharper anchor.
  const merged: CornerAnchor[] = [];
  for (const a of out) {
    const prev = merged[merged.length - 1];
    if (prev && a.alongFt - prev.alongFt <= 25) {
      if (a.totalDeg > prev.totalDeg) merged[merged.length - 1] = a;
      continue;
    }
    merged.push(a);
  }
  return merged;
}

export function placeBeaconsDP(
  coords: readonly LonLat[],
  opts: DpOptions = {},
): BeaconResult {
  const stepFt = opts.stepFt ?? 20.0;
  const maxDriftFt = opts.maxDriftFt ?? 0;
  const maxCount = opts.maxCount ?? Infinity;
  const turnGain = opts.turnGain ?? 0;
  const samples = resamplePolyline(coords, stepFt);
  if (samples.length < 2) {
    return {
      beacons: samples.map((s) => [s[0], s[1]] as LonLat),
      samples,
      indices: samples.map((_, i) => i),
    };
  }

  // With turnGain=0 every factor is 1 and the walk reduces to classic DP.
  const angles = turnGain > 0 ? turnAnglesDeg(samples) : null;
  const factor = (m: number) => (angles ? 1 + (turnGain * angles[m]) / 90 : 1);

  // Same local-projection drift math as chordDriftFt, so the resulting
  // per-chord deviations agree with chordDriftFt(samples, indices).
  const measure = (i: number, j: number): DpSpan => {
    const a = samples[i];
    const b = samples[j];
    const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
    const sx = DEG_TO_FT * Math.cos(lat0);
    const sy = DEG_TO_FT;
    const bx = (b[0] - a[0]) * sx;
    const by = (b[1] - a[1]) * sy;
    const L = Math.hypot(bx, by);
    // Degenerate chord: on a loop the start==end chord has zero length, so
    // perpendicular deviation would measure every sample as 0 and DP would
    // stop at the coincident endpoints (one beacon for the whole loop).
    // Distance to the anchor point is the correct degenerate metric — the
    // first split then lands on the sample farthest around the loop and
    // normal DP proceeds on the two halves. Real chords are never this
    // short: interior samples only exist for spans wider than one 20 ft
    // resampling step.
    const degenerate = L < 1.0;
    let k = -1;
    let d = 0;
    let dRaw = 0;
    for (let m = i + 1; m < j; m++) {
      const p = samples[m];
      const px = (p[0] - a[0]) * sx;
      const py = (p[1] - a[1]) * sy;
      const dev = degenerate
        ? Math.hypot(px, py)
        : Math.abs(px * by - py * bx) / L;
      if (dev > dRaw) dRaw = dev;
      const score = dev * factor(m);
      if (score > d) {
        d = score;
        k = m;
      }
    }
    return { i, j, k, d, dRaw };
  };

  // Mandatory anchors: corner apexes + caller-supplied along-route points
  // (walkway forks / crossings). Merged, deduped to one per 100 ft (corner
  // apex wins -- its index is geometrically exact). Field data (zoo ->
  // Wollman): junctions cluster 10-90 ft around the bends they create, and
  // GPS accuracy is +-50-80 ft, so anchors within 5 samples are the same
  // physical decision point; narrower windows left a beacon on either
  // side of every corner. Endpoints excluded. Spans are then seeded BETWEEN
  // consecutive anchors, so every anchor is a beacon no matter what the
  // drift budget says. With no anchors this reduces to the single
  // (0, n-1) span -- exactly the previous behavior. Note maxCount below
  // the anchor count is not honored: mandatory wins.
  const last = samples.length - 1;
  const toIdx = (ft: number) =>
    Math.min(last - 1, Math.max(1, Math.round(ft / stepFt)));
  // Corner beacons render/announce at the EXACT raw vertex, not the
  // nearest resample position ("exactly on the corner" is the product
  // ask; the sample grid is internal bookkeeping).
  const cornerExact = new Map<number, LonLat>();
  if (opts.cornerThresholdDeg) {
    for (const c of cornerAnchorsAlongFt(coords, opts.cornerThresholdDeg)) {
      cornerExact.set(toIdx(c.alongFt), c.pos);
    }
  }
  const corner = [...cornerExact.keys()].sort((a, b) => a - b);
  // SLIGHT corners (below the mandatory threshold, >= 15 deg) don't get
  // their own beacon -- but when the DRIFT budget places a beacon within
  // a sample of one anyway, snap it onto the bend's exact vertex: the
  // beacon was going to be there anyway, on-the-corner beats near-the-
  // corner, and the count doesn't change. Never overrides a mandatory
  // corner's slot.
  if (opts.cornerThresholdDeg) {
    for (const c of cornerAnchorsAlongFt(coords, 15)) {
      const idx = toIdx(c.alongFt);
      for (const near of [idx - 1, idx, idx + 1]) {
        if (near < 1 || near > last - 1) continue;
        if (Math.abs(near * stepFt - c.alongFt) > 30) continue;
        if (!cornerExact.has(near)) cornerExact.set(near, c.pos);
      }
    }
  }
  const forkIdx = (opts.anchorsAlongFt ?? []).map(toIdx);
  // Corners are UNCONDITIONAL: every NMS apex is a geometrically distinct
  // turn (successive S-bend corners 100 ft apart each need their beacon --
  // a greedy merge here once swallowed a real 80-degree turn). Only
  // fork/crossing anchors dedupe: dropped within 5 samples (100 ft) of any
  // corner (park junctions sit at the bends they create, and GPS accuracy
  // is +-50-80 ft, so they are the same decision point) or within 2
  // samples of an already-kept fork.
  const anchors: number[] = corner.filter((i) => i >= 2 && i <= last - 2);
  for (const idx of [...forkIdx].sort((a, b) => a - b)) {
    if (idx < 2 || idx > last - 2) continue; // endpoint-adjacent: already covered
    if (corner.some((c) => Math.abs(c - idx) <= 5)) continue;
    if (anchors.some((a) => Math.abs(a - idx) <= 2)) continue;
    anchors.push(idx);
  }
  anchors.sort((a, b) => a - b);

  const seeds = [0, ...anchors, last];
  const spans: DpSpan[] = [];
  for (let s = 0; s < seeds.length - 1; s++) {
    spans.push(measure(seeds[s], seeds[s + 1]));
  }
  let count = seeds.length;
  while (count < maxCount) {
    let wi = 0;
    for (let s = 1; s < spans.length; s++) {
      if (spans[s].d > spans[wi].d) wi = s;
    }
    // Score ranks the queue, but the maxDriftFt contract is on raw drift: once
    // the score-ranked pick is already within drift, split whatever span still
    // violates it (turnGain=0 makes both picks identical).
    if (spans[wi].k >= 0 && spans[wi].dRaw <= maxDriftFt) {
      for (let s = 0; s < spans.length; s++) {
        if (spans[s].dRaw > spans[wi].dRaw) wi = s;
      }
    }
    const w = spans[wi];
    if (w.k < 0 || w.dRaw <= maxDriftFt || w.d <= 0) break;
    spans.splice(wi, 1, measure(w.i, w.k), measure(w.k, w.j));
    count++;
  }

  const indices = spans
    .map((s) => s.i)
    .concat(samples.length - 1)
    .sort((a, b) => a - b);
  return {
    beacons: indices.map(
      (i) => cornerExact.get(i) ?? ([samples[i][0], samples[i][1]] as LonLat),
    ),
    samples,
    indices,
  };
}

/** Per-beacon role, driving map color and arrival announcements. */
export type BeaconKind = "normal" | "crossing";

/**
 * Classify placed beacons: a beacon whose along-route position (sample
 * index x stepFt — resampling places sample m at exactly m x stepFt) lies
 * within toleranceFt of a street-crossing's along-route position is a
 * "crossing" beacon. Tolerance matches the anchor dedupe window (5
 * samples = 100 ft), so a crossing anchor that was merged into a nearby
 * corner apex still gets classified as a crossing.
 */
export function classifyBeacons(
  indices: readonly number[],
  stepFt: number,
  crossingAlongsFt: readonly number[],
  toleranceFt = 100,
): BeaconKind[] {
  return indices.map((idx) => {
    const alongFt = idx * stepFt;
    return crossingAlongsFt.some((c) => Math.abs(c - alongFt) <= toleranceFt)
      ? "crossing"
      : "normal";
  });
}

/** Drop-in TuneResult wrapper for placeBeaconsDP, so Plan/storage/Navigate
 *  can treat corner-first placement exactly like an autotune result. */
export function tuneDP(
  coords: readonly LonLat[],
  maxDriftFt: number,
  opts: {
    stepFt?: number;
    maxCount?: number;
    turnGain?: number;
    cornerThresholdDeg?: number;
    anchorsAlongFt?: readonly number[];
  } = {},
): TuneResult {
  const result = placeBeaconsDP(coords, {
    stepFt: opts.stepFt,
    maxDriftFt,
    maxCount: opts.maxCount,
    turnGain: opts.turnGain,
    cornerThresholdDeg: opts.cornerThresholdDeg,
    anchorsAlongFt: opts.anchorsAlongFt,
  });
  return {
    method: "dp",
    angleDeg: 0,
    maxChordFt: null,
    minSpacingFt: null,
    driftFt: chordDriftFt(result.samples, result.indices),
    beaconCount: result.beacons.length,
    result,
  };
}

// --------------------------------------------------------------------------- //
// Convenience
// --------------------------------------------------------------------------- //

export function polylineLengthFt(coords: readonly LonLat[]): number {
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    total += haversineFt(coords[i], coords[i + 1]);
  }
  return total;
}
