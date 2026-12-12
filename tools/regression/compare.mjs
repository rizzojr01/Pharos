/**
 * Compare two regression runs (harness.js output). Exit 0 when the spoken
 * cues are identical -- same text, same fix index, same order -- else print
 * the first differences and exit 1.
 *
 * Usage: node tools/regression/compare.mjs baseline.json candidate.json
 */
import fs from "node:fs";

const [a, b] = process.argv.slice(2).map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
const ca = a.cues;
const cb = b.cues;
const diffs = [];
const n = Math.max(ca.length, cb.length);
for (let i = 0; i < n; i++) {
  const x = ca[i];
  const y = cb[i];
  if (!x || !y || x.fix !== y.fix || x.text !== y.text) {
    diffs.push({ i, baseline: x ?? null, candidate: y ?? null });
  }
}
console.log(`baseline ${ca.length} cues, candidate ${cb.length} cues, fixes ${a.fixes}/${b.fixes}`);
if (a.fixes !== b.fixes) diffs.unshift({ i: -1, note: "different track length" });
if (diffs.length === 0) {
  console.log("IDENTICAL");
  process.exit(0);
}
console.log(`DIFFERENT: ${diffs.length} mismatches; first 10:`);
for (const d of diffs.slice(0, 10)) console.log(JSON.stringify(d));
process.exit(1);
