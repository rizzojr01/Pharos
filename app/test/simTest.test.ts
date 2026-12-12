import { describe, expect, it, vi } from "vitest";

import {
  currentSimHooks,
  dispatchSimAction,
  registerSimHooks,
  safeFileName,
  type SimHooks,
  type SimIo,
} from "../src/lib/simTest";
import type { Trip } from "../src/lib/storage";

function memIo(files: Record<string, string> = {}): SimIo & { files: Record<string, string> } {
  return {
    files,
    async read(path) {
      if (!(path in files)) throw new Error(`missing ${path}`);
      return files[path];
    },
    async write(path, data) { files[path] = data; },
    async append(path, data) { files[path] = (files[path] ?? "") + data; },
  };
}

const TRIP = {
  route: { coords: [[-73.97, 40.65], [-73.96, 40.66]] },
  tune: { result: { beacons: [[-73.97, 40.65], [-73.96, 40.66]] } },
} as unknown as Trip;

describe("safeFileName", () => {
  it("accepts plain file names", () => {
    expect(safeFileName("reference_trip.json")).toBe("reference_trip.json");
    expect(safeFileName("a-b.c_1.json")).toBe("a-b.c_1.json");
  });
  it("rejects paths, traversal and empty names", () => {
    for (const bad of ["../x.json", "a/b.json", "", undefined, "x..json", "a b.json", "/etc/passwd"]) {
      expect(safeFileName(bad)).toBeNull();
    }
  });
});

describe("dispatchSimAction", () => {
  it("load-trip reads the file from simtest/ and hands the parsed trip to the hook", async () => {
    const io = memIo({ "simtest/t.json": JSON.stringify(TRIP) });
    const loadTrip = vi.fn();
    const r = await dispatchSimAction("load-trip", { file: "t.json" }, { loadTrip }, io);
    expect(r).toEqual({ ok: true, msg: "loaded t.json" });
    expect(loadTrip).toHaveBeenCalledTimes(1);
    expect(loadTrip.mock.calls[0][0]).toEqual(TRIP);
  });

  it("load-trip refuses a bad name, a missing hook, a missing file and a non-trip", async () => {
    const io = memIo({ "simtest/x.json": JSON.stringify({ hello: 1 }) });
    const loadTrip = vi.fn();
    expect((await dispatchSimAction("load-trip", { file: "../x.json" }, { loadTrip }, io)).ok).toBe(false);
    expect((await dispatchSimAction("load-trip", {}, { loadTrip }, io)).ok).toBe(false);
    expect((await dispatchSimAction("load-trip", { file: "x.json" }, {}, io)).ok).toBe(false);
    expect((await dispatchSimAction("load-trip", { file: "nope.json" }, { loadTrip }, io)).ok).toBe(false);
    const notTrip = await dispatchSimAction("load-trip", { file: "x.json" }, { loadTrip }, io);
    expect(notTrip).toEqual({ ok: false, msg: "x.json is not a trip" });
    expect(loadTrip).not.toHaveBeenCalled();
  });

  it("start and stop call their hooks, and fail cleanly without them", async () => {
    const io = memIo();
    const h: SimHooks = { start: vi.fn(), stop: vi.fn() };
    expect(await dispatchSimAction("start", {}, h, io)).toEqual({ ok: true, msg: "started" });
    expect(await dispatchSimAction("stop", {}, h, io)).toEqual({ ok: true, msg: "stopped" });
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect((await dispatchSimAction("start", {}, {}, io)).ok).toBe(false);
    expect((await dispatchSimAction("stop", {}, {}, io)).ok).toBe(false);
  });

  it("dump-state writes app and nav state to simtest/state.json", async () => {
    const io = memIo();
    const r = await dispatchSimAction("dump-state", {}, {
      appState: () => ({ screen: "navigate" }),
      navState: () => ({ running: true, beaconIdx: 3 }),
    }, io);
    expect(r.ok).toBe(true);
    const state = JSON.parse(io.files["simtest/state.json"]);
    expect(state.app).toEqual({ screen: "navigate" });
    expect(state.nav).toEqual({ running: true, beaconIdx: 3 });
    expect(typeof state.t).toBe("number");
  });

  it("dump-state still writes when no component is registered", async () => {
    const io = memIo();
    await dispatchSimAction("dump-state", {}, {}, io);
    const state = JSON.parse(io.files["simtest/state.json"]);
    expect(state.app).toBeNull();
    expect(state.nav).toBeNull();
  });

  it("reports unknown actions and hook errors instead of throwing", async () => {
    const io = memIo();
    expect(await dispatchSimAction("fly", {}, {}, io)).toEqual({ ok: false, msg: "unknown action fly" });
    const r = await dispatchSimAction("start", {}, { start: () => { throw new Error("boom"); } }, io);
    expect(r).toEqual({ ok: false, msg: "boom" });
  });
});

describe("registerSimHooks", () => {
  it("unregister removes only the hooks it registered", () => {
    const a = vi.fn();
    const b = vi.fn();
    const loadTrip = vi.fn();
    const offApp = registerSimHooks({ loadTrip });
    const offA = registerSimHooks({ start: a });
    const offB = registerSimHooks({ start: b });
    expect(currentSimHooks().start).toBe(b);
    // A stale component's cleanup must not remove the newer registration.
    offA();
    expect(currentSimHooks().start).toBe(b);
    offB();
    expect(currentSimHooks().start).toBeUndefined();
    expect(currentSimHooks().loadTrip).toBe(loadTrip);
    offApp();
    expect(currentSimHooks().loadTrip).toBeUndefined();
  });
});
