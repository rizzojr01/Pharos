/**
 * Giles's route-creation ruleset, operationalized as per-route conformance
 * tests over the Sheldon (Central Park V2) and Russ/Robbie (Prospect Park
 * comparison) expert sets. Routes failing any hard rule are weeded out of
 * the published compare page + analysis (Russ's original 30 segments are
 * excluded from publication by decision, not by this test).
 *
 * Ruleset -> tests (thresholds documented inline):
 *  R1 "A to B"              start/end >= 200 ft apart (not a loop) AND
 *                           waypoints project monotonically along the route
 *                           (no backtracking; 100 ft slack for GPS jitter).
 *  R2 "Shortest path,       expert waypoints stray <= 150 ft (the project's
 *      reasonably smooth"   established path-match bound) from the OSRM
 *                           shortest OR smoothest route.
 *  R3 "Beacons at           when the route has >= 3 known fork/crossing
 *      decision points"     anchors, >= 40% of them have an expert waypoint
 *                           within 100 ft along-route.
 *  R4/R5 "POIs, curves"     justifications for waypoints (not requirements):
 *                           named OSM POI within 70 ft, or local route turn
 *                           >= 25 deg within a +/-60 ft window.
 *  R6 "Least necessary"     >= 60% of interior waypoints justified by
 *                           decision point, POI, curve, or being <= 100 ft
 *                           from start/end; below that = superfluous.
 *
 * Output: tools/ruleset_survivors.json  { survivors: [names], verdicts: [...] }
 * Usage:  node --experimental-strip-types tools/ruleset_conformance.mts
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { EARTH_RADIUS_FT, type LonLat } from "../app/src/lib/beacon.ts";
import {
  cumulativePolylineLengthsFt,
  pointAtAlongFt,
  projectPointOntoPolylineFt,
} from "../app/src/lib/crossings.ts";

const LOOP_MIN_SEPARATION_FT = 200;
const MONOTONE_SLACK_FT = 100;
const PATH_MATCH_FT = 150;
const ANCHOR_COVER_FT = 100;
const ANCHOR_COVER_MIN_FRAC = 0.4;
const ANCHOR_COVER_MIN_COUNT = 3;
const POI_NEAR_FT = 70;
const CURVE_WINDOW_FT = 60;
const CURVE_MIN_DEG = 25;
const JUSTIFIED_MIN_FRAC = 0.6;
const ENDPOINT_NEAR_FT = 100;

const OVERPASS = "https://pharos-overpass.fly.dev/api/interpreter";
const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DEG_TO_FT = (Math.PI / 180) * EARTH_RADIUS_FT;
function haversineFt(a: LonLat, b: LonLat): number {
  const lat0 = (((a[1] + b[1]) / 2) * Math.PI) / 180;
  return Math.hypot((b[0] - a[0]) * DEG_TO_FT * Math.cos(lat0), (b[1] - a[1]) * DEG_TO_FT);
}

/** Local turn (deg) of the route inside +/-window around alongFt. */
function localTurnDeg(coords: LonLat[], cum: number[], alongFt: number, windowFt: number): number {
  const a = pointAtAlongFt(coords, cum, Math.max(0, alongFt - windowFt));
  const m = pointAtAlongFt(coords, cum, alongFt);
  const b = pointAtAlongFt(coords, cum, Math.min(cum[cum.length - 1], alongFt + windowFt));
  const h = (p: LonLat, q: LonLat) =>
    Math.atan2(q[0] - p[0], q[1] - p[1]) * (180 / Math.PI);
  let d = h(m, b) - h(a, m);
  d = ((d + 540) % 360) - 180;
  return Math.abs(d);
}

interface Wp { lat: number; lon: number }
interface Seg { name: string; park: string; waypoints: Wp[]; expert: string; dir: string }
interface Anchors { forksAlongFt: number[]; crossingsAlongFt: number[] }

