/**
 * Test-session checker (plan.md T1.6 / CP2): joins one sim_walk.sh run's
 * session files and checks they agree.
 *
 * Why: from T1.6 on, every fix the native logger writes (gps.jsonl) must
 * have a matching JS `fix` record in analysis.jsonl (same `seq`), or a
 * `skipped` reason, and the end/summary counts must match a hand count of
 * the files. A mismatch means the analysis is missing fixes or invents
 * them, and every later comparison of tracking methods would be wrong.
 *
 * Checks: meta is line 1 and end is the last line; every gps seq has a fix
 * record; fix records are not duplicated; summary.json fixCount, longest
 * gap and event counts equal counts from the files; per-fix fields present.
 *
 * Events (T1.7): every event has the shared context (beaconIdx, aheadFt,
 * distFt, raw, nav), lies inside the session, and has a known type. With a
 * cue log (the run's simtest/cues.jsonl, found automatically, or
 * --cues <browser result .json>): every spoken cue appears as a `speech`
 * event with the same text, in order, and the `turn_now` events match the
 * "... now. Beacon N of M." cues one for one (CP2 pass rule).
 *
 * Truth taps (T1.8): each mark has markId, nearestIdx and distFt; each undo
 * names an earlier mark and is a separate record (nothing deleted); counts
 * match summary.json and, if given, --marks N / --undone M.
 *
 * Network (T1.9): every line in _net/*.jsonl parses and has id, t, url,
 * method; each session `net` event names a line there, and every JS
 * exchange during the session has its `net` event (both directions).
 *
 * Strategies (T2.2): each fix that ran has `strategies` holding the
 * `selected` one, every output finite; with --shadow, all 7 on every fix.
 *
 * Shadow confirms (T2.3): shadow_confirm records carry strategy, beaconIdx
 * and aheadFt, never for the selected strategy, and their count matches
 * summary.json.
 *
 * Usage: node tools/regression/check_session.mjs runs/<name> [--reason arrived]
 *          [--cues runs/<name>.json] [--marks N] [--undone M]
 * Exits 1 on a failure.
 */
import fs from "node:fs";
import path from "node:path";
import { loadCues } from "./compare_sim.mjs";

/** Event types the app logs (plan.md "Event types", plus as-built extras). */
const EVENT_TYPES = new Set([
  "approach_cue", "coming_up", "turn_now", "beacon_confirmed", "beacon_missed",
  "beacons_skipped", "crossing_cue", "hazard_cue", "off_route", "back_on_route",
  "backtrack", "reroute_start", "reroute", "arrived", "strategy_change",
  "app_background", "app_foreground", "gps_gap", "speech", "test_mode_off", "net",
]);
/** A turn-now cue as Navigate speaks it ("Turn left now. Beacon 3 of 21."). */
const TURN_NOW_RE = / now\. Beacon \d+ of \d+\./;

const argv = process.argv.slice(2);
const run = argv[0];
const ri = argv.indexOf("--reason");
const wantReason = ri >= 0 ? argv[ri + 1] : null;
const num = (k) => { const i = argv.indexOf(k); return i >= 0 ? Number(argv[i + 1]) : null; };
const wantMarks = num("--marks");
const wantShadow = argv.includes("--shadow");
const ALL_STRATEGIES = ["raw", "snap-blend", "snap-hard", "avg-n", "wavg", "kalman-cv", "along-1d"];
const wantUndone = num("--undone");
const ci = argv.indexOf("--cues");
const cuesPath = ci >= 0 ? argv[ci + 1]
  : fs.existsSync(path.join(run, "simtest", "cues.jsonl")) ? run : null;
