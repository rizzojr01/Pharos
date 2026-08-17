/**
 * One-off cache filler for the Russ/Robbie set's route anchors (forks + crossings).
 * gen_compare_page.mts fetches these per generation run but does not retry
 * rate-limited empties within a run; bulk-adding 32 cold entries starved on
 * the public mirrors. This fills tools/segment_anchors.json directly with
 * patient pacing + retries, so page generation is then fully cache-offline.
 *
 * Usage: node --experimental-strip-types tools/fill_tas_anchors.mts
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { fetchCrossings } from "../app/src/lib/crossings.ts";
import { fetchForks } from "../app/src/lib/forks.ts";
import type { LonLat } from "../app/src/lib/beacon.ts";

const here = dirname(fileURLToPath(import.meta.url));
const CACHE = join(here, "segment_anchors.json");
const OVERPASS = "https://pharos-overpass.fly.dev/api/interpreter";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cache = JSON.parse(await readFile(CACHE, "utf8")) as Record<
  string, { forksAlongFt: number[]; crossingsAlongFt: number[] }
>;
const routes = JSON.parse(await readFile(join(here, "russ_robbie_routes.json"), "utf8")) as
  { name: string }[];

let filled = 0, zero = 0;
for (const { name } of routes) {
  const out = JSON.parse(
    await readFile(join(here, "russ_robbie", `${name}_app_output.json`), "utf8"),
  );
  const variants: Array<[string, LonLat[] | null]> = [
    [`${name}/shortest`, out.routeCoords],
    [`${name}/smoothest`, out.smoothRouteCoords ?? null],
  ];
  for (const [key, coords] of variants) {
    if (!coords || cache[key]) continue;
    let entry = { forksAlongFt: [] as number[], crossingsAlongFt: [] as number[] };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const forks = await fetchForks(coords, { overpassUrl: OVERPASS });
      await sleep(4000);
      const crossings = await fetchCrossings(coords, { overpassUrl: OVERPASS });
      await sleep(4000);
      entry = {
        forksAlongFt: forks.map((f) => f.distanceAlongRouteFt),
        crossingsAlongFt: crossings.map((c) => c.distanceAlongRouteFt),
      };
      if (entry.forksAlongFt.length || entry.crossingsAlongFt.length) break;
      console.log(`  ${key}: empty on attempt ${attempt}${attempt < 3 ? " — retrying" : ""}`);
      await sleep(8000);
    }
    cache[key] = entry; // consistent triple-empty = genuinely anchor-free
    if (entry.forksAlongFt.length || entry.crossingsAlongFt.length) {
      filled++;
      console.log(`ok ${key}: forks ${entry.forksAlongFt.length}, crossings ${entry.crossingsAlongFt.length}`);
    } else {
      zero++;
      console.log(`ZERO ${key}: no forks/crossings after 3 attempts (cached as empty)`);
    }
    await writeFile(CACHE, JSON.stringify(cache, null, 1));
  }
}
console.log(`\nfilled ${filled}, genuine-zero ${zero}`);
