/**
 * Writes a session's GeoJSON and GPX exports into <session>/export/ (plan.md
 * T4.1), so "Share test log" zips them with the raw files.
 *
 * Why a separate file: testLogExport.ts stays pure and Node-safe for the Mac
 * tools; this one needs Capacitor's Filesystem. Called by both Share buttons
 * (Navigate after a walk, the Test logs list) just before the native share.
 * A failure here is reported but never blocks sharing the raw files.
 */

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";

import { TEST_LOG_ROOT } from "./testLog";
import { toGeoJSON, toGPX } from "./testLogExport";
import { parseSession } from "./testLogStats";

async function readText(path: string): Promise<string> {
  const r = await Filesystem.readFile({ path, directory: Directory.Documents, encoding: Encoding.UTF8 });
  return typeof r.data === "string" ? r.data : await r.data.text();
}

/** Writes export/<sid>.geojson and export/<sid>.gpx; returns their paths, or
 *  null when the session can't be read. */
export async function writeSessionExports(sid: string): Promise<string[] | null> {
  const dir = `${TEST_LOG_ROOT}/${sid}`;
  try {
    const [gps, an] = await Promise.all([
      readText(`${dir}/gps.jsonl`).catch(() => ""),
      readText(`${dir}/analysis.jsonl`),
    ]);
    const s = parseSession(gps, an);
    const files: [string, string][] = [
      [`${dir}/export/${sid}.geojson`, JSON.stringify(toGeoJSON(s))],
      [`${dir}/export/${sid}.gpx`, toGPX(s)],
    ];
    for (const [path, data] of files) {
      await Filesystem.writeFile({ path, data, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true });
    }
    return files.map(([p]) => p);
  } catch (e) {
    console.warn("[testLogExport] export failed", e);
    return null;
  }
}
