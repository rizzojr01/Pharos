/**
 * Offline replay of a recorded test-mode walk (plan.md T4.2).
 *
 * Why: the meeting distrusted the synthetic GPS error model. A recorded
 * walk has the real fixes, so this feeds a session's gps.jsonl, in
 * timestamp order, through the app's own code (app/src/lib/gpsStrategy.ts
 * for every strategy, lib/shadowArrival.ts + lib/arrival.ts for the beacon
 * confirm rules, the same way sim_core.mts reuses app code) and reports,
 * per strategy, where each turn beacon would have triggered and the error at
 * every Mark corner tap. `--strategy-params` / `--avg-n` change the
 * strategies' numbers, so methods can be tuned on real walks without
 * walking again.
 *
 * Fidelity (CP7): with default parameters the replay must reproduce what
 * the app logged live; if it doesn't, the app and this tool run different
 * logic and field results can't be trusted. Per fix it rebuilds the inputs
 * Navigate used from the session's own records: the projection prior
 * (last on-route navigation along, else the target beacon's along), the
 * arrival / inner radii and navigation's target (from the fix record),
 * trip changes at `reroute` events (new route, beacons, trackers), and
 * `strategy_change` events. It then checks:
 *   - every strategy's position equals the logged one (max difference, ft);
 *   - shadow confirms equal the live `shadow_confirm` records (same beacon,
 *     same fix, distance to the corner within 1 ft);
 *   - the selected strategy's triggers equal the live `turn_now` events
 *     (distance to the corner within 1 ft);
 *   - the error at truth taps equals the Test logs screen's
 *     (lib/testLogStats.ts truthErrors on the logged positions).
 *
 * Output: a console table and <out>/replay_<sid>.csv (strategy, beacon,
 * trigger time, distance to the corner, along offset), plus replay_<sid>.json.
 *
 * Usage: node --experimental-strip-types tools/arrival_sim/replay_session.mts
 *          <session dir | run dir with PharosTestLogs/> [--out DIR]
 *          [--strategy-params '{"kalmanQMps2":1.0}'] [--avg-n 5]
 * Exits 1 when, with default parameters, the replay disagrees with the app.
 */
import fs from "node:fs";
import path from "node:path";

import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";
import { beaconAlongsFt, cumulativePolylineLengthsFt, projectPointOntoPolylineFt } from "../../app/src/lib/crossings.ts";
import {
  SNAP_MAX_OFFROUTE_FT, STRATEGIES, STRATEGY_ORDER,
  type GpsStrategy, type StrategyId, type StrategyParams,
} from "../../app/src/lib/gpsStrategy.ts";
import { ShadowArrivalTracker } from "../../app/src/lib/shadowArrival.ts";
import { parseSession, truthErrors, type Rec } from "../../app/src/lib/testLogStats.ts";

// Navigate.svelte values the confirm rules need (names kept).
const PASSED_FT = 20;
const LOOP_CLOSE_FT = 150;
const LOOP_MIN_PROGRESS = 0.5;
const MATCH_FT = 1;
/** Logged positions vs replayed: timestamps are stored to the millisecond
 *  (the app's were sub-millisecond), which moves the filters by < 0.1 ft. */
