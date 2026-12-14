/**
 * Simulator driver: lets a script on the Mac drive the app running in the
 * Xcode iOS Simulator, with no one clicking.
 *
 * Why: every test-mode checkpoint (plan.md) is tested in the Simulator only.
 * To make those runs scripted and repeatable, the walk script
 * (tools/regression/sim_walk.sh) writes Documents/simtest/command.json
 * (`{id, action, params}`) and posts a Darwin notification
 * (`simctl spawn <device> notifyutil -p org.pharos.simtest.command`). The
 * native side (AppDelegate.swift SimTestBridge, DEBUG builds only) turns it
 * into a `pharos-simtest` DOM event, and this module maps the event to the
 * same app functions a person would trigger with the buttons. (A
 * `pharos://` link opened by simctl would make iOS ask "Open in Pharos?",
 * which a script cannot answer -- hence the notification.)
 *
 * Two locks keep it out of normal use, and both are required:
 *   - Swift: the link handler is compiled only in `#if DEBUG`;
 *   - JS: this module is only loaded (dynamic import) behind the build-time
 *     constant `__SIMTEST__`, which vite.config.ts sets to `true` only when
 *     the web bundle is built with VITE_SIMTEST=1. Otherwise the branch is
 *     dead code and the bundler drops it, so a normal build contains no
 *     listener and none of this module.
 *
 * Files (all under the app's Documents/simtest/, readable from the Mac via
 * `simctl get_app_container ... data`):
 *   - cues.jsonl     every announced message {t, text} (the regression record)
 *   - actions.jsonl  every action handled {t, id, action, ok, msg}
 *   - command.json   the latest command, written by the script
 *   - state.json     written by `dump-state`
 *   - ready.json     written once the listener is installed
 *   - <trip>.json    trips the script copies in for `load-trip`
 *
 * Phase 1 actions (CP1): `test-mode?on=1|0`, `native-log-start?dir=&motion=`
 * and `native-log-stop` drive the native raw logger directly (before the JS
 * session recorder exists); `native-log-stop` writes its counters to
 * native-log.json. `inject-batch?n=` is handled natively (SimTestBridge
 * calls the plugin); here it is only acknowledged. `dump-state` adds the
 * native logger's live counters (`nativeLog`).
 *
 * `share-session?present=1|0` runs Share test log for the last ended
 * session (T1.10) and writes the result (zip path, size, files) to
 * share.json; present=0 builds the zip without opening the share sheet.
 *
 * `plan-preset?name=` / `plan-nl?text=` plan a trip the way the Plan
 * screen's buttons do (T1.9 planning capture; Plan must be open).
 *
 * `strategy?id=`, `shadow?on=1|0`, `avgn?n=3|5|8` set the GPS strategy
 * settings (T2.2/T2.4): live through Navigate when it is open (a mid-walk
 * switch logs strategy_change), otherwise only saved for the next walk.
 *
 * Test logs (T3.3, CP6): `open-logs`, `open-session?sid=`, `layer?id=&on=`,
 * `scrub?t=` (0..1 = fraction of the walk, else ms epoch), `delete-session?sid=`
 * (shows the in-app confirm), `confirm`, `cancel`; `map?on=&follow=` shows
 * the live map in Navigate. dump-state adds `logs` (view, sid, openMs, cursor,
 * layers, pending confirm).
 * Guide screenshots: `scroll?to=<text>[&block=]` brings the first heading,
 * label or button starting with that text into view.
 *
 * `mark-corner` / `undo-mark` press the Mark corner / Undo mark buttons
 * (T1.8; ok:false when no session records or the undo window is over).
 *
 * `session-start` / `session-end?reason=` run a real TestSession
 * (lib/testLog.ts, T1.5) on the last trip loaded with `load-trip`, with the
 * real filesystem and native logger; `session-end` writes the result to
 * session.json. (From T1.6 on, Navigate starts sessions itself.)
 */

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";

import { liveAnnouncement } from "./a11y";
import {
  safeStartTestLog,
  safeStopTestLog,
  safeTestLogStatus,
} from "./backgroundLocation";
import type { Trip } from "./storage";
import {
  AVG_N_CHOICES,
  isTestMode,
  setAvgN as setAvgNPref,
  setShadow as setShadowPref,
  setStrategy as setStrategyPref,
  setTestMode,
  STRATEGY_IDS,
} from "./testMode";

