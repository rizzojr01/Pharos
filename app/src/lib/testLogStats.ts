/**
 * Test logs: parsing and statistics for one recorded walk (plan.md T3.3).
 *
 * Why: a walk's session folder (lib/testLog.ts) holds every fix, event and
 * truth tap, but the questions Shubham asks of it are short: "did the turn
 * cue fire at the corner, and how early or late?", "which GPS method was
 * closest to where I really was?", "is the recording itself complete?".
 * These pure functions answer them from the two files, for the Test logs
 * screen (TestLogs.svelte) and its map; they are unit-tested on a
 * hand-built session with known answers (app/test/fixtures/session-small).
 *
 * Definitions (feet, + = early, i.e. before the corner along the route):
 *   turn_now distance   the selected strategy's position when "Turn ... now"
 *                       was spoken vs the corner beacon it confirmed:
 *                       `distFt` straight line, `earlyFt` = corner along -
 *                       position along (projection onto the route)
 *   shadow distance     the same for each shadow strategy's shadow_confirm
 *   truth offset (s)    turn_now time minus the Mark corner tap at that
 *                       beacon (+ = the cue came after the tap = late)
 *   truth error         per strategy, distance from its position at the fix
 *                       nearest a tap to the tapped beacon; mean / median /
 *                       p90 per strategy. Undone taps are ignored.
 *
 * Re-routes: a walk can have several routes. Each successful `reroute`
 * event carries the new trip, and from that moment the beacon numbers, the
 * corners and the along-route distances are the new trip's. Every record is
 * measured against the route in force at its own time (`legs`), and the
 * turn-beacon table has one block of rows per route (`BeaconRow.leg`).
 *
 * Node-safe imports only (beacon.ts, crossings.ts).
 */

import { haversineFt, type LonLat } from "./beacon.ts";
import { cumulativePolylineLengthsFt, projectPointOntoPolylineFt } from "./crossings.ts";

/** Accuracy colour bands for raw dots (metres): < 5 green, 5-10 yellow,
 *  10-20 orange, > 20 red. */
export const ACC_BANDS = [
  { maxM: 5, color: "#16a34a" },
  { maxM: 10, color: "#eab308" },
  { maxM: 20, color: "#f97316" },
  { maxM: Infinity, color: "#dc2626" },
] as const;

export function accColor(accM: number | null | undefined): string {
  if (accM == null || !Number.isFinite(accM) || accM < 0) return ACC_BANDS[3].color;
  for (const b of ACC_BANDS) if (accM < b.maxM) return b.color;
  return ACC_BANDS[3].color;
}

/** One colour per strategy track (selected = solid, others dashed). */
export const TRACK_COLORS: Record<string, string> = {
  raw: "#6b7280",
  "snap-blend": "#2563eb",
  "snap-hard": "#7c3aed",
  "avg-n": "#db2777",
  wavg: "#ea580c",
  "kalman-cv": "#0891b2",
  "along-1d": "#16a34a",
};

// ---------------------------------------------------------------- parsing

export type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface ParsedSession {
  meta: Rec | null;
  end: Rec | null;
  gps: Rec[];
  fixes: Rec[];
  events: Rec[];
  shadow: Rec[];
  truths: Rec[];
  /** Lines that did not parse (a cut-off last line after a crash). */
  badLines: number;
}

function lines(text: string): { recs: Rec[]; bad: number } {
  const recs: Rec[] = [];
  let bad = 0;
  for (const l of text.split("\n")) {
    if (!l) continue;
    try { recs.push(JSON.parse(l)); } catch { bad++; }
  }
  return { recs, bad };
}

export function parseSession(gpsText: string, analysisText: string): ParsedSession {
  const g = lines(gpsText);
  const a = lines(analysisText);
  const out: ParsedSession = {
    meta: null, end: null, gps: g.recs, fixes: [], events: [], shadow: [], truths: [],
    badLines: g.bad + a.bad,
  };
  for (const r of a.recs) {
    switch (r.k) {
      case "meta": out.meta = r; break;
      case "end": out.end = r; break;
      case "fix": out.fixes.push(r); break;
      case "event": out.events.push(r); break;
      case "shadow_confirm": out.shadow.push(r); break;
      case "truth": out.truths.push(r); break;
    }
  }
  return out;
}

// ---------------------------------------------------------------- quality

export interface RecordingQuality {
  fixCount: number;
  meanIntervalMs: number | null;
  longestGapMs: number;
  gpsGapEvents: number;
  batchedDeliveries: number;
  durationMs: number | null;
}

