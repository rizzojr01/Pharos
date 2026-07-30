import { describe, expect, it } from "vitest";

import type { ScanResult } from "../src/lib/pathScout";

// Depth runs unconditionally while enabled (guidance scans speak the
// distances; preview polls feed the live depth inset), so the old
// shouldRequestDepth gating is gone. What remains TS-testable is the
// result-shape contract the Navigate loop relies on.
describe("ScanResult depth fields", () => {
  it("tolerates depth-less scans (legacy / depth off)", () => {
    const r: ScanResult = {
      guidance: "Path is clear, continue straight.",
      direction: "center", intensity: "strong",
      sidewalkArea: 0.5, roadArea: 0.1,
      curbDownAhead: false, curbUpAhead: false,
      curbDownDistFt: null, curbUpDistFt: null,
      curbDownPresent: false, curbUpPresent: false,
    };
    expect(r.depthSource ?? "none").toBe("none");
    expect(r.depthObstacleDistFt ?? null).toBeNull();
  });
});
