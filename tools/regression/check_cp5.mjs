/**
 * CP5 checker (plan.md): shadow mode is complete and affordable.
 *
 * Why: with shadow on, every fix runs all 7 GPS strategies plus 6 shadow
 * arrival confirmers. That must (a) record everything, (b) never change
 * what the walker hears, and (c) cost little enough for a phone. CP5 runs
 * the same 20-minute long walk three times in the Simulator: test mode
 * with shadow on, test mode with shadow off, and test mode off.
 *
 * Checks:
 *   - shadow run: every fix that ran holds all 7 strategy outputs;
 *   - shadow_confirm covers most turn beacons: for each shadow strategy,
 *     at least COVERAGE_MIN of the turn beacons navigation confirmed;
 *   - cues: the spoken texts of the shadow-on and shadow-off runs are the
 *     same sequence (shadow confirmers never speak);
 *   - procMs (test-mode time per fix) p95 < PROC_P95_MAX_MS;
 *   - CPU: mean app + WebContent %CPU, shadow run minus test-off run,
 *     <= CPU_MAX_PP percentage points;
 *   - memory: app + WebContent RSS growth over the shadow run (minute 2 ->
 *     last minute) <= MEM_MAX_MB.
 *
 * Usage: node tools/regression/check_cp5.mjs --shadow runs/cp5_shadow
 *          --noshadow runs/cp5_noshadow --off runs/cp5_off
 * Exits 1 on a failure.
 */
import fs from "node:fs";
import path from "node:path";

export const COVERAGE_MIN = 0.5;
export const PROC_P95_MAX_MS = 5;
export const CPU_MAX_PP = 8;
export const MEM_MAX_MB = 30;
const ALL = ["raw", "snap-blend", "snap-hard", "avg-n", "wavg", "kalman-cv", "along-1d"];

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const runs = { shadow: opt("--shadow"), noshadow: opt("--noshadow"), off: opt("--off") };
const fails = [];
const fail = (m) => fails.push(m);
const jsonl = (p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function session(run) {
  const root = path.join(run, "PharosTestLogs");
  const sid = fs.existsSync(root) ? fs.readdirSync(root).find((d) => !d.startsWith("_")) : null;
  return sid ? jsonl(path.join(root, sid, "analysis.jsonl")) : null;
}
function cpu(run) {
  const rows = fs.readFileSync(path.join(run, "cpu.csv"), "utf8").trim().split("\n").slice(1)
    .map((l) => l.split(",").map((v) => (v === "" ? null : Number(v))))
    .filter((r) => r[1] != null && r[3] != null);
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const mb = (r) => (r[2] + r[4]) / 1024;
  return {
    seconds: rows.length,
    meanPct: avg(rows.map((r) => r[1] + r[3])),
    growthMb: avg(rows.slice(-60).map(mb)) - avg(rows.slice(60, 120).map(mb)),
  };
}
const cues = (run) => jsonl(path.join(run, "simtest", "cues.jsonl")).map((c) => c.text);

// 1. Shadow run completeness and coverage.
const an = session(runs.shadow);
if (!an) fail("shadow run: no session");
else {
  const fixes = an.filter((r) => r.k === "fix" && r.strategies);
  const missing = fixes.filter((f) => ALL.some((id) => !(id in f.strategies))).length;
  if (!fixes.length) fail("shadow run: no fix records with strategies");
  if (missing) fail(`shadow run: ${missing} of ${fixes.length} fix records without all 7 strategies`);
  const proc = fixes.map((f) => f.procMs).filter((x) => typeof x === "number").sort((a, b) => a - b);
  const p95 = proc[Math.floor(proc.length * 0.95)];
  if (!(p95 < PROC_P95_MAX_MS)) fail(`procMs p95 ${p95} ms >= ${PROC_P95_MAX_MS} ms`);
  const turns = an[0].derived?.beaconTurns ?? [];
  const isTurn = (i) => turns[i] && turns[i].kind !== "straight";
  const navTurns = new Set(an.filter((r) => r.type === "beacon_confirmed" && isTurn(r.beaconIdx)).map((r) => r.beaconIdx));
  const sc = an.filter((r) => r.k === "shadow_confirm");
  const cover = {};
  for (const id of ALL.filter((x) => x !== fixes[0]?.selected)) {
    const got = new Set(sc.filter((c) => c.strategy === id && isTurn(c.beaconIdx)).map((c) => c.beaconIdx));
    const share = navTurns.size ? [...navTurns].filter((i) => got.has(i)).length / navTurns.size : 0;
    cover[id] = +share.toFixed(2);
    if (share < COVERAGE_MIN) fail(`shadow_confirm for ${id} covers ${(share * 100).toFixed(0)}% of the turn beacons navigation confirmed`);
  }
  console.log(`shadow run: ${fixes.length} fixes with all 7 strategies (${missing} missing); procMs p50 ${proc[Math.floor(proc.length / 2)]} ` +
    `p95 ${p95} max ${proc.at(-1)}; ${sc.length} shadow_confirm; turn-beacon coverage ${JSON.stringify(cover)} ` +
    `(of ${navTurns.size} turn beacons navigation confirmed)`);
}

// 2. Same speech with shadow on and off.
const a = cues(runs.shadow), b = cues(runs.noshadow);
const same = a.length === b.length && a.every((t, i) => t === b[i]);
if (!same) {
  const i = a.findIndex((t, k) => t !== b[k]);
  fail(`cues differ between shadow on (${a.length}) and off (${b.length}); first at #${i}: "${a[i]}" vs "${b[i]}"`);
}
console.log(`cues: shadow on ${a.length}, shadow off ${b.length}, same sequence: ${same}`);

// 3. Cost.
const cs = cpu(runs.shadow), cn = cpu(runs.noshadow), co = cpu(runs.off);
const dpp = cs.meanPct - co.meanPct;
if (dpp > CPU_MAX_PP) fail(`CPU +${dpp.toFixed(2)} pp over test mode off (limit ${CPU_MAX_PP})`);
if (cs.growthMb > MEM_MAX_MB) fail(`memory grew ${cs.growthMb.toFixed(0)} MB over the shadow run (limit ${MEM_MAX_MB})`);
console.log(`cpu app+wc mean: shadow ${cs.meanPct.toFixed(2)}%, shadow off ${cn.meanPct.toFixed(2)}%, test off ${co.meanPct.toFixed(2)}% ` +
  `(shadow - off = ${dpp >= 0 ? "+" : ""}${dpp.toFixed(2)} pp); memory growth: shadow ${cs.growthMb.toFixed(0)} MB, ` +
  `shadow off ${cn.growthMb.toFixed(0)} MB, test off ${co.growthMb.toFixed(0)} MB`);

for (const f of fails) console.log(`FAIL ${f}`);
console.log(fails.length ? `CP5 check: ${fails.length} failure(s)` : "CP5 check: PASS");
process.exit(fails.length ? 1 : 0);