export function recordingQuality(s: ParsedSession): RecordingQuality {
  const src = s.gps.length ? s.gps : s.fixes;
  const ts = src.map((r) => r.t).filter((t): t is number => typeof t === "number");
  let longest = 0;
  for (let i = 1; i < ts.length; i++) longest = Math.max(longest, ts[i] - ts[i - 1]);
  // A batched delivery = one CLLocationManager callback carrying > 1 fix;
  // gps.jsonl marks each with batch [index, size]; count index 0 of size > 1.
  const batched = s.gps.filter((g) => Array.isArray(g.batch) && g.batch[1] > 1 && g.batch[0] === 0).length;
  return {
    fixCount: ts.length,
    meanIntervalMs: ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / (ts.length - 1) : null,
    longestGapMs: longest,
    gpsGapEvents: s.events.filter((e) => e.type === "gps_gap").length,
    batchedDeliveries: batched,
    durationMs: s.end?.durationMs ?? (ts.length > 1 ? ts[ts.length - 1] - ts[0] : null),
  };
}

// ---------------------------------------------------------------- per beacon

interface Geometry {
  route: LonLat[];
  cum: number[];
  beacons: LonLat[];
  along: number[];
  turns: ({ kind: string } | null)[];
}

function geometryOf(trip: Rec | undefined, derived: Rec | undefined): Geometry | null {
  if (!trip?.route?.coords?.length || !trip?.tune?.result?.beacons) return null;
  const route = trip.route.coords as LonLat[];
  const cum = cumulativePolylineLengthsFt(route);
  return {
    route, cum,
    beacons: trip.tune.result.beacons,
    along: (derived?.beaconAlongFts as number[]) ?? [],
    turns: (derived?.beaconTurns as ({ kind: string } | null)[]) ?? [],
  };
}

/** One route of the walk: the trip at the start, then one per successful
 *  re-route, in force from `fromT` (ms) until the next one. */
export interface Leg { fromT: number; g: Geometry }

export function legs(s: ParsedSession): Leg[] {
  const out: Leg[] = [];
  const g0 = geometryOf(s.meta?.trip, s.meta?.derived);
  if (g0) out.push({ fromT: -Infinity, g: g0 });
  for (const e of s.events) {
    if (e.type !== "reroute" || !e.ok || !e.trip) continue;
    const g = geometryOf(e.trip, e.derived);
    if (g) out.push({ fromT: e.t, g });
  }
  return out;
}

function legIndexAt(L: Leg[], t: number): number {
  let k = -1;
  for (let i = 0; i < L.length; i++) if (L[i].fromT <= t) k = i;
  return k;
}
const geometryAt = (L: Leg[], t: number): Geometry | null => L[legIndexAt(L, t)]?.g ?? null;

const isTurn = (g: Geometry, i: number) => !!g.turns[i] && g.turns[i]!.kind !== "straight";

/** + = early (before the corner along the route). Projection with the
 *  beacon's own along as the prior, so a doubled-back route picks the
 *  copy at that corner. */
function earlyFt(g: Geometry, idx: number, pos: LonLat): number {
  const p = projectPointOntoPolylineFt(pos, g.route, g.cum, g.along[idx] ?? null);
  return (g.along[idx] ?? p.distanceAlongRouteFt) - p.distanceAlongRouteFt;
}

export interface BeaconRow {
  /** Which route of the walk (0 = planned, 1 = after the first re-route). */
  leg: number;
  beaconIdx: number;
  kind: string;
  turnNow: { distFt: number; earlyFt: number; t: number } | null;
  /** strategy id -> its shadow_confirm distance (first confirm of that beacon). */
  shadow: Record<string, { distFt: number; earlyFt: number; t: number }>;
  /** turn_now time minus the Mark corner tap at this beacon (s, + = late). */
  truthOffsetS: number | null;
}

export function beaconStats(s: ParsedSession): BeaconRow[] {
  const L = legs(s);
  const allTaps = activeTaps(s);
  const rows: BeaconRow[] = [];
  L.forEach(({ fromT, g }, leg) => {
    const toT = L[leg + 1]?.fromT ?? Infinity;
    const inLeg = (t: number) => t >= fromT && t < toT;
    const events = s.events.filter((e) => inLeg(e.t));
    const shadowRecs = s.shadow.filter((c) => inLeg(c.t));
    const taps = allTaps.filter((t) => inLeg(t.t));
    for (let i = 0; i < g.beacons.length; i++) {
      if (!isTurn(g, i)) continue;
      const tn = events.find((e) => e.type === "turn_now" && e.confirmedIdx === i && e.nav);
      const turnNow = tn
        ? { distFt: haversineFt(tn.nav, g.beacons[i]), earlyFt: earlyFt(g, i, tn.nav), t: tn.t }
        : null;
      const shadow: BeaconRow["shadow"] = {};
      for (const c of shadowRecs) {
        if (c.beaconIdx !== i || !c.pos || shadow[c.strategy]) continue;
        shadow[c.strategy] = { distFt: haversineFt(c.pos, g.beacons[i]), earlyFt: earlyFt(g, i, c.pos), t: c.t };
      }
      const tap = taps.find((t) => t.nearestIdx === i);
      rows.push({
        leg,
        beaconIdx: i,
        kind: g.turns[i]!.kind,
        turnNow,
        shadow,
        truthOffsetS: tn && tap ? (tn.t - tap.t) / 1000 : null,
      });
    }
  });
  return rows;
}

