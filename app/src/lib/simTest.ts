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
 */

import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";

import { liveAnnouncement } from "./a11y";
import type { Trip } from "./storage";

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
  /** App.svelte: screen-level state for `dump-state`. */
  appState?: () => Record<string, unknown>;
  /** Navigate.svelte: navigation state for `dump-state`. */
  navState?: () => Record<string, unknown>;
}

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
      case "dump-state": {
        const state = {
          t: Date.now(),
          app: h.appState ? h.appState() : null,
          nav: h.navState ? h.navState() : null,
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

/** Install the listener and the cue recorder. Call only when __SIMTEST__. */
export function installSimTest(io: SimIo = fsIo): void {
  if (installed) return;
  installed = true;
  const writeLine = makeWriter(io);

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
