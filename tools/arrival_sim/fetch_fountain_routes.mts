/**
 * Approach routes for the December drinking-fountain arrival test.
 *
 * The test sheet records each fountain and how far from it each app said
 * "arrived", but not the route walked. The fountains are numbered in walking
 * order a few hundred feet apart, so we assume the tester walked fountain to
 * fountain: the route to fountain i starts at fountain i-1 (the first fountain
 * in each park starts from the second). Routes come from the app's own
 * fetchRoute (self-hosted OSRM foot, Valhalla fallback), so the route END --
 * where Pharos puts the final beacon -- is exactly what the app would use.
 *
 * Usage: node tools/arrival_sim/fetch_fountain_routes.mts
 * Output: tools/arrival_sim/data/fountain_routes.json
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchRoute } from "../../app/src/lib/routing.ts";
import { haversineFt, type LonLat } from "../../app/src/lib/beacon.ts";

const here = dirname(fileURLToPath(import.meta.url));
interface Fountain {
  id: string; park: string; type: string; lon: number; lat: number;
  pharosFt: number; soundscapeFt: number;
}
const fountains: Fountain[] = JSON.parse(
  await readFile(join(here, "data/fountains.json"), "utf8"),
);

const out = [];
for (let i = 0; i < fountains.length; i++) {
  const f = fountains[i];
  const prev = fountains[i - 1];
  const startF = prev && prev.park === f.park ? prev : fountains[i + 1];
  const start: LonLat = [startF.lon, startF.lat];
  const end: LonLat = [f.lon, f.lat];
  const r = await fetchRoute(start, end, "pedestrian");
  const last = r.coords[r.coords.length - 1];
  const gapFt = haversineFt(last, end);
  console.log(`${f.id.padEnd(24)} from ${startF.id.padEnd(24)} ${r.backend} ` +
    `${Math.round(r.distanceFt ?? 0)} ft, route end -> fountain ${gapFt.toFixed(1)} ft`);
  out.push({ ...f, startId: startF.id, coords: r.coords, backend: r.backend, routeEndGapFt: gapFt });
}
await writeFile(join(here, "data/fountain_routes.json"), JSON.stringify(out));