const fails = [];
const fail = (m) => fails.push(m);
const jsonl = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const root = path.join(run, "PharosTestLogs");
const sids = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => !d.startsWith("_")) : [];
if (sids.length !== 1) fail(`expected 1 session, found ${sids.length}`);
for (const sid of sids) {
  const dir = path.join(root, sid);
  const gps = jsonl(path.join(dir, "gps.jsonl"));
  const an = jsonl(path.join(dir, "analysis.jsonl"));
  const summaryPath = path.join(dir, "summary.json");
  if (!fs.existsSync(summaryPath)) {
    fail(`${sid}: no summary.json (the session never ended: did the walk arrive?)`);
    continue;
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  if (an[0]?.k !== "meta") fail("meta is not line 1");
  if (an[an.length - 1]?.k !== "end") fail("end is not the last line");
  const end = an[an.length - 1];
  if (wantReason && end?.reason !== wantReason) fail(`end reason ${end?.reason}, expected ${wantReason}`);
  const fixes = an.filter((r) => r.k === "fix");
  const bySeq = new Map();
  for (const f of fixes) {
    if (f.seq == null) { fail(`fix record without seq at t=${f.t}`); continue; }
    if (bySeq.has(f.seq)) fail(`duplicate fix record for seq ${f.seq}`);
    bySeq.set(f.seq, f);
  }
  // gps.jsonl may start before the session's first JS fix and keep going
  // after the last (fixes in flight at stop); count both ends separately.
  const missing = gps.filter((g) => !bySeq.has(g.seq)).map((g) => g.seq);
  const inner = missing.filter((s) => s > Math.min(...bySeq.keys()) && s < Math.max(...bySeq.keys()));
  if (inner.length) fail(`${inner.length} gps seqs inside the session have no fix record: ${inner.slice(0, 10).join(",")}`);
  const extra = [...bySeq.keys()].filter((s) => !gps.some((g) => g.seq === s));
  if (extra.length) fail(`${extra.length} fix records with no gps line`);
  const tMismatch = fixes.filter((f) => gps.find((g) => g.seq === f.seq)?.t !== f.t).length;
  if (tMismatch) fail(`${tMismatch} fix records whose t differs from gps.jsonl`);
  const skipped = fixes.reduce((m, f) => ((m[f.skipped ?? "none"] = (m[f.skipped ?? "none"] ?? 0) + 1), m), {});
  const need = ["navProj", "rawProj", "beaconIdx", "distFt", "aheadFt", "arrival", "heading", "audio", "procMs"];
  for (const k of need) {
    const n = fixes.filter((f) => !f.skipped && !(k in f)).length;
    if (n) fail(`${n} fix records without ${k}`);
  }
  // Hand counts vs summary.
  const ft = fixes.map((f) => f.t);
  let longest = 0;
  for (let i = 1; i < ft.length; i++) longest = Math.max(longest, ft[i] - ft[i - 1]);
  if (summary.fixCount !== fixes.length) fail(`summary fixCount ${summary.fixCount} != ${fixes.length}`);
  if (summary.longestGapMs !== longest) fail(`summary longestGapMs ${summary.longestGapMs} != ${longest}`);
  const ev = an.filter((r) => r.k === "event").reduce((m, r) => ((m[r.type] = (m[r.type] ?? 0) + 1), m), {});
  if (JSON.stringify(Object.entries(ev).sort()) !== JSON.stringify(Object.entries(summary.eventsByType).sort())) {
    fail(`summary events ${JSON.stringify(summary.eventsByType)} != ${JSON.stringify(ev)}`);
  }
  // Events: shared context, inside the session, known type.
  const events = an.filter((r) => r.k === "event");
  const tEnd = end?.t ?? Infinity;
  for (const e of events) {
    if (!EVENT_TYPES.has(e.type)) fail(`unknown event type ${e.type}`);
    for (const k of ["beaconIdx", "aheadFt", "distFt", "raw", "nav"]) {
      if (!(k in e)) { fail(`${e.type} event at t=${e.t} without ${k}`); break; }
    }
    if (e.t < an[0].t || e.t > tEnd) fail(`${e.type} event at t=${e.t} outside the session`);
  }
  for (const e of events.filter((x) => x.type === "beacon_confirmed")) {
    if (!["along", "circle", "final"].includes(e.rule)) fail(`beacon_confirmed with rule ${e.rule}`);
  }
  // Against the cue log: speech texts in order, turn_now one for one.
  if (cuesPath) {
    // Simulator cue logs have wall-clock times: compare only the cues
    // spoken while this session recorded (test mode can go off mid-walk).
    // Browser results carry no times; they cover the session as a whole.
    const simCues = path.join(cuesPath, "simtest", "cues.jsonl");
    const cues = fs.existsSync(simCues)
      ? jsonl(simCues).filter((c) => c.t >= an[0].t && c.t <= tEnd).map((c) => c.text)
      : loadCues(cuesPath).map((c) => c.text);
    const speech = events.filter((e) => e.type === "speech").map((e) => e.text);
    let j = 0;
    const unmatched = [];
    for (const c of cues) {
      const at = speech.indexOf(c, j);
      if (at < 0) unmatched.push(c); else j = at + 1;
    }
    if (unmatched.length) fail(`${unmatched.length} cues with no speech event: ${unmatched.slice(0, 3).join(" | ")}`);
    const turnCues = cues.filter((c) => TURN_NOW_RE.test(c)).length;
    const turnEvents = events.filter((e) => e.type === "turn_now").length;
    if (turnCues !== turnEvents) fail(`turn_now events ${turnEvents} != turn-now cues ${turnCues}`);
    console.log(`  cues ${cues.length}: all in speech events in order${unmatched.length ? " (NO)" : ""}; ` +
      `turn_now ${turnEvents} vs cues ${turnCues}`);
  }
  // GPS strategies.
  const ran = fixes.filter((f) => f.strategies);
  let badStrat = 0, notAll = 0;
  for (const f of ran) {
    const ids = Object.keys(f.strategies);
    if (!ids.includes(f.selected)) badStrat++;
    for (const id of ids) {
      const o = f.strategies[id];
      if (!Number.isFinite(o.lon) || !Number.isFinite(o.lat)) badStrat++;
    }
    if (wantShadow && ALL_STRATEGIES.some((id) => !ids.includes(id))) notAll++;
  }
  if (badStrat) fail(`${badStrat} fix records with a missing selected strategy or a non-finite output`);
  if (notAll) fail(`${notAll} fix records without all 7 strategies (--shadow)`);
  if (ran.length) {
    const sel = ran.reduce((m, f) => ((m[f.selected] = (m[f.selected] ?? 0) + 1), m), {});
    const per = ran.map((f) => Object.keys(f.strategies).length);
    console.log(`  strategies: ${ran.length} fixes, selected ${JSON.stringify(sel)}, ` +
      `${Math.min(...per)}–${Math.max(...per)} strategies per fix`);
  }
  // Shadow arrival confirmers.
  const sc = an.filter((r) => r.k === "shadow_confirm");
  if ((summary.shadowConfirms ?? 0) !== sc.length) fail(`summary shadowConfirms ${summary.shadowConfirms} != ${sc.length}`);
  for (const c of sc) {
    if (!c.strategy || typeof c.beaconIdx !== "number" || !("aheadFt" in c)) { fail(`shadow_confirm at t=${c.t} missing fields`); break; }
  }
  if (sc.length) {
    const by = sc.reduce((m, c) => ((m[c.strategy] = (m[c.strategy] ?? 0) + 1), m), {});
    console.log(`  shadow_confirm: ${sc.length} ${JSON.stringify(by)}`);
  }
  // Network capture.
  const netDir = path.join(root, "_net");
  const netRecs = fs.existsSync(netDir)
    ? fs.readdirSync(netDir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => jsonl(path.join(netDir, f)))
    : [];
  for (const n of netRecs) {
    for (const k of ["id", "t", "url", "method"]) if (n[k] == null) { fail(`_net record without ${k}`); break; }
  }
  const netEvents = events.filter((e) => e.type === "net");
  const netIds = new Set(netRecs.map((n) => n.id));
  const missingNet = netEvents.filter((e) => !netIds.has(e.netId));
  if (missingNet.length) fail(`${missingNet.length} net events with no _net line`);
  const evIds = new Set(netEvents.map((e) => e.netId));
  const sessT0 = an[0]?.t ?? 0;
  const inSession = netRecs.filter((n) => n.src === "js" && n.t >= sessT0 && n.t + (n.ms ?? 0) <= tEnd);
  const noEvent = inSession.filter((n) => !evIds.has(n.id));
  if (noEvent.length) fail(`${noEvent.length} exchanges during the session without a net event`);
  if (netRecs.length || netEvents.length) {
    const kinds = netRecs.reduce((m, n) => ((m[`${n.kind}${n.tag ? `(${n.tag})` : ""}`] = (m[`${n.kind}${n.tag ? `(${n.tag})` : ""}`] ?? 0) + 1), m), {});
    console.log(`  net: ${netRecs.length} lines in _net ${JSON.stringify(kinds)}, ${netEvents.length} net events, ` +
      `${netRecs.filter((n) => n.resBody != null).length} with full body`);
  }
  // Truth taps.
  const truths = an.filter((r) => r.k === "truth");
  const marks = truths.filter((r) => !r.undone);
  const undos = truths.filter((r) => r.undone);
  for (const m of marks) {
    if (!(m.markId >= 1)) fail(`truth at t=${m.t} without markId`);
    if (typeof m.nearestIdx !== "number") fail(`mark ${m.markId} without nearestIdx`);
    if (typeof m.distFt !== "number") fail(`mark ${m.markId} without distFt`);
  }
  for (const u of undos) {
    const m = marks.find((x) => x.markId === u.markId);
    if (!m) fail(`undo of mark ${u.markId}, which is not in the log`);
    else if (u.t < m.t) fail(`undo of mark ${u.markId} before the mark`);
  }
  if (summary.truthTaps !== marks.length) fail(`summary truthTaps ${summary.truthTaps} != ${marks.length}`);
  if (summary.truthUndone !== undos.length) fail(`summary truthUndone ${summary.truthUndone} != ${undos.length}`);
  if (wantMarks != null && marks.length !== wantMarks) fail(`${marks.length} marks, expected ${wantMarks}`);
  if (wantUndone != null && undos.length !== wantUndone) fail(`${undos.length} undos, expected ${wantUndone}`);
  if (truths.length) {
    console.log(`  marks ${marks.length} (undone ${undos.length}): ` + marks.map((m) =>
      `#${m.markId} beacon ${m.nearestIdx} raw ${m.distFt?.toFixed(1)} ft, nav ${m.navDistFt?.toFixed(1)} ft, along ${m.alongErrFt?.toFixed(1)} ft` +
      (undos.some((u) => u.markId === m.markId) ? " (undone)" : "")).join("; "));
  }
  const proc = fixes.map((f) => f.procMs).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const kinds = an.reduce((m, r) => ((m[r.k] = (m[r.k] ?? 0) + 1), m), {});
  const ahead = fixes.map((f) => f.aheadFt).filter((x) => typeof x === "number");
  console.log(`session ${sid}`);
  console.log(`  gps lines ${gps.length}, fix records ${fixes.length}, missing at the ends ${missing.length - inner.length}`);
  console.log(`  records by kind ${JSON.stringify(kinds)}; events ${JSON.stringify(ev)}`);
  console.log(`  skipped ${JSON.stringify(skipped)}; end reason ${end?.reason}`);
  console.log(`  aheadFt range ${Math.min(...ahead).toFixed(1)}..${Math.max(...ahead).toFixed(1)}; ` +
    `procMs p50 ${proc[Math.floor(proc.length / 2)]} p95 ${proc[Math.floor(proc.length * 0.95)]} max ${proc[proc.length - 1]}`);
  console.log(`  summary fixCount ${summary.fixCount}, longestGapMs ${summary.longestGapMs}, native fixes ${summary.nativeFixes}, jsBytes ${summary.jsBytes}`);
}
for (const f of fails) console.log(`FAIL ${f}`);
console.log(fails.length ? `session check: ${fails.length} failure(s)` : "session check: PASS");
process.exit(fails.length ? 1 : 0);
