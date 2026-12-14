/**
 * Builds the data for the test-mode guide page (docs/test-mode-guide/).
 *
 * Why: the guide shows one sample walk end to end: the map, every GPS
 * method's track, the events, the corner marks, the files a walk writes and
 * the results. Everything on the page comes from the recorded sample session
 * (tools/regression/runs/sample_walk, made by make_sample_track.mjs +
 * browser_walk.mjs) and its offline replay, so the page shows what the app
 * really logged. Because the walk is simulated, the walker's true position is
 * known at every fix (sample_track.truth.json); the guide uses it to score
 * each method against the truth, which a field walk cannot do.
 *
 * Output (docs/test-mode-guide/): data.json (the page's data), img/*.jpg
 * (Simulator screenshots, reduced), and the sample's GeoJSON / GPX exports in
 * tools/arrival_sim/out/sample/.
 *
 * Usage: node --experimental-strip-types docs/test-mode-guide/build.mts
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";
import { toGeoJSON, toGPX } from "../../app/src/lib/testLogExport.ts";
import { activeTaps, legs, parseSession, recordingQuality, truthErrors } from "../../app/src/lib/testLogStats.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const reg = path.join(repo, "tools/regression");
const runs = path.join(reg, "runs");
const SID = "2026-12-14_1319_russ-robbie-route-03";
const sessDir = path.join(runs, "sample_walk/PharosTestLogs", SID); // a copy is kept in ./sample/
const replayOut = path.join(repo, "tools/arrival_sim/out/sample");

const gpsText = fs.readFileSync(path.join(sessDir, "gps.jsonl"), "utf8");
const anText = fs.readFileSync(path.join(sessDir, "analysis.jsonl"), "utf8");
const s = parseSession(gpsText, anText);
const replay = JSON.parse(fs.readFileSync(path.join(replayOut, `replay_${SID}.json`), "utf8"));

// ---- true position of the walker at each fix (simulation only)
const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const trip0 = JSON.parse(fs.readFileSync(path.join(reg, "sample_trip_route03.json"), "utf8"));
const coords = trip0.route.coords as LonLat[];
const distM = (a: LonLat, b: LonLat) => haversineFt(a, b) * 0.3048;
const bearing = (a: LonLat, b: LonLat) => {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
};
const cum = [0];
for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distM(coords[i - 1], coords[i]));
const trueAt = (sM: number, side: number): LonLat => {
  let i = 1;
  while (i < coords.length - 1 && cum[i] < sM) i++;
  const a = coords[i - 1], b = coords[i];
  const t = Math.min(1, Math.max(0, (sM - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
  const p: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const nb = rad(bearing(a, b) + 90);
  return [p[0] + deg((side * Math.sin(nb)) / (R * Math.cos(rad(p[1])))), p[1] + deg((side * Math.cos(nb)) / R)];
};
const track = JSON.parse(fs.readFileSync(path.join(reg, "sample_track.json"), "utf8")) as { lon: number; lat: number }[];
const truthFile = JSON.parse(fs.readFileSync(path.join(reg, "sample_track.truth.json"), "utf8"));
const trackIdx = new Map(track.map((f, i) => [`${f.lon},${f.lat}`, i]));

const METHODS = ["raw", "snap-blend", "snap-hard", "avg-n", "wavg", "kalman-cv", "along-1d"];
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const P = (p: LonLat) => [r6(p[0]), r6(p[1])];
const t0 = s.fixes[0].t;
const rel = (t: number) => Math.round((t - t0) / 100) / 10;

const fixes = s.fixes.map((f) => {
  const k = trackIdx.get(`${f.lon},${f.lat}`);
  const tr = k != null ? truthFile.truth[k] : null;
  const truth = tr ? trueAt(tr.s, tr.side) : null;
  return {
    t: rel(f.t),
    acc: f.acc,
    sel: f.selected,
    truth: truth ? P(truth) : null,
    m: Object.fromEntries(METHODS.map((id) => [id, P([f.strategies[id].lon, f.strategies[id].lat])])),
  };
});
const unmatched = fixes.filter((f) => !f.truth).length;
if (unmatched) throw new Error(`${unmatched} fixes without a true position`);

// ---- scores against the truth (every fix)
const errStats = (v: number[]) => {
  const a = [...v].sort((x, y) => x - y);
  return { mean: a.reduce((x, y) => x + y, 0) / a.length, p90: a[Math.ceil(0.9 * a.length) - 1], max: a[a.length - 1] };
};
const vsTruth = Object.fromEntries(METHODS.map((id) => [id, errStats(fixes.map((f) => haversineFt(f.m[id] as LonLat, f.truth as LonLat)))]));

// ---- routes, events, marks
const L = legs(s);
const routes = L.map((l, i) => ({
  leg: i, fromT: Number.isFinite(l.fromT) ? rel(l.fromT) : 0,
  route: l.g.route.map(P), beacons: l.g.beacons.map(P),
  turns: l.g.turns.map((x) => (x && x.kind !== "straight" ? x.kind : null)),
}));
const KEEP = new Set(["turn_now", "off_route", "back_on_route", "reroute", "beacon_missed", "strategy_change", "arrived", "backtrack"]);
const events = s.events.filter((e) => KEEP.has(e.type) && (e.nav || e.raw)).map((e) => ({
  t: rel(e.t), type: e.type, pos: P((e.nav ?? e.raw) as LonLat),
  text: e.type === "turn_now" ? `“${e.phrase ?? "turn"} now” at beacon ${e.confirmedIdx}`
    : e.type === "strategy_change" ? `method switched: ${e.from} → ${e.to}`
    : e.type === "off_route" ? `off route (${Math.round(e.distFt ?? 0)} ft from the path)`
    : e.type === "reroute" ? "re-routed from here"
    : e.type === "beacon_missed" ? `beacon ${e.beaconIdx ?? ""} given up as missed`
    : e.type.replace(/_/g, " "),
}));
const active = new Set(activeTaps(s).map((t) => t.markId));
const marks = s.truths.filter((t) => t.raw).map((t) => ({
  t: rel(t.t), id: t.markId, pos: P(t.raw), undone: !active.has(t.markId), beacon: t.nearestIdx, distFt: t.distFt,
}));

// ---- per-method results (replay + Test logs stats)
const te = truthErrors(s);
const per = Object.fromEntries((replay.per as { id: string; n: number; meanDistFt: number; meanEarlyFt: number }[])
  .map((p) => [p.id, { cues: p.n, cueDistFt: p.meanDistFt, cueEarlyFt: p.meanEarlyFt, tapMeanFt: te[p.id]?.meanFt ?? null }]));

// ---- files and sample lines
const size = (p: string) => fs.statSync(p).size;
const netFile = path.join(runs, "sample_walk/PharosTestLogs/_net/2026-12-14.jsonl");
const plans = fs.readdirSync(path.join(runs, "sample_walk/PharosTestLogs/_plans"));
fs.mkdirSync(replayOut, { recursive: true });
const gj = JSON.stringify(toGeoJSON(s));
const gpx = toGPX(s);
fs.writeFileSync(path.join(replayOut, `${SID}.geojson`), gj);
fs.writeFileSync(path.join(replayOut, `${SID}.gpx`), gpx);
const simSess = path.join(runs, "guide_shots/PharosTestLogs");
const simSid = fs.readdirSync(simSess).find((d) => !d.startsWith("_") && d !== SID)!; // the Simulator's own walk (native fields), not the seeded sample
const nativeGps = fs.readFileSync(path.join(simSess, simSid, "gps.jsonl"), "utf8").split("\n")[40];
const nativeHdg = fs.existsSync(path.join(simSess, simSid, "heading.jsonl"))
  ? fs.readFileSync(path.join(simSess, simSid, "heading.jsonl"), "utf8").split("\n")[5] : null;
const anLines = anText.split("\n").filter(Boolean);
const firstOf = (pred: (r: Record<string, unknown>) => boolean) => anLines.find((l) => pred(JSON.parse(l)))!;
const metaRec = JSON.parse(anLines[0]);
const metaShort = { ...metaRec, trip: "{ … the whole planned trip: route, beacons, crossings, forks, surface … }", derived: "{ beacon distances along the route, turn kinds, radii }" };
const fixLine = anLines.filter((l) => l.includes('"k":"fix"'))[300];
const netRec = JSON.parse(fs.readFileSync(netFile, "utf8").split("\n").find((l) => l.includes('"kind":"route"'))!);
const cut = (x: unknown, n: number) => (typeof x === "string" && x.length > n ? `${x.slice(0, n)}… (${x.length.toLocaleString("en-US")} characters)` : x);
const netShort = { ...netRec, reqBody: cut(netRec.reqBody, 120), resBody: cut(netRec.resBody, 160) };

const q = recordingQuality(s);
const data = {
  sid: SID,
  durationS: Math.round((q.durationMs ?? 0) / 1000),
  fixCount: q.fixCount,
  longestGapS: q.longestGapMs / 1000,
  routeFt: Math.round(trip0.route.distanceFt),
  methods: METHODS,
  selectedOrder: [...new Set(s.fixes.map((f) => f.selected))],
  routes, fixes, events, marks, vsTruth, per,
  counts: Object.fromEntries([...new Set(s.events.map((e) => e.type))].map((k) => [k, s.events.filter((e) => e.type === k).length])),
  shadowConfirms: s.shadow.length,
  replay: { fails: replay.fails.length, turnChecked: 11, shadowChecked: 50 },
  files: {
    analysis: size(path.join(sessDir, "analysis.jsonl")),
    gps: size(path.join(sessDir, "gps.jsonl")),
    summary: size(path.join(sessDir, "summary.json")),
    net: size(netFile),
    plans: plans.length,
    planBytes: plans.reduce((a, p) => a + size(path.join(runs, "sample_walk/PharosTestLogs/_plans", p)), 0),
    geojson: Buffer.byteLength(gj),
    gpx: Buffer.byteLength(gpx),
  },
  samples: {
    gps: nativeGps,
    heading: nativeHdg,
    meta: JSON.stringify(metaShort, null, 2),
    fix: JSON.stringify(JSON.parse(fixLine), null, 2),
    event: firstOf((r) => r.type === "turn_now"),
    shadow: firstOf((r) => r.k === "shadow_confirm" && r.strategy === "kalman-cv"),
    truth: firstOf((r) => r.k === "truth" && r.undone === false),
    undo: firstOf((r) => r.k === "truth" && r.undone === true),
    net: JSON.stringify(netShort, null, 2),
    summary: fs.readFileSync(path.join(sessDir, "summary.json"), "utf8"),
    replayCsv: fs.readFileSync(path.join(replayOut, `replay_${SID}.csv`), "utf8").split("\n").slice(0, 7).join("\n"),
  },
};
fs.writeFileSync(path.join(here, "data.json"), JSON.stringify(data));

// ---- screenshots: reduced JPEGs
const shots: [string, string][] = [
  ["guide_shots/04_test_card_methods.png", "test_card"],
  ["guide_shots/01_navigate.png", "live_map"],
  ["guide_shots2/01_mark_corner.png", "mark_corner"],
  ["guide_shots/05_share_button.png", "share"],
  ["cp2_preset/share_sheet.png", "share_sheet"],
  ["guide_shots/06_logs_list.png", "logs_list"],
  ["guide_shots/07_session_map.png", "walk_map"],
  ["guide_shots/08_session_scrub.png", "walk_time"],
  ["guide_shots3/09_turn_table.png", "turn_table"],
  ["guide_shots/10_corner_errors.png", "corner_errors"],
];
fs.mkdirSync(path.join(here, "img"), { recursive: true });
for (const [src, name] of shots) {
  execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", "-Z", "1100",
    path.join(runs, src), "--out", path.join(here, "img", `${name}.jpg`)], { stdio: "ignore" });
}
console.log(`data.json ${(fs.statSync(path.join(here, "data.json")).size / 1024).toFixed(0)} KB, ` +
  `${fixes.length} fixes, ${routes.length} routes, ${events.length} events, ${marks.length} marks; ` +
  `vs truth mean ft: ${METHODS.map((m) => `${m} ${vsTruth[m].mean.toFixed(1)}`).join(", ")}`);