async function poisNear(coords: LonLat[]): Promise<LonLat[]> {
  // Named, categorized features (nearby.ts's definition of a "place"),
  // one bbox query per route against our own instance.
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const [lon, lat] of coords) {
    s = Math.min(s, lat); n = Math.max(n, lat);
    w = Math.min(w, lon); e = Math.max(e, lon);
  }
  const pad = 0.0004; // ~44 m
  const b = `(${s - pad},${w - pad},${n + pad},${e + pad})`;
  const keys = ["amenity", "tourism", "leisure", "shop", "historic"];
  const clauses = keys.flatMap((k) => [`node["name"]["${k}"]${b};`, `way["name"]["${k}"]${b};`]);
  const q = `[out:json][timeout:20];(${clauses.join("")});out tags center;`;
  const res = await fetch(OVERPASS, {
    method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: q,
  });
  if (!res.ok) throw new Error(`overpass HTTP ${res.status}`);
  const data = (await res.json()) as {
    elements?: Array<{ lat?: number; lon?: number; center?: { lat: number; lon: number } }>;
  };
  return (data.elements ?? [])
    .map((el) => (el.lat != null ? [el.lon!, el.lat] : el.center ? [el.center.lon, el.center.lat] : null))
    .filter((p): p is LonLat => p != null);
}

