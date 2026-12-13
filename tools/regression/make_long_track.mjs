/**
 * Long Simulator track for CP1/CP5 (plan.md): ~20+ minutes of GPS on the
 * reference route WITHOUT arriving.
 *
 * Why: Navigate stops navigation (and CoreLocation) on arrival, so playing
 * the reference track 5 times would stop the GPS after the first pass. This
 * walks back and forth over the first FRACTION of the reference track
 * (forward, back, forward, ...), so navigation keeps running and the native
 * logger sees a steady stream for the whole run. Walking back triggers the
 * app's backtrack cues; that's fine for a logger/cost test.
 *
 * Usage: node tools/regression/make_long_track.mjs [--legs 5] [--frac 0.8]
 *        [--in reference_track.waypoints] [--out reference_long.waypoints]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const a = { legs: 5, frac: 0.8, in: path.join(here, "reference_track.waypoints"),
            out: path.join(here, "reference_long.waypoints") };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const k = argv[i].replace(/^--/, "");
  if (!(k in a)) throw new Error(`unknown ${argv[i]}`);
  a[k] = typeof a[k] === "number" ? Number(argv[++i]) : argv[++i];
}
const pts = fs.readFileSync(a.in, "utf8").trim().split("\n");
const part = pts.slice(0, Math.max(2, Math.floor(pts.length * a.frac)));
const out = [...part];
for (let leg = 1; leg < a.legs; leg++) {
  const next = leg % 2 === 1 ? [...part].reverse() : part;
  out.push(...next.slice(1)); // don't repeat the turning point
}
fs.writeFileSync(a.out, out.join("\n") + "\n");
console.log(`${out.length} waypoints (${a.legs} legs over ${part.length} of ${pts.length}) -> ${a.out}`);
