import { describe, expect, it } from "vitest";

import { shouldRequestDepth } from "../src/lib/pathScout";

describe("shouldRequestDepth", () => {
  it("never requests depth when the feature is off", () => {
    expect(shouldRequestDepth(false, false, 10_000, 0, 3000)).toBe(false);
    expect(shouldRequestDepth(false, true, 10_000, 0, 3000)).toBe(false);
  });

  it("always requests depth on guidance (non-preview) scans", () => {
    expect(shouldRequestDepth(true, false, 10_000, 9_999, 3000)).toBe(true);
  });

  it("skips depth on preview polls inside the announce throttle", () => {
    // Last announce 300 ms ago, interval 3000: this poll cannot speak, so
    // paying for NN depth would be wasted.
    expect(shouldRequestDepth(true, true, 10_000, 9_700, 3000)).toBe(false);
  });

  it("requests depth on the preview poll that can announce", () => {
    expect(shouldRequestDepth(true, true, 10_000, 6_900, 3000)).toBe(true);
    expect(shouldRequestDepth(true, true, 10_000, 7_000, 3000)).toBe(true);
  });
});
