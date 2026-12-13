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
 * Usage: node tools/regression/check_session.mjs runs/<name> [--reason arrived]
 * Exits 1 on a failure.
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const run = argv[0];
const ri = argv.indexOf("--reason");
const wantReason = ri >= 0 ? argv[ri + 1] : null;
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
  const summary = JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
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
