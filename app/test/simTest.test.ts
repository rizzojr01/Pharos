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

describe("Phase 1 driver actions (CP1)", () => {
  it("test-mode toggles through the hook and validates on=", async () => {
    const set = vi.fn();
    const h: SimHooks = { setTestMode: set };
    expect((await dispatchSimAction("test-mode", { on: "1" }, h, memIo())).ok).toBe(true);
    expect((await dispatchSimAction("test-mode", { on: "0" }, h, memIo())).ok).toBe(true);
    expect(set.mock.calls).toEqual([[true], [false]]);
    expect((await dispatchSimAction("test-mode", { on: "yes" }, h, memIo())).ok).toBe(false);
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("native-log-start passes a safe dir and the motion flag", async () => {
    const start = vi.fn(async () => ({ dir: "cp1", motion: false }));
    const h: SimHooks = { nativeLogStart: start };
    expect((await dispatchSimAction("native-log-start", { dir: "cp1", motion: "1" }, h, memIo())).ok).toBe(true);
    expect(start).toHaveBeenCalledWith("cp1", true);
    expect((await dispatchSimAction("native-log-start", { dir: "../x" }, h, memIo())).ok).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
    const failing: SimHooks = { nativeLogStart: async () => null };
    expect((await dispatchSimAction("native-log-start", { dir: "cp1" }, failing, memIo())).ok).toBe(false);
  });

  it("native-log-stop writes the counters to native-log.json", async () => {
    const io = memIo();
    const h: SimHooks = { nativeLogStop: async () => ({ open: false, fixes: 12, received: 12 }) };
    expect((await dispatchSimAction("native-log-stop", {}, h, io)).ok).toBe(true);
    const out = JSON.parse(io.files["simtest/native-log.json"]);
    expect(out).toMatchObject({ open: false, fixes: 12, received: 12 });
  });

  it("inject-batch is acknowledged (native does the work)", async () => {
    expect(await dispatchSimAction("inject-batch", { n: "5" }, {}, memIo())).toEqual({
      ok: true, msg: "inject-batch n=5 (native)",
    });
  });

  it("dump-state includes the test flag and native log counters", async () => {
    const io = memIo();
    const h: SimHooks = {
      testMode: () => true,
      nativeLogStatus: async () => ({ open: true, received: 3, fixes: 3 }),
    };
    await dispatchSimAction("dump-state", {}, h, io);
    const s = JSON.parse(io.files["simtest/state.json"]);
    expect(s.testMode).toBe(true);
    expect(s.nativeLog).toEqual({ open: true, received: 3, fixes: 3 });
  });
});

describe("session-start / session-end", () => {
  it("needs a loaded trip, then runs the hooks", async () => {
    const io = memIo({ "simtest/t.json": JSON.stringify(TRIP) });
    const start = vi.fn(async () => "2026-12-14_1030_walk");
    const end = vi.fn(async () => ({ sid: "2026-12-14_1030_walk", reason: "stop" }));
    const h: SimHooks = { loadTrip: async () => {}, sessionStart: start, sessionEnd: end };
    await dispatchSimAction("load-trip", { file: "t.json" }, h, io);
    expect(await dispatchSimAction("session-start", {}, h, io)).toEqual({ ok: true, msg: "session 2026-12-14_1030_walk" });
    expect(start).toHaveBeenCalledWith(TRIP);
    expect((await dispatchSimAction("session-end", { reason: "arrived" }, h, io)).ok).toBe(true);
    expect(end).toHaveBeenCalledWith("arrived");
    expect(JSON.parse(io.files["simtest/session.json"]).reason).toBe("stop");
    const none: SimHooks = { sessionEnd: async () => null };
    expect((await dispatchSimAction("session-end", {}, none, io)).ok).toBe(false);
  });
});

describe("mark-corner / undo-mark (T1.8)", () => {
  it("press the hooks and report when there is nothing to do", async () => {
    const io = memIo();
    let marks = 0;
    const h = { markCorner: () => (++marks, true), undoMark: () => false };
    expect(await dispatchSimAction("mark-corner", {}, h, io)).toEqual({ ok: true, msg: "marked" });
    expect(marks).toBe(1);
    expect((await dispatchSimAction("undo-mark", {}, h, io)).ok).toBe(false);
    expect((await dispatchSimAction("mark-corner", {}, { markCorner: () => false }, io)).ok).toBe(false);
    expect((await dispatchSimAction("undo-mark", {}, {}, io)).msg).toMatch(/no undoMark hook/);
  });
});

describe("plan-preset / plan-nl (T1.9)", () => {
  it("call the Plan hooks and report ok only when a trip was planned", async () => {
    const io = memIo();
    const calls: string[] = [];
    const h = {
      planPreset: async (n: string) => (calls.push(`p:${n}`), "planned"),
      planNl: async (t: string) => (calls.push(`n:${t}`), "clarify: which park?"),
    };
    expect(await dispatchSimAction("plan-preset", { name: "Route 12" }, h, io)).toEqual({ ok: true, msg: "planned" });
    expect(await dispatchSimAction("plan-nl", { text: "loop" }, h, io)).toEqual({ ok: false, msg: "clarify: which park?" });
    expect(calls).toEqual(["p:Route 12", "n:loop"]);
    expect((await dispatchSimAction("plan-nl", {}, h, io)).msg).toMatch(/needs \?text=/);
    expect((await dispatchSimAction("plan-preset", { name: "x" }, {}, io)).msg).toMatch(/no planPreset hook/);
  });
});

describe("share-session (T1.10)", () => {
  it("passes present through and writes the result to share.json", async () => {
    const io = memIo();
    const seen: boolean[] = [];
    const h = { shareSession: async (p: boolean) => (seen.push(p), { zip: "/tmp/x.zip", bytes: 9, files: ["gps.jsonl"] }) };
    expect(await dispatchSimAction("share-session", { present: "0" }, h, io)).toEqual({ ok: true, msg: "shared" });
    expect(await dispatchSimAction("share-session", {}, h, io)).toEqual({ ok: true, msg: "shared" });
    expect(seen).toEqual([false, true]);
    expect(JSON.parse(io.files["simtest/share.json"])).toMatchObject({ zip: "/tmp/x.zip", bytes: 9 });
    expect((await dispatchSimAction("share-session", {}, { shareSession: async () => null }, io)).ok).toBe(false);
  });
});

describe("strategy / shadow / avgn (T2.2)", () => {
  it("validate and pass through to Navigate", async () => {
    const io = memIo();
    const seen: unknown[] = [];
    const h = { setStrategy: (id: string) => seen.push(id), setShadow: (on: boolean) => seen.push(on), setAvgN: (n: number) => seen.push(n) };
    expect((await dispatchSimAction("strategy", { id: "kalman-cv" }, h, io)).ok).toBe(true);
    expect((await dispatchSimAction("shadow", { on: "0" }, h, io)).ok).toBe(true);
    expect((await dispatchSimAction("avgn", { n: "8" }, h, io)).ok).toBe(true);
    expect(seen).toEqual(["kalman-cv", false, 8]);
    expect((await dispatchSimAction("strategy", { id: "teleport" }, h, io)).ok).toBe(false);
    expect((await dispatchSimAction("avgn", { n: "4" }, h, io)).ok).toBe(false);
    expect((await dispatchSimAction("shadow", { on: "yes" }, h, io)).ok).toBe(false);
  });
});

describe("Test logs actions (T3.3)", () => {
  it("open-logs, open-session, layer, scrub, delete + confirm/cancel, map", async () => {
    const io = memIo();
    const calls: string[] = [];
    let pending = false;
    const h = {
      openLogs: () => (calls.push("logs"), true),
      openSession: async (sid: string) => (calls.push(`open:${sid}`), 812),
      layer: (id: string, on: boolean) => (calls.push(`layer:${id}:${on}`), true),
      scrub: (t: number) => (calls.push(`scrub:${t}`), 42),
      deleteSession: (sid: string) => ((pending = true), calls.push(`del:${sid}`), true),
      confirm: async () => { const p = pending; pending = false; return p; },
      cancel: () => false,
      setMap: (on: boolean, f: boolean | null) => calls.push(`map:${on}:${f}`),
      logsState: () => ({ view: "list" }),
    };
    expect((await dispatchSimAction("open-logs", {}, h, io)).ok).toBe(true);
    expect(await dispatchSimAction("open-session", { sid: "2026-12-13_1649_x" }, h, io)).toEqual({ ok: true, msg: "opened 2026-12-13_1649_x in 812 ms" });
    expect((await dispatchSimAction("open-session", { sid: "../etc" }, h, io)).ok).toBe(false);
    expect((await dispatchSimAction("layer", { id: "track:raw", on: "0" }, h, io)).ok).toBe(true);
    expect((await dispatchSimAction("scrub", { t: "0.5" }, h, io)).msg).toBe("cursor at fix 42");
    expect((await dispatchSimAction("delete-session", { sid: "s1" }, h, io)).ok).toBe(true);
    expect((await dispatchSimAction("confirm", {}, h, io)).ok).toBe(true);
    expect((await dispatchSimAction("confirm", {}, h, io)).ok).toBe(false); // nothing pending now
    expect((await dispatchSimAction("cancel", {}, h, io)).ok).toBe(false);
    expect((await dispatchSimAction("map", { on: "1", follow: "1" }, h, io)).ok).toBe(true);
    await dispatchSimAction("dump-state", {}, h, io);
    expect(JSON.parse(io.files["simtest/state.json"]).logs).toEqual({ view: "list" });
    expect(calls).toEqual(["logs", "open:2026-12-13_1649_x", "layer:track:raw:false", "scrub:0.5", "del:s1", "map:true:true"]);
  });
});
