/**
 * Shared Overpass endpoint policy + fetch helper.
 *
 * Primary: our self-hosted instance (overpass/ on Fly, New York state
 * extract) — no rate limits, sits next to the OSRM router. Fallback: the
 * public instance, which covers cold starts of the auto-stopped Fly
 * machine and any query outside the NY extract; it rate-limits under
 * load (the reason the self-hosted instance exists — field sessions saw
 * HTTP 429 on crossing lookups mid-navigation).
 *
 * All Pharos Overpass consumers (crossings, forks, nearby, nlRoute) and
 * the generation tooling go through overpassElements() so the chain and
 * failover live in exactly one place.
 */

import { withNetTag } from "./netTag.ts";

export const OVERPASS_ENDPOINTS = [
  // Ours: no rate limits, NY-state extract, ewr (next to the OSRM box).
  "https://pharos-overpass.fly.dev/api/interpreter",
  // Kumi: generous limits but a spottier uptime history — first fallback.
  "https://overpass.kumi.systems/api/interpreter",
  // Canonical instance: strict limits, best maintained — last resort.
  "https://overpass-api.de/api/interpreter",
];

export interface OverpassFetchOptions {
  /** Explicit endpoint: used INSTEAD of the chain (tests, tooling mirrors). */
  overpassUrl?: string;
  /** Per-endpoint timeout; total worst case is timeoutMs x chain length. */
  timeoutMs?: number;
}

/**
 * POST an OverpassQL query, trying each endpoint in the chain until one
 * answers. Returns the `elements` array, or null when EVERY endpoint
 * failed (callers treat null as "feature info unavailable", same as the
 * old single-endpoint failure path).
 */
export async function overpassElements<T>(
  query: string,
  tag: string,
  opts: OverpassFetchOptions = {},
): Promise<T[] | null> {
  const urls = opts.overpassUrl ? [opts.overpassUrl] : OVERPASS_ENDPOINTS;
  const timeoutMs = opts.timeoutMs ?? 25_000;
  for (const url of urls) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      // Race the fetch against the clock as well as aborting it: under
      // CapacitorHttp (native URLSession) the abort signal is not honored,
      // so an endpoint that never answers would otherwise hang the caller
      // forever (field trace: a public mirror that accepted the request and
      // went silent left "Understanding..." stuck).
      const res = await Promise.race([
        // Tag only labels the test-mode network log (lib/netLog.ts).
        withNetTag(`overpass:${tag}`, () => fetch(url, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body: query,
          signal: ac.signal,
        })),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs),
        ),
      ]);
      if (!res.ok) {
        console.warn(`[${tag}] Overpass HTTP ${res.status}`, { url });
        continue; // rate limit / server error: try the next endpoint
      }
      return ((await res.json()) as { elements?: T[] }).elements ?? [];
    } catch (e) {
      console.warn(`[${tag}] Overpass failed: ${(e as Error).message}`, { url });
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
