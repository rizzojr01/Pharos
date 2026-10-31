/**
 * "Log route": upload a generated trip to the pharos-nl proxy so we can
 * evaluate mapping accuracy offline — the route polyline and every beacon
 * paired with the natural-language input (or preset name) that produced
 * them. Appended server-side to a JSONL file on the Fly volume; retrieve
 * with GET /route-logs.
 */

import { NL_PROXY_URL } from "./nlRoute";
import type { Trip } from "./storage";

const LOG_TIMEOUT_MS = 15_000;

/** Payload = the whole trip plus a little device context. The trip already
 *  carries everything evaluation needs: nlUtterance/presetName, route
 *  coords + backend, tune (beacons, drift, count), crossings, forks. */
export async function logTrip(trip: Trip): Promise<string> {
  const resp = await fetch(`${NL_PROXY_URL}/log-route`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      appPlatform: typeof navigator !== "undefined" ? navigator.platform : null,
      loggedAt: new Date().toISOString(),
      ...trip,
    }),
    signal: AbortSignal.timeout(LOG_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error(`log-route failed: HTTP ${resp.status}`);
  }
  const json = (await resp.json()) as { ok?: boolean; id?: string };
  if (!json.ok || !json.id) throw new Error("log-route: malformed response");
  return json.id;
}
