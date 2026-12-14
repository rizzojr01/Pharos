/**
 * Synthetic 2-hour test session for CP6 (plan.md): "the 2-hour session opens
 * in < 2 s and memory stays under 500 MB".
 *
 * Why: no real walk is that long yet, but the Test logs screen must cope
 * with one. Rather than invent records, this tiles a real recorded session
 * (default: CP5's 20-minute long walk with shadow on, every fix carrying all
 * 7 strategies) end to end in time, so the content is exactly what the app
 * writes, ~7,200 fixes x 7 tracks plus events, shadow confirms and taps.
 *
 * Output: <out>/PharosTestLogs/<sid>/{gps.jsonl, analysis.jsonl, summary.json}
 * plus copies of the extra sessions named with --also (for opening several
 * real walks too). Feed it to sim_walk.sh --seed-logs <out>/PharosTestLogs.
 *
 * Usage: node tools/regression/make_long_session.mjs [--from runs/cp5_shadow]
 *          [--times 6] [--out runs/cp6_seed] [--also runs/cp2_main]...
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const from = path.resolve(here, opt("--from", "runs/cp5_shadow"));
const times = Number(opt("--times", "6"));
const out = path.resolve(here, opt("--out", "runs/cp6_seed"));
const also = argv.flatMap((a, i) => (a === "--also" ? [path.resolve(here, argv[i + 1])] : []));

const sessionDir = (run) => {
  const root = path.join(run, "PharosTestLogs");
  const sid = fs.readdirSync(root).find((d) => !d.startsWith("_"));
  if (!sid) throw new Error(`no session in ${root}`);
  return { root, sid, dir: path.join(root, sid) };
};
const jsonl = (p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const src = sessionDir(from);
const gps = jsonl(path.join(src.dir, "gps.jsonl"));
const an = jsonl(path.join(src.dir, "analysis.jsonl"));
const meta = an[0];
const body = an.filter((r) => r.k !== "meta" && r.k !== "end");
const t0 = meta.t;
const span = Math.max(...an.map((r) => r.t)) - t0 + 1000;
const sid = "2026-12-13_0000_synthetic-2h";
const dst = path.join(out, "PharosTestLogs", sid);
fs.rmSync(path.join(out, "PharosTestLogs"), { recursive: true, force: true });
fs.mkdirSync(dst, { recursive: true });

const g = [], a = [{ ...meta, sid, synthetic: { from: src.sid, times } }];
let seq = 0;
for (let k = 0; k < times; k++) {
  const dt = k * span;
  const seqMap = new Map();
  for (const l of gps) { seq++; seqMap.set(l.seq, seq); g.push({ ...l, seq, t: l.t + dt, rx: (l.rx ?? l.t) + dt }); }
  for (const r of body) {
    const c = { ...r, t: r.t + dt };
    if (r.k === "fix" && r.seq != null) c.seq = seqMap.get(r.seq) ?? null;
    if (r.k === "truth" && r.markId != null) c.markId = r.markId + k * 1000;
    a.push(c);
  }
}
const fixes = a.filter((r) => r.k === "fix");
const ft = fixes.map((f) => f.t);
let longest = 0;
for (let i = 1; i < ft.length; i++) longest = Math.max(longest, ft[i] - ft[i - 1]);
const end = { k: "end", t: t0 + times * span, reason: "stop", startT: t0, endT: t0 + times * span, durationMs: times * span, fixCount: fixes.length, longestGapMs: longest };
a.push(end);
fs.writeFileSync(path.join(dst, "gps.jsonl"), g.map((x) => JSON.stringify(x)).join("\n") + "\n");
fs.writeFileSync(path.join(dst, "analysis.jsonl"), a.map((x) => JSON.stringify(x)).join("\n") + "\n");
fs.writeFileSync(path.join(dst, "summary.json"), JSON.stringify({ ...end, k: undefined, synthetic: true }));

for (const run of also) {
  const s = sessionDir(run);
  fs.cpSync(s.dir, path.join(out, "PharosTestLogs", s.sid), { recursive: true });
}
const mb = (p) => (fs.statSync(p).size / 1e6).toFixed(1);
console.log(`${sid}: ${fixes.length} fixes (${times} x ${src.sid}), ${(times * span / 3.6e6).toFixed(2)} h, ` +
  `analysis ${mb(path.join(dst, "analysis.jsonl"))} MB, gps ${mb(path.join(dst, "gps.jsonl"))} MB; ` +
  `also: ${also.map((r) => sessionDir(r).sid).join(", ") || "none"}`);
