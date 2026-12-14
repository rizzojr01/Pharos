/**
 * Share-zip checker (plan.md T1.10 / CP2): unzips a session zip made by
 * "Share test log" (BackgroundNav.swift SessionExporter) and checks it.
 *
 * Why: the zip is how a walk leaves the phone (AirDrop, Drive, Files). It
 * must open on the Mac with the stock unzip, every file in it must parse,
 * and it must carry what the walk refers to outside its own folder: the
 * plan files (meta.planRef, reroute planRef) and the network day files for
 * every `net` event, so a shared walk is complete on its own.
 *
 * Checks: one top folder <sid> holding gps.jsonl, analysis.jsonl and
 * summary.json; every .jsonl line and .json file parses; .csv rows have
 * the header's column count; analysis.jsonl starts with meta and ends
 * with end; each referenced planRef is in <sid>/_plans/; each `net`
 * event's netId is in <sid>/_net/.
 *
 * Usage: node tools/regression/check_zip.mjs runs/<name>/share.zip
 * Exits 1 on a failure.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const zip = process.argv[2];
if (!zip || !fs.existsSync(zip)) {
  console.error("usage: check_zip.mjs <share.zip>");
  process.exit(2);
}
const fails = [];
const fail = (m) => fails.push(m);
const out = fs.mkdtempSync(path.join(os.tmpdir(), "pharos-zip-"));
execFileSync("unzip", ["-q", zip, "-d", out]);

const tops = fs.readdirSync(out).filter((n) => !n.startsWith("__MACOSX") && !n.startsWith("."));
if (tops.length !== 1) fail(`expected one top folder, found ${tops.join(", ")}`);
const top = path.join(out, tops[0] ?? "");
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const files = fs.existsSync(top) ? walk(top).map((f) => path.relative(top, f)) : [];

for (const need of ["gps.jsonl", "analysis.jsonl", "summary.json"]) {
  if (!files.includes(need)) fail(`missing ${need}`);
}
const parsed = {};
let lines = 0;
for (const f of files) {
  const text = fs.readFileSync(path.join(top, f), "utf8");
  if (f.endsWith(".jsonl")) {
    const rows = text.split("\n").filter(Boolean);
    rows.forEach((l, i) => {
      try { (parsed[f] ??= []).push(JSON.parse(l)); lines++; } catch { fail(`${f} line ${i + 1} does not parse`); }
    });
  } else if (f.endsWith(".geojson")) {
    try {
      const g = JSON.parse(text);
      if (g.type !== "FeatureCollection" || !Array.isArray(g.features)) fail(`${f} is not a FeatureCollection`);
      parsed[f] = g;
    } catch { fail(`${f} does not parse`); }
  } else if (f.endsWith(".gpx")) {
    if (!text.startsWith("<?xml") || !text.includes("<gpx") || !text.trimEnd().endsWith("</gpx>")) fail(`${f} is not GPX`);
  } else if (f.endsWith(".json")) {
    try { parsed[f] = JSON.parse(text); } catch { fail(`${f} does not parse`); }
  } else if (f.endsWith(".csv")) {
    const rows = text.split("\n").filter(Boolean);
    const n = rows[0]?.split(",").length ?? 0;
    const bad = rows.filter((r) => r.split(",").length !== n).length;
    if (bad) fail(`${f}: ${bad} rows without ${n} columns`);
  } else {
    fail(`unexpected file ${f}`);
  }
}
const an = parsed["analysis.jsonl"] ?? [];
if (an[0]?.k !== "meta") fail("analysis.jsonl does not start with meta");
if (an.at(-1)?.k !== "end") fail("analysis.jsonl does not end with end");
const refs = [an[0]?.planRef, ...an.filter((r) => r.type === "reroute" && r.ok).map((r) => r.planRef)].filter(Boolean);
for (const r of refs) if (!files.includes(r)) fail(`planRef ${r} not in the zip`);
const netIds = new Set(files.filter((f) => f.startsWith("_net/")).flatMap((f) => (parsed[f] ?? []).map((n) => n.id)));
const missing = an.filter((r) => r.type === "net" && !netIds.has(r.netId)).length;
if (missing) fail(`${missing} net events whose exchange is not in _net/`);

console.log(`zip ${path.basename(zip)}: ${fs.statSync(zip).size} bytes, folder ${tops[0]}, ` +
  `${files.length} files, ${lines} JSON lines; planRefs ${refs.length}, net events ` +
  `${an.filter((r) => r.type === "net").length}`);
console.log(`  ${files.sort().join(", ")}`);
fs.rmSync(out, { recursive: true, force: true });
for (const f of fails) console.log(`FAIL ${f}`);
console.log(fails.length ? `zip check: ${fails.length} failure(s)` : "zip check: PASS");
process.exit(fails.length ? 1 : 0);
