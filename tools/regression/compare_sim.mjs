/**
 * Compare the spoken cues of two Simulator walks (sim_walk.sh runs).
 *
 * Simulator GPS playback runs in real time, so two runs are never exactly
 * repeatable to the millisecond. A match therefore means: the same cue texts
 * in the same order, and each cue's time -- measured from the run's
 * "Navigation started" cue -- within TOLERANCE_S of the other run's.
 *
 * Usage: node tools/regression/compare_sim.mjs <runDirA> <runDirB> [--texts-only]
 *   --texts-only  ignore timing (used to compare a Simulator walk with the
 *                 browser baseline, which has no wall-clock times).
 * A run dir is tools/regression/runs/<name> (or any dir with simtest/cues.jsonl).
 * Exit 0 on a match, 1 otherwise.
 */
import fs from "node:fs";
import path from "node:path";

export const TOLERANCE_S = 2;

export function loadCues(dir) {
  if (dir.endsWith(".json") && fs.statSync(dir).isFile()) {
    // Browser harness result ({cues:[{fix,text}]}): time = fix index (1 fix/s).
    // harness.run() clears its cue list when the walk begins, so the browser
    // result starts after "Navigation started"; drop it from the other side
    // too when comparing texts (see main below).
    const r = JSON.parse(fs.readFileSync(dir, "utf8"));
    return r.cues.map((c) => ({ s: c.fix, text: c.text }));
  }
  const p = fs.existsSync(path.join(dir, "simtest", "cues.jsonl"))
    ? path.join(dir, "simtest", "cues.jsonl")
    : path.join(dir, "cues.jsonl");
  const cues = fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const startIdx = cues.findIndex((c) => c.text.startsWith("Navigation started"));
  if (startIdx < 0) throw new Error(`${dir}: no "Navigation started" cue`);
  const t0 = cues[startIdx].t;
  return cues.slice(startIdx).map((c) => ({ s: (c.t - t0) / 1000, text: c.text }));
}

export function compareCues(a, b, { textsOnly = false } = {}) {
  const diffs = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.text !== y.text) {
      diffs.push({ i, a: x ?? null, b: y ?? null, why: "text/order" });
    } else if (!textsOnly && Math.abs(x.s - y.s) > TOLERANCE_S) {
      diffs.push({ i, a: x, b: y, why: `time differs by ${Math.abs(x.s - y.s).toFixed(1)} s` });
    }
  }
  return diffs;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const textsOnly = args.includes("--texts-only");
  const [da, db] = args.filter((x) => !x.startsWith("--"));
  let a = loadCues(da);
  let b = loadCues(db);
  // A browser result has no "Navigation started" line; align the other side.
  const strip = (c) => c.filter((x) => !x.text.startsWith("Navigation started"));
  if (da.endsWith(".json") || db.endsWith(".json")) { a = strip(a); b = strip(b); }
  const diffs = compareCues(a, b, { textsOnly });
  console.log(`A ${a.length} cues, B ${b.length} cues${textsOnly ? " (texts only)" : ` (timing tolerance ${TOLERANCE_S} s)`}`);
  if (diffs.length === 0) {
    console.log("MATCH");
    process.exit(0);
  }
  console.log(`DIFFERENT: ${diffs.length} mismatches; first 10:`);
  for (const d of diffs.slice(0, 10)) console.log(JSON.stringify(d));
  process.exit(1);
}
