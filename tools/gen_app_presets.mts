/**
 * Generates the app's bundled pregenerated test routes from the same
 * inputs as the gh-pages comparison page (gen_compare_page.mts), so
 * testers can walk EXACTLY the published routes inside Pharos.
 *
 * Ruleset filter matches publication: only tools/ruleset_survivors.json
 * segments are included (Sheldon Central Park V2 + Russ/Robbie Prospect
 * Park). Each entry carries the exact shortest polyline (and smoothest
 * where one exists) that the page renders; the app skips the routing
 * backend for these and runs its normal beacon pipeline on the stored
 * coords (Plan.svelte planWith presetCoords).
 *
 * Inputs (no network):
 *   tools/ruleset_survivors.json
 *   tools/sheldon_waypoints.json, tools/russ_robbie_waypoints.json
 *   tools/{sheldon,russ_robbie}/<segment>_app_output.json
 *
 * Output:
 *   app/public/presets/routes.json
 *
 * Usage:
 *   node --experimental-strip-types tools/gen_app_presets.mts
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type LonLat = readonly [number, number];

const here = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = join(here, "..", "app", "public", "presets", "routes.json");

interface SegmentMeta {
  name: string;
  park: string;
}

async function main() {
  const survivors = new Set(
    (JSON.parse(
      await readFile(join(here, "ruleset_survivors.json"), "utf8"),
    ) as { survivors: string[] }).survivors,
  );
  const sets: { file: string; expert: string; dir: string }[] = [
    { file: "sheldon_waypoints.json", expert: "Sheldon", dir: "sheldon" },
    {
      file: "russ_robbie_waypoints.json",
      expert: "Russ/Robbie",
      dir: "russ_robbie",
    },
  ];

  const routes = [];
  for (const set of sets) {
    const segs = (
      JSON.parse(await readFile(join(here, set.file), "utf8")) as SegmentMeta[]
    ).filter((s) => survivors.has(s.name));
    for (const seg of segs) {
      const out = JSON.parse(
        await readFile(
          join(here, set.dir, `${seg.name}_app_output.json`),
          "utf8",
        ),
      ) as {
        routeCoords: LonLat[];
        smoothRouteCoords: LonLat[] | null;
      };
      const coords = out.routeCoords.map(round6);
      const smooth = out.smoothRouteCoords?.map(round6) ?? null;
      routes.push({
        name: seg.name,
        expert: set.expert,
        park: seg.park,
        coords,
        // Drop smoothest when identical to shortest (single-path segments).
        smoothCoords:
          smooth && JSON.stringify(smooth) !== JSON.stringify(coords)
            ? smooth
            : null,
      });
      process.stderr.write(`  ok ${seg.name} (${coords.length} pts)\n`);
    }
  }

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(
    OUT_PATH,
    JSON.stringify({ generated: "tools/gen_app_presets.mts", routes }),
  );
  process.stderr.write(`wrote ${routes.length} routes -> ${OUT_PATH}\n`);
}

/** ~0.11 m precision; halves file size vs full doubles. */
function round6([lon, lat]: LonLat): LonLat {
  return [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6];
}

await main();