// ---------------------------------------------------------------- truth taps

/** Mark corner taps that were not undone. */
export function activeTaps(s: ParsedSession): Rec[] {
  const undone = new Set(s.truths.filter((t) => t.undone).map((t) => t.markId));
  return s.truths.filter((t) => !t.undone && !undone.has(t.markId) && t.nearestIdx != null);
}

export interface ErrorStats { n: number; meanFt: number; medianFt: number; p90Ft: number; values: number[] }

/** Nearest-rank quantile of a sorted array (p in 0..1). */
export function quantile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return NaN;
  const k = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[k - 1];
}

function errorStats(values: number[]): ErrorStats {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  const median = n === 0 ? NaN : n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  return { n, meanFt: n ? s.reduce((a, b) => a + b, 0) / n : NaN, medianFt: median, p90Ft: quantile(s, 0.9), values: s };
}

/** Per strategy (and `nav`, the position navigation used), the error at
 *  each active truth tap. */
export function truthErrors(s: ParsedSession): Record<string, ErrorStats> {
  const L = legs(s);
  if (!L.length) return {};
  const taps = activeTaps(s);
  const per: Record<string, number[]> = {};
  for (const tap of taps) {
    // nearestIdx is a beacon of the route in force when the tap was made
    const corner = geometryAt(L, tap.t)?.beacons[tap.nearestIdx];
    if (!corner || !s.fixes.length) continue;
    let best = s.fixes[0];
    for (const f of s.fixes) if (Math.abs(f.t - tap.t) < Math.abs(best.t - tap.t)) best = f;
    const add = (id: string, p: LonLat | null | undefined) => {
      if (!p) return;
      (per[id] ??= []).push(haversineFt(p, corner));
    };
    add("nav", best.selectedPos ?? best.nav);
    for (const [id, o] of Object.entries(best.strategies ?? {})) {
      const out = o as { lon?: number; lat?: number };
      if (out.lon != null && out.lat != null) add(id, [out.lon, out.lat]);
    }
  }
  return Object.fromEntries(Object.entries(per).map(([id, v]) => [id, errorStats(v)]));
}

// ---------------------------------------------------------------- map layers

export interface MapLayers {
  rawFixes: { pos: LonLat; acc: number }[];
  tracks: Record<string, LonLat[]>;
  selectedTrack: string;
  events: { pos: LonLat; type: string; label: string }[];
  truthMarks: { pos: LonLat; label: string }[];
}

/** Everything the RouteMap layers need, from a parsed session. */
export function sessionLayers(s: ParsedSession): MapLayers {
  const L = legs(s);
  const rawFixes = s.fixes
    .filter((f) => f.lon != null && f.lat != null)
    .map((f) => ({ pos: [f.lon, f.lat] as LonLat, acc: f.acc ?? -1 }));
  const tracks: Record<string, LonLat[]> = {};
  for (const f of s.fixes) {
    for (const [id, o] of Object.entries(f.strategies ?? {})) {
      const out = o as { lon?: number; lat?: number };
      if (out.lon != null && out.lat != null) (tracks[id] ??= []).push([out.lon, out.lat]);
    }
  }
  const selected = s.fixes.find((f) => f.selected)?.selected ?? "snap-blend";
  if (!Object.keys(tracks).length) {
    tracks[selected] = s.fixes.filter((f) => f.nav).map((f) => f.nav as LonLat);
  }
  const fmt = (ft: number) => `${Math.round(Math.abs(ft))} ft ${ft >= 0 ? "early" : "late"}`;
  const events: MapLayers["events"] = [];
  for (const e of s.events) {
    if (!e.nav) continue;
    const g = geometryAt(L, e.t);
    if (e.type === "turn_now" && g && e.confirmedIdx != null) {
      events.push({ pos: e.nav, type: "turn_now", label: `turn now · ${fmt(earlyFt(g, e.confirmedIdx, e.nav))}` });
    } else if (e.type === "beacon_confirmed") {
      events.push({ pos: e.nav, type: "beacon_confirmed", label: `beacon ${e.beaconIdx} confirmed (${e.rule})` });
    }
  }
  for (const c of s.shadow) {
    if (!c.pos) continue;
    const g = geometryAt(L, c.t);
    events.push({
      pos: c.pos,
      type: "shadow_confirm",
      label: `${c.strategy} · beacon ${c.beaconIdx}${g ? ` · ${fmt(earlyFt(g, c.beaconIdx, c.pos))}` : ""}`,
    });
  }
  const truthMarks = activeTaps(s)
    .filter((t) => t.raw)
    .map((t) => ({ pos: t.raw as LonLat, label: `mark ${t.markId} · beacon ${t.nearestIdx}` }));
  return { rawFixes, tracks, selectedTrack: selected, events, truthMarks };
}