/** The DOM event the native side dispatches on `window`. */
export const SIMTEST_EVENT = "pharos-simtest";

/** Folder under Documents that the driver reads and writes. */
export const SIMTEST_DIR = "simtest";

/** App functions the driver can call. Components register what they own. */
export interface SimHooks {
  /** App.svelte: make `t` the current trip and open Navigate. */
  loadTrip?: (t: Trip) => void | Promise<void>;
  /** Navigate.svelte: the Start / Stop buttons. */
  start?: () => void | Promise<void>;
  stop?: () => void | Promise<void>;
  /** Navigate.svelte: Mark corner / Undo mark (false = nothing to do). */
  markCorner?: () => boolean;
  undoMark?: () => boolean;
  /** Navigate.svelte: Share test log for the last ended session (T1.10);
   *  null = nothing to share or the export failed. */
  shareSession?: (present: boolean) => Promise<unknown>;
  /** Navigate.svelte: GPS strategy settings (T2.2 / T2.4); also persisted. */
  setStrategy?: (id: string) => void;
  setShadow?: (on: boolean) => void;
  setAvgN?: (n: number) => void;
  /** App.svelte / TestLogs.svelte: the Test logs screen (T3.3, CP6). */
  openLogs?: () => boolean;
  openSession?: (sid: string) => Promise<number>;
  layer?: (id: string, on: boolean) => boolean;
  scrub?: (t: number) => number;
  deleteSession?: (sid: string) => boolean;
  confirm?: () => Promise<boolean>;
  cancel?: () => boolean;
  logsState?: () => Record<string, unknown>;
  /** Navigate.svelte: Show map / Follow me (T3.2). */
  setMap?: (on: boolean, follow: boolean | null) => void;
  /** Plan.svelte: plan from a preset / an utterance; returns what happened
   *  ("planned", "clarify: ...", "failed: ..."). */
  planPreset?: (name: string) => Promise<string>;
  planNl?: (text: string) => Promise<string>;
  /** App.svelte: screen-level state for `dump-state`. */
  appState?: () => Record<string, unknown>;
  /** Navigate.svelte: navigation state for `dump-state`. */
  navState?: () => Record<string, unknown>;
  /** Test flag (installSimTest wires lib/testMode). */
  setTestMode?: (on: boolean) => void;
  testMode?: () => boolean;
  /** Native raw logger (installSimTest wires lib/backgroundLocation). */
  nativeLogStart?: (dir: string, motion: boolean) => Promise<unknown>;
  nativeLogStop?: () => Promise<unknown>;
  nativeLogStatus?: () => Promise<unknown>;
  /** Test session recorder (installSimTest wires lib/testLog). */
  sessionStart?: (trip: Trip) => Promise<string>;
  sessionEnd?: (reason: string) => Promise<unknown>;
}

/** Last trip loaded through `load-trip` (for `session-start`). */
let lastTrip: Trip | null = null;

/** File access, injectable so the dispatcher is unit-testable. */
export interface SimIo {
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  append(path: string, data: string): Promise<void>;
}

export interface SimActionResult {
  ok: boolean;
  msg: string;
}

const hooks: SimHooks = {};

/** Register hooks; returns a function that removes exactly those hooks. */
export function registerSimHooks(h: SimHooks): () => void {
  Object.assign(hooks, h);
  return () => {
    for (const k of Object.keys(h) as (keyof SimHooks)[]) {
      if (hooks[k] === h[k]) delete hooks[k];
    }
  };
}

/** Read-only view of the registered hooks (for tests). */
export function currentSimHooks(): Readonly<SimHooks> {
  return { ...hooks };
}

/** Only file names (no folders, no "..") may be read through `load-trip`. */
export function safeFileName(name: string | undefined): string | null {
  if (!name) return null;
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.includes("..") ? name : null;
}

