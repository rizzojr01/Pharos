import { describe, expect, it } from "vitest";

import { progressStep, safeDescribeAvailability } from "../src/lib/sceneDescribe";

describe("progressStep", () => {
  it("announces every 10% step, not every callback", () => {
    expect(progressStep(0.01, 0)).toBeNull();
    expect(progressStep(0.1, 0)).toBe(10);
    expect(progressStep(0.14, 10)).toBeNull();
    expect(progressStep(0.27, 10)).toBe(20);
    expect(progressStep(0.99, 80)).toBe(90);
  });

  it("always announces completion exactly once", () => {
    expect(progressStep(1, 90)).toBe(100);
    expect(progressStep(1, 100)).toBeNull();
  });

  it("rounds down to the step boundary", () => {
    expect(progressStep(0.37, 20)).toBe(30);
  });
});

describe("safeDescribeAvailability", () => {
  it("degrades to unavailable when the native plugin is absent (web)", async () => {
    const a = await safeDescribeAvailability();
    expect(a).toEqual({ available: false, downloaded: false, memoryOK: false });
  });
});