async function main() {
  const sheldon = JSON.parse(await readFile(join(here, "sheldon_waypoints.json"), "utf8")) as Seg[];
  const rr = JSON.parse(await readFile(join(here, "russ_robbie_waypoints.json"), "utf8")) as Seg[];
  const segs: Seg[] = [
    ...sheldon.map((s) => ({ ...s, expert: "Sheldon", dir: "sheldon" })),
    ...rr.map((s) => ({ ...s, expert: "Russ/Robbie", dir: "russ_robbie" })),
  ];
  const anchors = JSON.parse(await readFile(join(here, "segment_anchors.json"), "utf8")) as
    Record<string, Anchors>;

  const verdicts: Array<Record<string, unknown>> = [];
  for (const seg of segs) {
    const out = JSON.parse(
      await readFile(join(here, seg.dir, `${seg.name}_app_output.json`), "utf8"),
    );
    const wpts: LonLat[] = seg.waypoints.map((w) => [w.lon, w.lat] as LonLat);

    // Pick the better-matching route variant (rule 2's "reasonably smooth"
    // clause: either profile counts).
    const variants: Array<[string, LonLat[] | null]> = [
      ["shortest", out.routeCoords], ["smoothest", out.smoothRouteCoords ?? null],
    ];
    let best = { variant: "shortest", coords: out.routeCoords as LonLat[], offFt: Infinity };
    for (const [variant, coords] of variants) {
      if (!coords) continue;
      const cum = cumulativePolylineLengthsFt(coords);
      const off = Math.max(...wpts.map((p) => projectPointOntoPolylineFt(p, coords, cum).offRouteFt));
      if (off < best.offFt) best = { variant, coords, offFt: off };
    }
    const coords = best.coords;
    const cum = cumulativePolylineLengthsFt(coords);

    // R1: not a loop + monotone progression.
    const separationFt = haversineFt(wpts[0], wpts[wpts.length - 1]);
    const alongs = wpts.map((p) => projectPointOntoPolylineFt(p, coords, cum).distanceAlongRouteFt);
    let backtrackFt = 0;
    for (let i = 1; i < alongs.length; i++) {
      backtrackFt = Math.max(backtrackFt, Math.max(0, alongs[i - 1] - alongs[i]));
    }
    const r1 = separationFt >= LOOP_MIN_SEPARATION_FT && backtrackFt <= MONOTONE_SLACK_FT;

    // R2: path match.
    const r2 = best.offFt <= PATH_MATCH_FT;

    // Anchor positions (fork + crossing along-route -> points).
    const a = anchors[`${seg.name}/${best.variant}`] ?? { forksAlongFt: [], crossingsAlongFt: [] };
    const anchorAlongs = [...a.forksAlongFt, ...a.crossingsAlongFt];

    // R3: decision-point coverage.
    const covered = anchorAlongs.filter((af) =>
      alongs.some((wf) => Math.abs(wf - af) <= ANCHOR_COVER_FT)).length;
    const coverFrac = anchorAlongs.length ? covered / anchorAlongs.length : 1;
    const r3 = anchorAlongs.length < ANCHOR_COVER_MIN_COUNT || coverFrac >= ANCHOR_COVER_MIN_FRAC;

    // R4-R6: waypoint justification.
    let pois: LonLat[] = [];
    try { pois = await poisNear(coords); } catch { /* POI justification unavailable */ }
    await sleep(300);
    const total = cum[cum.length - 1];
    const interior = wpts.slice(1, -1);
    let justified = 0;
    const reasons: string[] = [];
    interior.forEach((p, idx) => {
      const along = alongs[idx + 1];
      const nearEnd = along <= ENDPOINT_NEAR_FT || total - along <= ENDPOINT_NEAR_FT;
      const nearAnchor = anchorAlongs.some((af) => Math.abs(af - along) <= ANCHOR_COVER_FT);
      const nearPoi = pois.some((q) => haversineFt(p, q) <= POI_NEAR_FT);
      const curve = localTurnDeg(coords, cum, along, CURVE_WINDOW_FT) >= CURVE_MIN_DEG;
      if (nearEnd || nearAnchor || nearPoi || curve) justified++;
      else reasons.push(`wp${idx + 2} unexplained`);
    });
    const justFrac = interior.length ? justified / interior.length : 1;
    const r6 = justFrac >= JUSTIFIED_MIN_FRAC;

    const pass = r1 && r2 && r3 && r6;
    verdicts.push({
      name: seg.name, expert: seg.expert, variant: best.variant,
      pass,
      r1_aToB: r1, separationFt: Math.round(separationFt), backtrackFt: Math.round(backtrackFt),
      r2_pathMatch: r2, offRouteFt: Math.round(best.offFt),
      r3_decisionPoints: r3, anchorCount: anchorAlongs.length, anchorCoverFrac: +coverFrac.toFixed(2),
      r6_leastNecessary: r6, interiorWpts: interior.length, justifiedFrac: +justFrac.toFixed(2),
      poiCount: pois.length,
      notes: reasons.join("; "),
    });
    console.log(`${pass ? "PASS" : "FAIL"} ${seg.name} ` +
      `[off ${best.offFt.toFixed(0)}ft/${best.variant}, sep ${separationFt.toFixed(0)}ft, ` +
      `back ${backtrackFt.toFixed(0)}ft, anchors ${covered}/${anchorAlongs.length}, ` +
      `justified ${(justFrac * 100).toFixed(0)}%]` +
      (pass ? "" : `  <- ${[!r1 && "R1 A-to-B", !r2 && "R2 path", !r3 && "R3 decisions", !r6 && "R6 superfluous"].filter(Boolean).join(", ")}`));
  }

  const survivors = verdicts.filter((v) => v.pass).map((v) => v.name as string);
  await writeFile(join(here, "ruleset_survivors.json"),
    JSON.stringify({
      generated: "ruleset_conformance.mts",
      thresholds: {
        LOOP_MIN_SEPARATION_FT, MONOTONE_SLACK_FT, PATH_MATCH_FT, ANCHOR_COVER_FT,
        ANCHOR_COVER_MIN_FRAC, ANCHOR_COVER_MIN_COUNT, POI_NEAR_FT,
        CURVE_WINDOW_FT, CURVE_MIN_DEG, JUSTIFIED_MIN_FRAC,
      },
      survivors, verdicts,
    }, null, 1));
  console.log(`\n${survivors.length}/${verdicts.length} routes survive`);
}

await main();
