/**
 * Caller tags for the test-mode network log (plan.md T1.9, lib/netLog.ts).
 *
 * Why a separate module: lib/overpass.ts (and through it crossings, forks,
 * ...) is also run by the Node tools in tools/*.mts, so it must not import
 * anything that needs Capacitor or the browser. This file has no imports.
 *
 * withNetTag(tag, fn) sets a tag while `fn` runs; the netLog fetch wrapper
 * reads currentNetTag() synchronously when fetch is called, so overlapping
 * async calls cannot mix tags. With capture off (or under Node) it only
 * sets and restores a variable.
 */

let currentTag: string | null = null;

export function withNetTag<T>(tag: string, fn: () => T): T {
  const prev = currentTag;
  currentTag = tag;
  try {
    return fn();
  } finally {
    currentTag = prev;
  }
}

/** The tag of the fetch being started right now (null = untagged). */
export function currentNetTag(): string | null {
  return currentTag;
}