/** Run one driver action. Never throws: failures come back as ok:false. */
export async function dispatchSimAction(
  action: string,
  params: Record<string, string>,
  h: SimHooks,
  io: SimIo,
): Promise<SimActionResult> {
  try {
    switch (action) {
      case "load-trip": {
        const file = safeFileName(params.file);
        if (!file) return { ok: false, msg: "load-trip needs ?file=<name>.json" };
        if (!h.loadTrip) return { ok: false, msg: "no loadTrip hook" };
        const trip = JSON.parse(await io.read(`${SIMTEST_DIR}/${file}`)) as Trip;
        if (!trip?.route?.coords?.length || !trip?.tune?.result?.beacons?.length) {
          return { ok: false, msg: `${file} is not a trip` };
        }
        lastTrip = trip;
        await h.loadTrip(trip);
        return { ok: true, msg: `loaded ${file}` };
      }
      case "start":
        if (!h.start) return { ok: false, msg: "no start hook (Navigate not open)" };
        await h.start();
        return { ok: true, msg: "started" };
      case "stop":
        if (!h.stop) return { ok: false, msg: "no stop hook (Navigate not open)" };
        await h.stop();
        return { ok: true, msg: "stopped" };
      case "plan-preset":
      case "plan-nl": {
        const preset = action === "plan-preset";
        const arg = preset ? params.name : params.text;
        if (!arg) return { ok: false, msg: `${action} needs ?${preset ? "name" : "text"}=` };
        const fn = preset ? h.planPreset : h.planNl;
        if (!fn) return { ok: false, msg: `no ${preset ? "planPreset" : "planNl"} hook (Plan not open)` };
        const r = await fn(arg);
        return { ok: r === "planned", msg: r };
      }
      case "share-session": {
        if (!h.shareSession) return { ok: false, msg: "no shareSession hook (Navigate not open)" };
        const r = await h.shareSession(params.present !== "0");
        if (!r) return { ok: false, msg: "nothing shared (no ended session, or export failed)" };
        await io.write(`${SIMTEST_DIR}/share.json`, JSON.stringify({ t: Date.now(), ...(r as object) }));
        return { ok: true, msg: "shared" };
      }
      case "strategy": {
        const id = params.id;
        if (!id || !(STRATEGY_IDS as readonly string[]).includes(id)) {
          return { ok: false, msg: `strategy needs ?id= one of ${STRATEGY_IDS.join(", ")}` };
        }
        if (h.setStrategy) h.setStrategy(id);
        else setStrategyPref(id as (typeof STRATEGY_IDS)[number]); // Navigate closed: just persist
        return { ok: true, msg: `strategy ${id}` };
      }
      case "shadow": {
        if (params.on !== "1" && params.on !== "0") return { ok: false, msg: "shadow needs ?on=1|0" };
        if (h.setShadow) h.setShadow(params.on === "1");
        else setShadowPref(params.on === "1");
        return { ok: true, msg: `shadow ${params.on === "1" ? "on" : "off"}` };
      }
      case "avgn": {
        const n = Number(params.n);
        if (!(AVG_N_CHOICES as readonly number[]).includes(n)) return { ok: false, msg: "avgn needs ?n=3|5|8" };
        if (h.setAvgN) h.setAvgN(n);
        else setAvgNPref(n as (typeof AVG_N_CHOICES)[number]);
        return { ok: true, msg: `avg-n ${n}` };
      }
      case "open-logs":
        if (!h.openLogs) return { ok: false, msg: "no openLogs hook" };
        return h.openLogs() ? { ok: true, msg: "logs open" } : { ok: false, msg: "test mode is off" };
      case "open-session": {
        const sid = safeFileName(params.sid);
        if (!sid) return { ok: false, msg: "open-session needs ?sid=" };
        if (!h.openSession) return { ok: false, msg: "no openSession hook (Test logs not open)" };
        const ms = await h.openSession(sid);
        return { ok: true, msg: `opened ${sid} in ${ms} ms` };
      }
      case "layer": {
        if (!params.id || (params.on !== "1" && params.on !== "0")) return { ok: false, msg: "layer needs ?id=&on=1|0" };
        if (!h.layer) return { ok: false, msg: "no layer hook (Test logs not open)" };
        return h.layer(params.id, params.on === "1") ? { ok: true, msg: `layer ${params.id} ${params.on}` } : { ok: false, msg: "no session map" };
      }
      case "scrub": {
        const t = Number(params.t);
        if (!Number.isFinite(t)) return { ok: false, msg: "scrub needs ?t= (0..1 fraction or ms epoch)" };
        if (!h.scrub) return { ok: false, msg: "no scrub hook (Test logs not open)" };
        const i = h.scrub(t);
        return i >= 0 ? { ok: true, msg: `cursor at fix ${i}` } : { ok: false, msg: "no session open" };
      }
      case "delete-session": {
        const sid = safeFileName(params.sid);
        if (!sid) return { ok: false, msg: "delete-session needs ?sid=" };
        if (!h.deleteSession) return { ok: false, msg: "no deleteSession hook (Test logs not open)" };
        return h.deleteSession(sid) ? { ok: true, msg: `confirm shown for ${sid}` } : { ok: false, msg: `no session ${sid}` };
      }
      case "confirm":
        if (!h.confirm) return { ok: false, msg: "no confirm hook" };
        return (await h.confirm()) ? { ok: true, msg: "confirmed" } : { ok: false, msg: "nothing to confirm" };
      case "cancel":
        if (!h.cancel) return { ok: false, msg: "no cancel hook" };
        return h.cancel() ? { ok: true, msg: "cancelled" } : { ok: false, msg: "nothing to cancel" };
      case "map": {
        if (params.on !== "1" && params.on !== "0") return { ok: false, msg: "map needs ?on=1|0[&follow=1|0]" };
        if (!h.setMap) return { ok: false, msg: "no setMap hook (Navigate not open)" };
        h.setMap(params.on === "1", params.follow === "1" ? true : params.follow === "0" ? false : null);
        return { ok: true, msg: `map ${params.on === "1" ? "shown" : "hidden"}` };
      }
      case "scroll": {
        // Screenshots of long screens (guide): bring the first heading,
        // label or button whose text starts with `to` to the top
        // (block=center|end also accepted). Reads the page only.
        const doc = (globalThis as { document?: Document }).document;
        if (!params.to) return { ok: false, msg: "scroll needs ?to=<text>[&block=start|center|end]" };
        if (!doc) return { ok: false, msg: "no document" };
        const el = [...doc.querySelectorAll("h1,h2,h3,h4,label,button,summary,legend")]
          .find((x) => (x.textContent ?? "").trim().startsWith(params.to));
        if (!el) return { ok: false, msg: `nothing starts with "${params.to}"` };
        const block = (["start", "center", "end"].includes(params.block) ? params.block : "start") as ScrollLogicalPosition;
        el.scrollIntoView({ block });
        return { ok: true, msg: `scrolled to "${params.to}"` };
      }
      case "mark-corner":
        if (!h.markCorner) return { ok: false, msg: "no markCorner hook (Navigate not open)" };
        return h.markCorner() ? { ok: true, msg: "marked" } : { ok: false, msg: "no test session recording" };
      case "undo-mark":
        if (!h.undoMark) return { ok: false, msg: "no undoMark hook (Navigate not open)" };
        return h.undoMark() ? { ok: true, msg: "mark undone" } : { ok: false, msg: "no mark to undo" };
      case "test-mode": {
        if (params.on !== "1" && params.on !== "0") return { ok: false, msg: "test-mode needs ?on=1|0" };
        if (!h.setTestMode) return { ok: false, msg: "no setTestMode hook" };
        h.setTestMode(params.on === "1");
        return { ok: true, msg: `test mode ${params.on === "1" ? "on" : "off"}` };
      }
      case "native-log-start": {
        const dir = safeFileName(params.dir);
        if (!dir) return { ok: false, msg: "native-log-start needs ?dir=<name>" };
        if (!h.nativeLogStart) return { ok: false, msg: "no nativeLogStart hook" };
        const r = await h.nativeLogStart(dir, params.motion === "1");
        return r ? { ok: true, msg: `native log ${dir}` } : { ok: false, msg: "native log did not start" };
      }
      case "native-log-stop": {
        if (!h.nativeLogStop) return { ok: false, msg: "no nativeLogStop hook" };
        const r = await h.nativeLogStop();
        if (!r) return { ok: false, msg: "native log stop failed" };
        await io.write(`${SIMTEST_DIR}/native-log.json`, JSON.stringify({ t: Date.now(), ...r }));
        return { ok: true, msg: "native log stopped" };
      }
      case "session-start": {
        if (!lastTrip) return { ok: false, msg: "session-start needs a load-trip first" };
        if (!h.sessionStart) return { ok: false, msg: "no sessionStart hook" };
        const sid = await h.sessionStart(lastTrip);
        return { ok: true, msg: `session ${sid}` };
      }
      case "session-end": {
        if (!h.sessionEnd) return { ok: false, msg: "no sessionEnd hook" };
        const r = await h.sessionEnd(params.reason || "stop");
        if (!r) return { ok: false, msg: "no session running" };
        await io.write(`${SIMTEST_DIR}/session.json`, JSON.stringify(r));
        return { ok: true, msg: "session ended" };
      }
      case "inject-batch":
        // The work happens natively (SimTestBridge -> BackgroundLocation).
        return { ok: true, msg: `inject-batch n=${params.n ?? "5"} (native)` };
      case "dump-state": {
        const state = {
          t: Date.now(),
          app: h.appState ? h.appState() : null,
          nav: h.navState ? h.navState() : null,
          logs: h.logsState ? h.logsState() : null,
          testMode: h.testMode ? h.testMode() : null,
          nativeLog: h.nativeLogStatus ? await h.nativeLogStatus() : null,
        };
        await io.write(`${SIMTEST_DIR}/state.json`, JSON.stringify(state));
        return { ok: true, msg: "state written" };
      }
      default:
        return { ok: false, msg: `unknown action ${action}` };
    }
  } catch (e) {
    return { ok: false, msg: e instanceof Error ? e.message : String(e) };
  }
}

