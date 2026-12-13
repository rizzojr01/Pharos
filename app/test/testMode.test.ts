import { get } from "svelte/store";
import { beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_AVG_N,
  DEFAULT_CARRY,
  DEFAULT_MOTION,
  DEFAULT_SHADOW,
  DEFAULT_STRATEGY,
  TEST_AVG_N_KEY,
  TEST_CARRY_KEY,
  TEST_MODE_KEY,
  TEST_MOTION_KEY,
  TEST_SHADOW_KEY,
  TEST_STRATEGY_KEY,
  getAvgN,
  getCarry,
  getMotion,
  getShadow,
  getStrategy,
  getTestSettings,
  isTestMode,
  setAvgN,
  setCarry,
  setMotion,
  setShadow,
  setStrategy,
  setTestMode,
  setTestModeStorage,
  testModeStore,
  type KeyValueStore,
} from "../src/lib/testMode";

function memStore(init: Record<string, string> = {}): KeyValueStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

describe("testMode", () => {
  let store: ReturnType<typeof memStore>;
  beforeEach(() => {
    store = memStore();
    setTestModeStorage(store);
  });

  it("defaults: off, snap-blend, shadow on, N=5, motion off, hand", () => {
    expect(isTestMode()).toBe(false);
    expect(get(testModeStore)).toBe(false);
    expect(getTestSettings()).toEqual({
      strategy: DEFAULT_STRATEGY,
      shadow: DEFAULT_SHADOW,
      avgN: DEFAULT_AVG_N,
      motion: DEFAULT_MOTION,
      carry: DEFAULT_CARRY,
    });
    expect(DEFAULT_STRATEGY).toBe("snap-blend");
    expect(DEFAULT_SHADOW).toBe(true);
    expect(DEFAULT_AVG_N).toBe(3);
    expect(DEFAULT_MOTION).toBe(false);
  });

  it("round-trips every setting through storage", () => {
    setTestMode(true);
    setStrategy("kalman-cv");
    setShadow(false);
    setAvgN(8);
    setMotion(true);
    setCarry("pocket");
    expect(store.data.get(TEST_MODE_KEY)).toBe("1");
    expect(isTestMode()).toBe(true);
    expect(get(testModeStore)).toBe(true);
    // A fresh reader of the same storage sees the same values.
    setTestModeStorage(memStore(Object.fromEntries(store.data)));
    expect(isTestMode()).toBe(true);
    expect(getTestSettings()).toEqual({
      strategy: "kalman-cv", shadow: false, avgN: 8, motion: true, carry: "pocket",
    });
    setTestMode(false);
    expect(isTestMode()).toBe(false);
    expect(get(testModeStore)).toBe(false);
  });

  it("bad stored values fall back to defaults (and never turn test mode on)", () => {
    setTestModeStorage(memStore({
      [TEST_MODE_KEY]: "true",
      [TEST_STRATEGY_KEY]: "teleport",
      [TEST_SHADOW_KEY]: "yes",
      [TEST_AVG_N_KEY]: "4",
      [TEST_MOTION_KEY]: "",
      [TEST_CARRY_KEY]: "backpack",
    }));
    expect(isTestMode()).toBe(false);
    expect(getStrategy()).toBe(DEFAULT_STRATEGY);
    expect(getShadow()).toBe(DEFAULT_SHADOW);
    expect(getAvgN()).toBe(DEFAULT_AVG_N);
    expect(getMotion()).toBe(DEFAULT_MOTION);
    expect(getCarry()).toBe(DEFAULT_CARRY);
  });

  it("setters refuse bad values", () => {
    setStrategy("teleport" as never);
    setAvgN(4 as never);
    setCarry("backpack" as never);
    expect(getStrategy()).toBe(DEFAULT_STRATEGY);
    expect(getAvgN()).toBe(DEFAULT_AVG_N);
    expect(getCarry()).toBe(DEFAULT_CARRY);
  });

  it("works with no storage and with throwing storage", () => {
    setTestModeStorage(null);
    expect(isTestMode()).toBe(false);
    setTestMode(true); // no storage: nothing persists, but no throw
    expect(get(testModeStore)).toBe(true);
    setTestModeStorage({
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    expect(isTestMode()).toBe(false);
    expect(() => setStrategy("raw")).not.toThrow();
    expect(getStrategy()).toBe(DEFAULT_STRATEGY);
  });
});
