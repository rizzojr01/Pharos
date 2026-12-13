/**
 * Test mode flag and its settings (plan.md T1.1).
 *
 * Why: test mode is Shubham's personal field-testing tool. With it on, the
 * app records every GPS fix and everything derived from it (native raw log
 * + JS analysis log under Documents/PharosTestLogs/), and later lets you
 * switch GPS tracking methods and see the walked trajectory on a map. It is
 * NEVER shipped to other testers or users, so it has no consent screens and
 * no shipping polish, and its data stays on our own devices.
 *
 * Ground rule: flag off = today's app, unchanged. Every test-mode code path
 * checks `isTestMode()` (or the store) first, and the default is off.
 *
 * Settings live in localStorage under `pharos.testMode` and `pharos.test.*`.
 * A missing or unrecognized stored value reads as the default, so a bad
 * value can never switch test mode on or pick an unknown strategy.
 */

import { writable, type Readable } from "svelte/store";

export const TEST_MODE_KEY = "pharos.testMode";
export const TEST_STRATEGY_KEY = "pharos.test.strategy";
export const TEST_SHADOW_KEY = "pharos.test.shadow";
export const TEST_AVG_N_KEY = "pharos.test.avgN";
export const TEST_MOTION_KEY = "pharos.test.motion";
export const TEST_CARRY_KEY = "pharos.test.carry";

/** GPS strategy ids (implemented in Phase 2, lib/gpsStrategy.ts). */
export const STRATEGY_IDS = [
  "raw",
  "snap-blend",
  "snap-hard",
  "avg-n",
  "wavg",
  "kalman-cv",
  "along-1d",
] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];

/** `snap-blend` is today's effectiveUserPos, so it's the default. */
export const DEFAULT_STRATEGY: StrategyId = "snap-blend";
export const DEFAULT_SHADOW = true;
export const AVG_N_CHOICES = [3, 5, 8] as const;
export type AvgN = (typeof AVG_N_CHOICES)[number];
// 3, not 5: CP3 (2026-12-13) measured the window's lag at ~(N-1)/2 fixes;
// N=5 ran 8 ft behind the walker and was worse than raw GPS.
export const DEFAULT_AVG_N: AvgN = 3;
export const DEFAULT_MOTION = false;
export const CARRY_POSITIONS = ["hand", "pocket", "lanyard"] as const;
export type CarryPosition = (typeof CARRY_POSITIONS)[number];
export const DEFAULT_CARRY: CarryPosition = "hand";

/** Minimal storage interface (localStorage; injectable for tests). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): KeyValueStore | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null; // e.g. storage blocked
  }
}

let kv: KeyValueStore | null = defaultStore();

/** Tests only: swap the backing store. Re-reads the flag into the store. */
export function setTestModeStorage(s: KeyValueStore | null): void {
  kv = s;
  flag.set(isTestMode());
}

function get(key: string): string | null {
  try {
    return kv?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function put(key: string, value: string): void {
  try {
    kv?.setItem(key, value);
  } catch {
    // Storage full or blocked: the setting just doesn't persist.
  }
}

function oneOf<T extends string | number>(raw: string | null, choices: readonly T[], dflt: T): T {
  if (raw == null) return dflt;
  const hit = choices.find((c) => String(c) === raw);
  return hit ?? dflt;
}

function bool(raw: string | null, dflt: boolean): boolean {
  if (raw === "1") return true;
  if (raw === "0") return false;
  return dflt;
}

// --- The flag ---

/** True only when the stored value is exactly "1". */
export function isTestMode(): boolean {
  return get(TEST_MODE_KEY) === "1";
}

const flag = writable<boolean>(isTestMode());

/** Reactive view of the flag (read-only; change it with setTestMode). */
export const testModeStore: Readable<boolean> = { subscribe: flag.subscribe };

export function setTestMode(on: boolean): void {
  put(TEST_MODE_KEY, on ? "1" : "0");
  flag.set(on);
}

// --- Settings ---

export function getStrategy(): StrategyId {
  return oneOf(get(TEST_STRATEGY_KEY), STRATEGY_IDS, DEFAULT_STRATEGY);
}
export function setStrategy(id: StrategyId): void {
  put(TEST_STRATEGY_KEY, oneOf(id, STRATEGY_IDS, DEFAULT_STRATEGY));
}

export function getShadow(): boolean {
  return bool(get(TEST_SHADOW_KEY), DEFAULT_SHADOW);
}
export function setShadow(on: boolean): void {
  put(TEST_SHADOW_KEY, on ? "1" : "0");
}

export function getAvgN(): AvgN {
  return oneOf(get(TEST_AVG_N_KEY), AVG_N_CHOICES, DEFAULT_AVG_N);
}
export function setAvgN(n: AvgN): void {
  put(TEST_AVG_N_KEY, String(oneOf(String(n), AVG_N_CHOICES, DEFAULT_AVG_N)));
}

export function getMotion(): boolean {
  return bool(get(TEST_MOTION_KEY), DEFAULT_MOTION);
}
export function setMotion(on: boolean): void {
  put(TEST_MOTION_KEY, on ? "1" : "0");
}

export function getCarry(): CarryPosition {
  return oneOf(get(TEST_CARRY_KEY), CARRY_POSITIONS, DEFAULT_CARRY);
}
export function setCarry(c: CarryPosition): void {
  put(TEST_CARRY_KEY, oneOf(c, CARRY_POSITIONS, DEFAULT_CARRY));
}

/** Every test setting, for the session `meta` record. */
export interface TestSettings {
  strategy: StrategyId;
  shadow: boolean;
  avgN: AvgN;
  motion: boolean;
  carry: CarryPosition;
}

export function getTestSettings(): TestSettings {
  return {
    strategy: getStrategy(),
    shadow: getShadow(),
    avgN: getAvgN(),
    motion: getMotion(),
    carry: getCarry(),
  };
}