const fsIo: SimIo = {
  async read(path) {
    const r = await Filesystem.readFile({ path, directory: Directory.Documents, encoding: Encoding.UTF8 });
    return typeof r.data === "string" ? r.data : await r.data.text();
  },
  async write(path, data) {
    await Filesystem.writeFile({
      path, data, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true,
    });
  },
  async append(path, data) {
    await Filesystem.appendFile({ path, data, directory: Directory.Documents, encoding: Encoding.UTF8 });
  },
};

/** Serialize file writes so lines never interleave. */
function makeWriter(io: SimIo): (path: string, line: string) => void {
  let chain: Promise<void> = Promise.resolve();
  const created = new Set<string>();
  return (path, line) => {
    chain = chain.then(async () => {
      try {
        if (!created.has(path)) {
          created.add(path);
          await io.write(path, line);
        } else {
          await io.append(path, line);
        }
      } catch {
        // Driver logging must never disturb the app.
      }
    });
  };
}

let installed = false;
let driverSession: import("./testLog").TestSession | null = null;

/** Install the listener and the cue recorder. Call only when __SIMTEST__. */
export function installSimTest(io: SimIo = fsIo): void {
  if (installed) return;
  installed = true;
  const writeLine = makeWriter(io);
  registerSimHooks({
    setTestMode,
    testMode: isTestMode,
    nativeLogStart: (dir, motion) => safeStartTestLog(dir, motion),
    nativeLogStop: safeStopTestLog,
    nativeLogStatus: safeTestLogStatus,
    sessionStart: async (trip) => {
      const { TestSession } = await import("./testLog");
      await driverSession?.end("replaced");
      driverSession = new TestSession();
      return driverSession.start(trip);
    },
    sessionEnd: async (reason) => {
      const s = driverSession;
      driverSession = null;
      return s ? s.end(reason) : null;
    },
  });

  liveAnnouncement.subscribe((text) => {
    if (text) writeLine(`${SIMTEST_DIR}/cues.jsonl`, JSON.stringify({ t: Date.now(), text }) + "\n");
  });

  window.addEventListener(SIMTEST_EVENT, (e) => {
    const detail = (e as CustomEvent<{ id?: string; action?: string; params?: Record<string, string> }>)
      .detail ?? {};
    const id = String(detail.id ?? "");
    const action = String(detail.action ?? "");
    const params = detail.params ?? {};
    void dispatchSimAction(action, params, hooks, io).then((r) => {
      writeLine(
        `${SIMTEST_DIR}/actions.jsonl`,
        JSON.stringify({ t: Date.now(), id, action, ok: r.ok, msg: r.msg }) + "\n",
      );
    });
  });

  writeLine(`${SIMTEST_DIR}/ready.json`, JSON.stringify({ t: Date.now() }));
}
