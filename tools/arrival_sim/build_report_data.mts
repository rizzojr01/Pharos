/**
 * Compacts the simulation outputs for the report page: summary tables
 * (inlined into report/index.html) and journeys in local feet (report/journeys.json).
 *
 * Usage: node tools/arrival_sim/build_report_data.mts
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(await readFile(join(here, "out/fountains.json"), "utf8"));
const R = JSON.parse(await readFile(join(here, "out/routes.json"), "utf8"));
const J = JSON.parse(await readFile(join(here, "out/journeys.json"), "utf8"));

const r1 = (x: number | null) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);

const summary = {
  calibration: F.calibration.best,
  calibrationTop: F.calibration.top.slice(0, 6).map((t: { p: unknown; L: number }) => ({ ...(t.p as object), loss: r1(t.L) })),
  fountainVariants: F.variants,
  fountain: Object.fromEntries(Object.entries(F.summary).map(([k, v]: [string, any]) => [k, {
    mean: r1(v.all.mean), sd: r1(v.all.sd), median: r1(v.all.median), p90: r1(v.all.p90),
    within10: r1(100 * v.all.within10), within25: r1(100 * v.all.within25), missPct: r1((100 * v.all.misses) / v.all.n),
    cp: r1(v.cp.mean), pp: r1(v.pp.mean),
  }])),
  signed: Object.fromEntries(Object.entries(F.signed).map(([k, v]: [string, any]) => [k, { meanShort: r1(v.meanShort), p10: r1(v.p10), p90: r1(v.p90) }])),
  sensitivity: F.sensitivity,
  perFountain: F.perFountain,
  corrCurrent: r1(F.corrCurrent * 100) / 100,
  hists: F.hists, fieldHist: F.fieldHist, nWalks: F.nWalks,
  routeVariants: R.variants, routes: R.summary, nRouteWalks: R.nWalks, nRoutes: R.nRoutes,
  goodRoute: R.good, poorRoute: R.poor,
  perRouteGoodPoor: { [R.good]: R.perRoute[R.good], [R.poor]: R.perRoute[R.poor] },
};

// Journeys: local feet, origin at the destination, +x east, +y north.
const FT_PER_DEG_LAT = 364_567;
const journeys = J.map((j: any) => {
  const [lon0, lat0] = j.destination;
  const kx = FT_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180);
  const xy = (lon: number, lat: number) => [Math.round((lon - lon0) * kx * 10) / 10, Math.round((lat - lat0) * FT_PER_DEG_LAT * 10) / 10];
  return {
    tag: j.tag, kind: j.kind, name: j.name, park: j.park,
    fieldPharosFt: j.fieldPharosFt ?? null, fieldSoundscapeFt: j.fieldSoundscapeFt ?? null, stopErrFt: j.stopErrFt ?? null,
    speedFtS: r1(j.speedFtS),
    route: j.route.map((p: number[]) => xy(p[0], p[1])),
    fixes: j.fixes.map((f: any) => [f.t, ...xy(f.lon, f.lat), f.acc, f.spike ? 1 : 0]),
    truth: j.truth.map((p: number[]) => xy(p[0], p[1])),
    runs: j.runs.map((r: any) => ({
      id: r.id, label: r.label, arrivedAt: r.arrivedAt,
      beacons: r.beacons.map((p: number[]) => xy(p[0], p[1])), turns: r.turns,
      events: r.events.map((e: any) => ({ t: e.t, kind: e.kind, say: e.say, rule: e.rule, values: e.values, beaconIdx: e.beaconIdx, truthAheadFt: e.truthAheadFt, truthDistFt: e.truthDistFt })),
      trace: r.trace.map((s: any) => [s.t, r1(s.R), r1(s.aheadFt), s.beaconIdx, s.rejected ? 1 : 0]),
    })),
  };
});

await mkdir(join(here, "report"), { recursive: true });
await writeFile(join(here, "report/journeys.json"), JSON.stringify(journeys));
await writeFile(join(here, "report/summary.json"), JSON.stringify(summary));
console.log("fountain (final arrival), field: Pharos 28.0, Soundscape 16.3");
for (const [k, v] of Object.entries(summary.fountain)) console.log(k.padEnd(18), JSON.stringify(v), JSON.stringify(summary.signed[k] ?? {}));
console.log("routes");
for (const [k, v] of Object.entries(summary.routes) as [string, any][]) { const { hist, ...rest } = v; console.log(k.padEnd(14), JSON.stringify(rest)); }
console.log(JSON.stringify(summary.perRouteGoodPoor));
