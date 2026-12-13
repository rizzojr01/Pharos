/**
 * CP1 checker (plan.md "CHECKPOINT CP1: the native logger captures every
 * fix"): validates the gps.jsonl files of one sim_walk.sh run.
 *
 * Why: the native logger is the base everything else is built on, so each
 * pass criterion is checked mechanically rather than by eye:
 *   - every line parses as JSON (lines never interleaved or corrupted); a
 *     partial last line (force-quit) is detected and REPORTED, not dropped;
 *   - `seq` runs 1..N with no missing or repeated numbers;
 *   - the line count equals the plugin's received-fix counter
 *     (simtest/native-log.json, or state_end.json when the app was killed);
 *   - every schema field is present (-1 sentinels kept as reported);
 *   - batched deliveries: each batch of size k appears as [0,k]..[k-1,k];
 *   - the longest gap between fix timestamps, overall and within the
 *     app:"background" stretch;
 *   - heading.jsonl exists (empty in the Simulator: no compass);
 *   - CPU / memory from cpu.csv (mean, p95, RSS growth first->last minute).
 *
 * Usage: node tools/regression/check_cp1.mjs runs/<name> [--expect-batches 3]
 *        [--max-bg-gap-ms 3000] [--allow-partial]
 * Prints a report and exits 1 if a criterion fails.
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const run = argv.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1] === undefined || argv[i + 1].startsWith("--") ? true : argv[i + 1];
};
if (!run) {
  console.error("usage: check_cp1.mjs runs/<name> [--expect-batches N] [--max-bg-gap-ms 3000] [--allow-partial]");
  process.exit(2);
}
const expectBatches = Number(opt("expect-batches", 0));
const maxBgGapMs = Number(opt("max-bg-gap-ms", 3000));
const allowPartial = opt("allow-partial", false) === true;

export const GPS_FIELDS = ["seq", "t", "rx", "lat", "lon", "hAcc", "alt", "altEll", "vAcc",
  "spd", "spdAcc", "crs", "crsAcc", "floor", "sim", "acc", "batch", "app"];

const fails = [];
const notes = [];
const fail = (m) => fails.push(m);

const logsDir = path.join(run, "PharosTestLogs");
const sessions = fs.existsSync(logsDir)
  ? fs.readdirSync(logsDir).filter((d) => !d.startsWith("_") && fs.statSync(path.join(logsDir, d)).isDirectory())
  : [];
if (sessions.length !== 1) fail(`expected 1 session folder, found ${sessions.length}: ${sessions.join(", ")}`);

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

for (const sid of sessions) {
  const dir = path.join(logsDir, sid);
  const raw = fs.readFileSync(path.join(dir, "gps.jsonl"), "utf8");
  const endsClean = raw.length === 0 || raw.endsWith("\n");
  const lines = raw.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const recs = [];
  let partial = null;
  lines.forEach((l, i) => {
    try {
      recs.push(JSON.parse(l));
    } catch {
      if (i === lines.length - 1 && !endsClean) partial = l;
      else fail(`${sid}: line ${i + 1} does not parse: ${l.slice(0, 80)}`);
    }
  });
  if (partial != null) {
    const m = `${sid}: partial last line (${partial.length} bytes) detected: ${partial.slice(0, 60)}...`;
    if (allowPartial) notes.push(m); else fail(m);
  }

  // seq contiguous 1..N
  let seqOk = true;
  recs.forEach((r, i) => {
    if (r.seq !== i + 1) {
      if (seqOk) fail(`${sid}: seq break at line ${i + 1}: expected ${i + 1}, got ${r.seq}`);
      seqOk = false;
    }
  });

  // fields
  const missing = new Map();
  for (const r of recs) for (const f of GPS_FIELDS) if (!(f in r)) missing.set(f, (missing.get(f) ?? 0) + 1);
  for (const [f, n] of missing) fail(`${sid}: field ${f} missing in ${n} records`);
  const sentinels = recs.filter((r) => [r.spd, r.crs, r.spdAcc, r.crsAcc, r.vAcc].some((v) => v === -1)).length;

  // batches
  const batches = [];
  for (let i = 0; i < recs.length; i++) {
    const [bi, bs] = recs[i].batch ?? [];
    if (bs > 1 && bi === 0) {
      const grp = recs.slice(i, i + bs);
      const ok = grp.length === bs && grp.every((r, j) => r.batch[0] === j && r.batch[1] === bs);
      batches.push({ atSeq: recs[i].seq, size: bs, ok });
      if (!ok) fail(`${sid}: batch at seq ${recs[i].seq} (size ${bs}) incomplete or out of order`);
    }
  }
  if (expectBatches && batches.length !== expectBatches) {
    fail(`${sid}: expected ${expectBatches} batches, found ${batches.length}`);
  }
  const strayBatch = recs.filter((r) => r.batch?.[1] > 1).length - batches.reduce((s, b) => s + b.size, 0);
  if (strayBatch !== 0) fail(`${sid}: ${strayBatch} batched records outside a complete batch`);

  // gaps (timestamp order = delivery order; injected fixes are 0.2 s apart)
  let longest = 0, longestAt = null, longestBg = 0, bgCount = 0, backwards = 0;
  for (let i = 1; i < recs.length; i++) {
    const g = recs[i].t - recs[i - 1].t;
    if (g < 0) backwards++;
    if (g > longest) { longest = g; longestAt = recs[i].seq; }
    if (recs[i].app === "background" && recs[i - 1].app === "background") longestBg = Math.max(longestBg, g);
  }
  for (const r of recs) if (r.app === "background") bgCount++;
  if (bgCount > 1 && longestBg > maxBgGapMs) fail(`${sid}: longest background gap ${longestBg} ms > ${maxBgGapMs}`);
  const intervals = recs.slice(1).map((r, i) => r.t - recs[i].t).filter((g) => g > 0).sort((x, y) => x - y);
  const median = intervals.length ? intervals[Math.floor(intervals.length / 2)] : null;

  // counters from the plugin
  const nl = readJson(path.join(run, "simtest", "native-log.json"));
  const st = readJson(path.join(run, "state_end.json"));
  const counter = nl ?? st?.nativeLog ?? null;
  if (counter?.received != null) {
    if (counter.received !== recs.length + (partial != null ? 1 : 0) && nl) {
      fail(`${sid}: plugin received ${counter.received} fixes, gps.jsonl has ${recs.length} complete lines`);
    }
    if (nl && nl.fixes !== recs.length) fail(`${sid}: plugin wrote ${nl.fixes}, file has ${recs.length}`);
    if (nl && nl.lastSeq !== recs.length) fail(`${sid}: plugin lastSeq ${nl.lastSeq}, file has ${recs.length}`);
    if (nl && Math.abs(nl.longestGapMs - longest) > 1) {
      fail(`${sid}: plugin longestGapMs ${nl.longestGapMs} != file ${longest}`);
    }
  } else {
    notes.push(`${sid}: no plugin counter (app killed before native-log-stop?)`);
  }

  // heading / motion
  const hdgPath = path.join(dir, "heading.jsonl");
  const hdgLines = fs.existsSync(hdgPath) ? fs.readFileSync(hdgPath, "utf8").split("\n").filter(Boolean).length : null;
  if (hdgLines == null) fail(`${sid}: heading.jsonl missing`);
  const motion = fs.existsSync(path.join(dir, "motion.csv"));

  console.log(`session ${sid}`);
  console.log(`  fixes ${recs.length}  seq ${seqOk ? "contiguous" : "BROKEN"}  partial last line: ${partial != null ? "yes" : "no"}`);
  console.log(`  plugin counter: ${counter ? JSON.stringify(counter) : "none"}`);
  console.log(`  batches: ${batches.length ? batches.map((b) => `seq ${b.atSeq} x${b.size} ${b.ok ? "ok" : "BAD"}`).join(", ") : "none"}`);
  console.log(`  median interval ${median} ms, longest gap ${longest} ms (at seq ${longestAt}), timestamps backwards: ${backwards}`);
  console.log(`  background fixes ${bgCount}, longest background gap ${longestBg} ms`);
  console.log(`  records with -1 sentinels: ${sentinels}; sim flags: ${[...new Set(recs.map((r) => r.sim))].join("/")}`);
  console.log(`  apps states: ${JSON.stringify(recs.reduce((m, r) => ((m[r.app] = (m[r.app] ?? 0) + 1), m), {}))}`);
  console.log(`  heading.jsonl lines ${hdgLines}; motion.csv ${motion ? "present" : "absent"}`);
}

// CPU / memory
const cpuPath = path.join(run, "cpu.csv");
if (fs.existsSync(cpuPath)) {
  const rows = fs.readFileSync(cpuPath, "utf8").trim().split("\n").slice(1)
    .map((l) => l.split(",").map((v) => (v === "" ? null : Number(v))))
    .filter((r) => r[1] != null && r[3] != null);
  const stat = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return { mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2), p95: s[Math.floor(s.length * 0.95)] };
  };
  const sum = rows.map((r) => r[1] + r[3]);
  const mb = (r) => (r[2] + r[4]) / 1024;
  const firstMin = rows.slice(60, 120).map(mb); // skip launch settling
  const lastMin = rows.slice(-60).map(mb);
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  console.log(`cpu (${rows.length} s): app ${JSON.stringify(stat(rows.map((r) => r[1])))}, ` +
    `webcontent ${JSON.stringify(stat(rows.map((r) => r[3])))}, app+wc ${JSON.stringify(stat(sum))}`);
  if (rows.length > 180) {
    console.log(`memory app+wc: minute 2 avg ${avg(firstMin).toFixed(0)} MB, last minute avg ${avg(lastMin).toFixed(0)} MB, ` +
      `growth ${(avg(lastMin) - avg(firstMin)).toFixed(0)} MB`);
  }
}

for (const n of notes) console.log(`NOTE ${n}`);
for (const f of fails) console.log(`FAIL ${f}`);
console.log(fails.length ? `CP1 check: ${fails.length} failure(s)` : "CP1 check: PASS");
process.exit(fails.length ? 1 : 0);