const POS_MATCH_FT = 0.1;

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const input = argv.find((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
if (!input) { console.error("usage: replay_session.mts <session dir | run dir> [--out DIR] [--strategy-params JSON] [--avg-n N]"); process.exit(2); }
const paramsArg = opt("--strategy-params");
const params: Partial<StrategyParams> | undefined = paramsArg ? JSON.parse(paramsArg) : undefined;
const avgNArg = opt("--avg-n");
const tuned = params != null || avgNArg != null;

function sessionDir(p: string): string {
  if (fs.existsSync(path.join(p, "analysis.jsonl"))) return p;
  const root = path.join(p, "PharosTestLogs");
  const sid = fs.existsSync(root) ? fs.readdirSync(root).find((d) => !d.startsWith("_")) : null;
  if (!sid) throw new Error(`no session in ${p}`);
  return path.join(root, sid);
}
const dir = sessionDir(path.resolve(input));
const sid = path.basename(dir);
const outDir = path.resolve(opt("--out") ?? path.join(path.dirname(new URL(import.meta.url).pathname), "out"));
const gpsText = fs.existsSync(path.join(dir, "gps.jsonl")) ? fs.readFileSync(path.join(dir, "gps.jsonl"), "utf8") : "";
const anText = fs.readFileSync(path.join(dir, "analysis.jsonl"), "utf8");
const s = parseSession(gpsText, anText);
if (!s.meta) throw new Error("no meta record");
const records: Rec[] = anText.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const gpsBySeq = new Map<number, Rec>(s.gps.map((g) => [g.seq, g]));
// Events and shadow_confirm records are stamped when logged (wall clock),
// not with the fix time; Navigate writes them just BEFORE the record of the
// fix that caused them. So each belongs to the next fix record in the file.
const fixTOfRecord = new Map<Rec, number>();
{
  let pending: Rec[] = [];
  for (const rec of records) {
    if (rec.k === "fix") { for (const p of pending) fixTOfRecord.set(p, rec.t); pending = []; }
    else if (rec.k === "event" || rec.k === "shadow_confirm") pending.push(rec);
  }
}
const settings = s.meta.settings ?? {};
const avgN = Number(avgNArg ?? s.meta.testSettings?.avgN ?? settings.avgN ?? 3);
const precise = (settings.turnCues ?? "precise") === "precise";

// ---- trip geometry (changes at each successful re-route)
interface Geo { route: LonLat[]; cum: number[]; beacons: LonLat[]; along: number[]; turns: ({ kind: string } | null)[]; total: number; loopLike: boolean }
function geo(trip: Rec, derived: Rec | undefined): Geo {
  const route = trip.route.coords as LonLat[];
  const cum = cumulativePolylineLengthsFt(route);
  const beacons = trip.tune.result.beacons as LonLat[];
  return {
    route, cum, beacons,
    along: (derived?.beaconAlongFts as number[]) ?? beaconAlongsFt(beacons, route, cum),
    turns: (derived?.beaconTurns as ({ kind: string } | null)[]) ?? [],
    total: cum[cum.length - 1] ?? 0,
    loopLike: haversineFt(trip.start, trip.end) <= LOOP_CLOSE_FT,
  };
}
let G = geo(s.meta.trip, s.meta.derived);

// ---- replay state
const mk = (id: StrategyId): GpsStrategy => STRATEGIES[id]({ avgN, params });
let strategies = new Map<StrategyId, GpsStrategy>();
let trackers = new Map<StrategyId, ShadowArrivalTracker>();
let lastProjAlong: number | null = null;
let prevBeaconIdx = 0;
let selected: StrategyId = (s.fixes.find((f) => f.selected)?.selected ?? "snap-blend") as StrategyId;
const posDiff: Record<string, number> = {};
const triggers: { strategy: string; beaconIdx: number; t: number; distFt: number; earlyFt: number; pos: LonLat }[] = [];
const replayPos = new Map<number, Record<string, LonLat>>(); // fix t -> strategy -> pos
const geoAt = new Map<number, Geo>(); // fix t -> the trip it belonged to (re-routes change it)
let fixesReplayed = 0, navDiffers = 0;

const earlyOf = (idx: number, p: LonLat) => {
  const pr = projectPointOntoPolylineFt(p, G.route, G.cum, G.along[idx] ?? null);
  return (G.along[idx] ?? pr.distanceAlongRouteFt) - pr.distanceAlongRouteFt;
};

for (const r of records) {
  if (r.k === "event" && r.type === "reroute" && r.ok && r.trip) {
    G = geo(r.trip, r.derived);
    lastProjAlong = null;
    prevBeaconIdx = 0;
    trackers = new Map(); // Navigate.adoptTrip resets the shadow trackers
    continue;
  }
  if (r.k === "event" && r.type === "strategy_change") {
    trackers.delete(r.from); trackers.delete(r.to);
    if (!r.warm) strategies.get(r.to)?.reset();
    selected = r.to;
    continue;
  }
  if (r.k !== "fix" || !r.strategies) continue;
  const g = r.seq != null ? gpsBySeq.get(r.seq) : null;
  // Today's navigation position (after VPS / steps) is what the strategies
  // ran on; in the Simulator it is the raw fix. Use the logged one and count
  // how often it differs from gps.jsonl.
  const raw: LonLat = g ? [g.lon, g.lat] : [r.lon, r.lat];
  const pos: LonLat = (r.nav as LonLat) ?? raw;
  if (pos[0] !== raw[0] || pos[1] !== raw[1]) navDiffers++;
  const acc = g ? (g.hAcc >= 0 ? g.hAcc : Infinity) : r.acc;
  const t = g?.t ?? r.t;
  const prior = lastProjAlong ?? G.along[prevBeaconIdx] ?? null;
  const ctx = {
    route: G.route, cumFt: G.cum, priorAlongFt: prior, nowMs: t,
    stepsAlongFt: r.steps?.totalFt ?? null, snapToRoute: settings.snapToRoute ?? true,
    rawProj: projectPointOntoPolylineFt(pos, G.route, G.cum, prior),
  };
  const outs: Record<string, LonLat> = {};
  for (const id of Object.keys(r.strategies) as StrategyId[]) {
    let st = strategies.get(id);
    if (!st) { st = mk(id); strategies.set(id, st); }
    const o = st.process({ position: pos, accuracyM: acc, timestamp: t }, ctx);
    outs[id] = o.pos;
    const logged = r.strategies[id];
    posDiff[id] = Math.max(posDiff[id] ?? 0, haversineFt(o.pos, [logged.lon, logged.lat]));
  }
  replayPos.set(r.t, outs);
  geoAt.set(r.t, G);
  fixesReplayed++;
  // Navigate's update() ran here; its results are in the record.
  if (r.navProj && r.navProj.offRouteFt <= SNAP_MAX_OFFROUTE_FT) lastProjAlong = r.navProj.alongFt;
  const navIdx = r.beaconIdx ?? prevBeaconIdx;
  const navBefore = prevBeaconIdx; // navigation's target before this fix
  prevBeaconIdx = navIdx;
  if (!r.arrival || r.skipped) continue;
  const env = {
    beacons: G.beacons, beaconAlongFts: G.along,
    arrivalRadiusFt: r.arrival.radiusFt, innerRadiusFt: r.arrival.innerRadiusFt, passedFt: PASSED_FT,
    maxOffRouteFt: SNAP_MAX_OFFROUTE_FT, routeTotalFt: G.total, loopLike: G.loopLike,
    loopMinProgress: LOOP_MIN_PROGRESS, precise, navIdx,
  };
  const shadowPrior = lastProjAlong ?? G.along[navIdx] ?? null;
  // Every strategy gets a tracker here, the selected one too (live, the
  // selected strategy IS navigation; its tracker is compared to turn_now).
  for (const id of Object.keys(outs) as StrategyId[]) {
    let tr = trackers.get(id);
    if (!tr) { tr = new ShadowArrivalTracker(navIdx); trackers.set(id, tr); }
    // The selected strategy IS navigation: when navigation moved on without
    // this tracker confirming (beacon_missed, skips), follow it. Uses the
    // target before this fix, so a confirm on this fix is not skipped.
    if (id === (r.selected ?? selected) && navBefore > tr.targetIdx) tr.resync(navBefore);
    const p = outs[id];
    const pr = projectPointOntoPolylineFt(p, G.route, G.cum, shadowPrior);
    const c = tr.update({ pos: p, proj: { alongFt: pr.distanceAlongRouteFt, offRouteFt: pr.offRouteFt } }, env);
    if (c && G.turns[c.beaconIdx] && G.turns[c.beaconIdx]!.kind !== "straight") {
      triggers.push({ strategy: id, beaconIdx: c.beaconIdx, t: r.t, distFt: haversineFt(p, G.beacons[c.beaconIdx]), earlyFt: earlyOf(c.beaconIdx, p), pos: p });
    }
  }
  selected = (r.selected ?? selected) as StrategyId;
}

// ---- compare with what the app logged
const fails: string[] = [];
const notes: string[] = [];
for (const [id, d] of Object.entries(posDiff)) if (d > POS_MATCH_FT && !tuned) fails.push(`${id}: replayed position differs from the logged one by up to ${d.toFixed(3)} ft`);

// Shadow confirms (turn beacons only, as the table).
let shadowChecked = 0;
const shadowRecs = records.filter((x) => x.k === "shadow_confirm");
for (const c of shadowRecs) {
  const ft = fixTOfRecord.get(c);
  const Gc = ft != null ? geoAt.get(ft) : undefined;
  const turn = Gc?.turns[c.beaconIdx];
  if (!Gc || !turn || turn.kind === "straight") continue;
  const m = triggers.find((x) => x.strategy === c.strategy && x.beaconIdx === c.beaconIdx && x.t === ft);
  shadowChecked++;
  if (!m) { if (!tuned) fails.push(`shadow_confirm ${c.strategy} beacon ${c.beaconIdx} at t=${c.t}: no replay trigger on that fix`); continue; }
  const live = haversineFt(c.pos, Gc.beacons[c.beaconIdx]);
  if (Math.abs(live - m.distFt) > MATCH_FT && !tuned) fails.push(`shadow_confirm ${c.strategy} beacon ${c.beaconIdx}: live ${live.toFixed(2)} ft vs replay ${m.distFt.toFixed(2)} ft`);
}
// Selected strategy vs turn_now.
let turnChecked = 0;
for (const e of records.filter((x) => x.k === "event" && x.type === "turn_now" && x.nav)) {
  const ft = fixTOfRecord.get(e);
  const strat = (s.fixes.find((f) => f.t === ft)?.selected ?? selected) as string;
  const m = triggers.find((x) => x.strategy === strat && x.beaconIdx === e.confirmedIdx && x.t === ft);
  turnChecked++;
  const Ge = ft != null ? geoAt.get(ft) : undefined;
  if (!Ge) continue;
  const live = haversineFt(e.nav, Ge.beacons[e.confirmedIdx]);
  if (!m) { if (!tuned) fails.push(`turn_now beacon ${e.confirmedIdx} (${strat}) at t=${e.t}: no replay trigger on that fix`); continue; }
  if (Math.abs(live - m.distFt) > MATCH_FT && !tuned) fails.push(`turn_now beacon ${e.confirmedIdx}: live ${live.toFixed(2)} ft vs replay ${m.distFt.toFixed(2)} ft`);
}
// Truth taps: replayed positions vs the logged ones (Test logs screen).
const live = truthErrors(s);
const replayed = truthErrors({ ...s, fixes: s.fixes.map((f) => {
  const rp = replayPos.get(f.t);
  return rp ? { ...f, strategies: Object.fromEntries(Object.entries(rp).map(([id, p]) => [id, { lon: p[0], lat: p[1] }])) } : f;
}) });
for (const [id, e] of Object.entries(live)) {
  if (id === "nav") continue;
  const r2 = replayed[id];
  if (!r2) continue;
  if (Math.abs(r2.meanFt - e.meanFt) > 0.01 && !tuned) fails.push(`truth error ${id}: replay mean ${r2.meanFt.toFixed(2)} vs app ${e.meanFt.toFixed(2)} ft`);
}
if (navDiffers) notes.push(`${navDiffers} fixes where navigation's input differed from gps.jsonl (VPS / steps); the logged one was used`);

// ---- output
fs.mkdirSync(outDir, { recursive: true });
const csv = ["strategy,beacon,t,dist_ft,early_ft", ...triggers.map((x) => `${x.strategy},${x.beaconIdx},${x.t},${x.distFt.toFixed(2)},${x.earlyFt.toFixed(2)}`)];
fs.writeFileSync(path.join(outDir, `replay_${sid}.csv`), csv.join("\n") + "\n");
const per = STRATEGY_ORDER.filter((id) => triggers.some((x) => x.strategy === id)).map((id) => {
  const xs = triggers.filter((x) => x.strategy === id);
  const m = (f: (x: typeof xs[0]) => number) => xs.reduce((a, x) => a + f(x), 0) / xs.length;
  return { id, n: xs.length, meanDistFt: m((x) => x.distFt), meanEarlyFt: m((x) => x.earlyFt), tapErr: replayed[id] ?? null, maxPosDiffFt: posDiff[id] ?? null };
});
fs.writeFileSync(path.join(outDir, `replay_${sid}.json`), JSON.stringify({ sid, params: params ?? null, avgN, per, triggers, fails, notes }, null, 1));

console.log(`replay ${sid}: ${fixesReplayed} fixes, ${s.events.filter((e) => e.type === "reroute" && e.ok).length} re-routes` +
  `${tuned ? ` (TUNED: ${JSON.stringify({ avgN, ...params })} - no comparison with the app)` : ""}`);
console.log("strategy     triggers  mean dist  mean early  tap err mean/med/p90       max pos diff");
for (const p of per) {
  const te = p.tapErr ? `${p.tapErr.meanFt.toFixed(1)}/${p.tapErr.medianFt.toFixed(1)}/${p.tapErr.p90Ft.toFixed(1)} ft (n=${p.tapErr.n})` : "-";
  console.log(`${p.id.padEnd(12)} ${String(p.n).padStart(8)} ${p.meanDistFt.toFixed(1).padStart(10)} ${p.meanEarlyFt.toFixed(1).padStart(11)}  ${te.padEnd(26)} ${(p.maxPosDiffFt ?? 0).toFixed(4)} ft`);
}
console.log(`checked against the app: ${turnChecked} turn_now, ${shadowChecked} shadow_confirm (turn beacons), ${Object.keys(live).length} tap-error rows`);
for (const n of notes) console.log(`NOTE ${n}`);
for (const f of fails.slice(0, 20)) console.log(`FAIL ${f}`);
if (fails.length > 20) console.log(`... ${fails.length - 20} more`);
console.log(tuned ? "replay: done (tuned run, not compared)" : fails.length ? `replay vs app: ${fails.length} difference(s)` : "replay vs app: MATCH");
console.log(`wrote ${path.relative(process.cwd(), path.join(outDir, `replay_${sid}.csv`))}`);
process.exit(!tuned && fails.length ? 1 : 0);
