# Test mode — task plan

**Status:** CP7 passed (2026-12-13): Phases 1–4 done (all Simulator checkpoints). Next: Phase 5, field validation on a phone.
**Guide (2026-12-14):** how to use test mode and what a walk produces, with a simulated sample
walk: https://claude.ai/artifact/BDNeZEySU4D66b7LeKWGB1 (sources and the sample session in
`docs/test-mode-guide/`). Fixed while making it: Test logs stats and exports now follow
re-routes (they measured everything against the planned route), and the replay follows
navigation past a missed beacon.
**Before shipping the clean app (not test mode):** measure a Release build's physical
memory footprint during backgrounded navigation (see checkpoints.md CP6).
**Testing:** every checkpoint is tested in the **Xcode iOS Simulator** on the Mac,
never on a physical iPhone. See "Testing strategy" below.
**Purpose:** a personal field-testing tool for Shubham. It records every GPS fix and
every value the app derives from it, lets you switch GPS tracking methods, and shows
the walked trajectory on a map, so we can find where tracking goes wrong and compare
fixes on the same walk.
**Not shipped:** never given to other testers or users, so it needs no consent
screens and no shipping polish.
**Supervisor-facing data spec:** https://claude.ai/artifact/UrLDHAgrXDzjwfv3XQLL3u

---

## Ground rules (apply to every task)

1. **Flag off = today's app, unchanged.** No logging, no extra work per fix, no UI
   changes. Every new code path checks the `test` flag.
2. **Log everything locally; servers are fine.** The app may keep using (and should
   prefer) Ari's Fly servers (`pharos-nl`, `pharos-osrm`, `pharos-overpass`) and the
   public ones. But only Ari can read data on his servers, so in test mode every
   request the app sends and every response it gets is also saved on our own
   devices (T1.9), and nothing we need lives only on a server. Test logs themselves
   stay on our devices and accounts. Upstream repo `arikanev/Pharos` is Ari's; our
   fork is `rizzojr01/Pharos`. (Corrected 2026-12-13: an earlier version said
   nothing may go to Ari's servers.)
3. **Never miss a GPS fix.** Raw fixes are written in the native iOS layer, before
   any app logic.
4. **Project conventions:** coordinates `[lon, lat]`, distances in feet. Pure,
   unit-tested functions in `lib/` with exported constants. Long "why" doc comment at
   the top of every new module. A `safe*Available()` probe for each native feature.
   `beacon.ts` is untouched (parity with `beacon_placement.py`).
5. **Off-route safety stays on raw GPS.** A smoothing method must never hide a real
   wander (see the comment at `Navigate.svelte` ~L1799).

---

## Checkpoints: stop, test, then move on

There are eight checkpoints (CP0–CP7). At each one, stop building and test the app
thoroughly. Move on only when every pass criterion is met. Each checkpoint is
placed right after the riskiest piece of work, so a problem is caught before
anything is built on top of it.

**At every checkpoint:**
1. `npm test` and `npm run check` are clean, and `parity.test.ts` is green.
2. **Flag-off regression**, with test mode **off**:
   - the browser regression walk (`tools/regression`) must be IDENTICAL to
     `baseline_cp0.json`;
   - the Simulator reference walk must match `baseline_sim_cp0/` per
     `compare_sim.mjs`;
   - no files may be written to `PharosTestLogs/`.
3. Commit, tag `test-mode-cpN`, and push to `origin/shubham/test-mode`, so there's
   a known-good point to return to.
4. Write a short note in `checkpoints.md` (repo root): the date, what was tested,
   the results and any open issues.
5. **If a criterion fails:** fix it before continuing. If the fix is a design
   change, update this plan first.

| CP | After | Main risk it catches | Where tested |
|---|---|---|---|
| CP0 | Phase 0 | Plugin/config changes broke the build or the app | Simulator + browser regression walk |
| CP1 | T1.3–T1.4 native logger | Dropped fixes, background gaps, CPU cost | Simulator: GPS playback, background, force-quit, injected batches |
| CP2 | End of Phase 1 | Incomplete or corrupt logs; flag off not truly off | Simulator: scripted walks with detour and corner taps |
| CP3 | T2.1 strategies (before they drive navigation) | A method that misbehaves on recorded fixes | Offline (Mac), on CP2 Simulator recordings + arrival_sim noise model |
| CP4 | T2.2 + T2.4 pipeline + dropdown | Navigation or off-route safety broken by a method | Simulator: one scripted walk per method, detour, doubling back |
| CP5 | End of Phase 2 | Shadow mode too slow or too CPU-hungry | Simulator: long scripted walk, CPU and memory sampled on the Mac |
| CP6 | End of Phase 3 | Map slow or crashing on long sessions; wrong stats | Simulator + Mac |
| CP7 | End of Phase 4 | Exports or replay disagree with the in-app numbers | Mac |

## Testing strategy: Xcode Simulator only

All checkpoint testing runs in the Xcode iOS Simulator ("Pharos iPhone 17 Pro
(iOS 26.4)", see `.claude/docs/ios-build.md`). The app is never installed on a
physical iPhone for checkpoints. Everything is scripted from the Mac, so each
checkpoint can be re-run exactly.

**How a Simulator test walk works (`tools/regression/sim_walk.sh`, task T0.4):**
1. Build, install and launch the app on the Simulator; grant location
   (`simctl privacy grant location-always`) and motion permissions.
2. Drive the app with the debug-only Simulator driver (task T0.3): the script
   writes a command file into the app's folder and pings the app with a Darwin
   notification. The driver can:
   load the reference trip, toggle test mode, start/stop navigation, mark a
   corner, pick a GPS method, inject a batch of fixes.
3. Play GPS with `simctl location start --speed=1.4 --interval=1 <waypoints>`,
   using the noisy waypoints from `tools/regression/make_track.mjs`.
4. Background / foreground with `simctl launch <device> com.apple.Preferences`
   and `simctl launch <device> org.pharos.app`; force-quit with
   `simctl terminate`.
5. Read the session files straight from the Mac:
   `simctl get_app_container <device> org.pharos.app data` →
   `Documents/PharosTestLogs/`. No AirDrop or cable needed.
6. Measure cost: sample `%CPU` and memory of the app process and its WebKit
   WebContent process with `ps` once per second during the walk. In test mode,
   each `fix` record also stores its own processing time (`procMs`).
7. Screenshots with `simctl io <device> screenshot` for visual checks (map, UI).

The **browser regression walk** (`tools/regression`, recorded at CP0) also runs
at every checkpoint: same trip, same track, exact cue comparison.

**Testing between checkpoints (decided 2026-12-13).** The full gate (every
scenario, flag-off in browser and Simulator, tag, notes) runs only at
checkpoints. Between them, each task runs the tests that match what it changed:
| What changed | Run | Time |
|---|---|---|
| Any task | `npm test` + `npm run check` | ~15 s |
| A pure module with nothing wired in yet | only the line above | — |
| Navigate.svelte or the navigation path | + one browser walk (`npm run regression`, add `-- --test-mode` when test-mode code changed) | ~15 s each |
| Swift / native code | + one Simulator run exercising the new code, short (`--duration 150`) unless it touches arrival | 3–8 min |
| Checkpoint | everything in "At every checkpoint" plus the CP's scenarios | 30–60 min |
The flag-off Simulator walk runs only at checkpoints and after Swift changes:
the browser walk already covers the shared navigation logic exactly.

**What the Simulator cannot test** (recorded as "not verified on hardware" in
`checkpoints.md`; the code paths are covered by unit tests only):
| Not available in the Simulator | Effect on the plan |
|---|---|
| Compass / magnetometer | `heading.jsonl` stays empty; heading comes only from GPS course |
| Step counter (CMPedometer) | `step` records absent; steps fusion inactive |
| Motion sensors (CMDeviceMotion) | `motion.csv` not produced; the 50 Hz writer is unit-tested only |
| Real GPS error, cold starts, real 1 Hz cadence | GPS is simulated waypoints with our seeded noise |
| Battery drain and heat | Replaced by CPU and memory measurements |
| Screen lock | Replaced by sending the app to the background |
| iOS delivering several fixes at once | Simulated with the `inject-batch` driver command |
| AirDrop / Google Drive share targets | Share sheet checked to open; files read from the app container |

Field data collection in Prospect Park (Phase 5) is not a checkpoint. It needs
the app on a phone and happens only if and when that's possible.

---

## Data layout (the target every task writes to)

```
iPhone: Files → On My iPhone → Pharos → PharosTestLogs/
(Simulator: $(xcrun simctl get_app_container <device> org.pharos.app data)/Documents/PharosTestLogs/)
  _plans/<tripId>.json                     raw server responses captured at plan time
  2026-12-14_1030_prospect-park-loop/      one folder per walk ("session")
    gps.jsonl        native: every CLLocation, all fields        ~1.3 MB/h
    heading.jsonl    native: every CLHeading                     ~1–5 MB/h
    motion.csv       native, optional: CMDeviceMotion @ 50 Hz    ~20 MB/h
    analysis.jsonl   JS: meta, per-fix analysis, events,
                     truth taps, steps, end summary              ~4.5 MB/h
    summary.json     end-of-walk stats (fix count, gaps, ...)
    export/          GeoJSON / GPX made on demand
```
- Stored in the app's **Documents** folder, not IndexedDB. It shows in the Files app
  and in Finder over USB, is included in iPhone backups, and iOS never purges it.
  Nothing deletes it automatically; only the tester or uninstalling the app removes it.
- Size: about 1.5 KB/s, about 10 MB/h, about 30 MB/h with motion. About 5 MB per
  30-minute walk (15 MB with motion).
- Files are joined on `t` (fix timestamp, ms epoch). Each session has one id,
  `sid` = the folder name.

### Record schemas
**gps.jsonl** (native, one line per `CLLocation`; every location in each delivery):
```json
{"seq":812,"t":1765708200123,"rx":1765708200151,"lat":40.6602911234,"lon":-73.9689975678,
 "hAcc":4.7,"alt":38.2,"altEll":5.9,"vAcc":3.1,"spd":1.32,"spdAcc":0.4,"crs":187.5,"crsAcc":9.8,
 "floor":null,"sim":false,"acc":false,"batch":[0,1],"app":"active"}
```
- `seq` increments per fix; `rx` = received time; `batch` = [index, size] within one
  `didUpdateLocations` delivery; `app` = active / background.
- Sentinels kept as iOS reports them (−1 = invalid), never dropped.

**heading.jsonl** (native, every `CLHeading`; filter 2°):
`{"t","rx","mag","true","acc","x","y","z","flat","tilt"}`. x/y/z = raw magnetometer in µT.

**motion.csv** (native, optional, 50 Hz):
`t,uax,uay,uaz,gx,gy,gz,rrx,rry,rrz,qw,qx,qy,qz,mx,my,mz,magAcc`
- user acceleration and gravity in g; rotation rate in rad/s; attitude quaternion
  (reference frame `xMagneticNorthZVertical`); calibrated magnetic field in µT.

**analysis.jsonl** (JS; field `k` = record kind):
| `k` | When | Contents |
|---|---|---|
| `meta` | session start (first line) | sid, app version/build, git sha, device model, iOS version, free disk, network state (online/offline), carry position (hand/pocket/lanyard, chosen in UI), every setting (turn cues, snap, steps fallback, precise fix, glasses, strategy, shadow, avgN, motion), full trip snapshot (route coords + backend, beacons + kinds, turns, crossings, forks, surface, hazards), `planRef` to `_plans/<tripId>.json` |
| `fix` | every position fix the JS layer sees | `t`, `seq` (matches gps.jsonl), source (`bg-native` / `web` / `vps`), VPS fix + accuracy if present, steps output + stepsSource + strideScale, every strategy's `{id: {lon, lat, ...debug}}`, `selected`, raw projection {alongFt, offRouteFt}, nav projection {alongFt, offRouteFt}, beaconIdx, distFt, aheadFt, targetBearing, bearingDiff, arrivalRadiusFt, innerRadiusFt, armedIdx, confirmerHits, arrival path (`along` / `circle`), heading {deg, source, confidence, headYaw}, audio {pan, gain, gpsAttenuation}, `skipped` reason if `update()` didn't run (for example `no-heading`, `no-trip`), `procMs` (time spent on this fix in test-mode code: strategies, shadow confirmers, record building) |
| `event` | when it happens | `t`, `type`, beaconIdx, aheadFt, distFt, raw + nav position, extra fields per type (below) |
| `truth` | Mark corner tap | `t`, raw fix, nav position, nearest beacon idx + its alongFt, distance from the tap position to that beacon, `undone` flag |
| `step` | each pedometer update | steps, distance, cadence, pace, floors |
| `hdg` | heading sampled at 2 Hz max | deg, source, confidence (the full stream is in heading.jsonl) |
| `shadow_confirm` | a shadow strategy's arrival logic would fire | strategy id, beaconIdx, aheadFt from that strategy's view |
| `end` | session stop | fix count, longest gap, mean interval, events by type, truth tap count, duration, bytes written |

**Event types:** `approach_cue`, `coming_up`, `turn_now`, `beacon_confirmed`
(+ rule: along / circle / final), `beacon_missed`, `crossing_cue`, `hazard_cue`,
`off_route`, `back_on_route`, `backtrack`, `reroute` (+ reason, new planRef),
`arrived`, `strategy_change` (+ from/to), `app_background`, `app_foreground`,
`gps_gap` (> 5 s without a fix), `speech` (every spoken text), `test_mode_off`.

---

## Phase 0 — Setup

### T0.1 Branch and clean base (S)
- The current branch `shubham/fix-beacon-arrival` has uncommitted changes in
  `BackgroundNav.swift`, `Navigate.svelte`, `sensors.ts` and other files. Commit or
  stash them first.
- Create `shubham/test-mode` from that point.
- Check: `npm test` (253 passing) and `npm run check` are clean before starting.

### T0.2 Dependencies and iOS config (S)
- `npm i @capacitor/filesystem` (Capacitor 7 version), then `npx cap sync ios`.
- No `@capacitor/share`: sharing goes through native code (T1.9).
- `ios/App/App/Info.plist`: add `UIFileSharingEnabled` = YES and
  `LSSupportsOpeningDocumentsInPlace` = YES.
- Check: the build runs on the Simulator (see `.claude/docs/ios-build.md`); the Files
  app shows an "On My iPhone → Pharos" folder.

### T0.3 Simulator driver (M) — DONE
Lets scripts drive the app in the Simulator without anyone clicking.
- **Transport:** the script writes `Documents/simtest/command.json`
  (`{id, action, params}`) and posts the Darwin notification
  `org.pharos.simtest.command` (`simctl spawn <device> notifyutil -p ...`).
  The first design used `pharos://simtest/...` links via `simctl openurl`, but
  iOS asks "Open in Pharos?" for those, which a script can't answer.
- **Two locks, both required:**
  - Swift: the observer (`SimTestBridge` in `AppDelegate.swift`) is compiled only
    in `#if DEBUG`.
  - JS: the listener is loaded only behind the build-time constant `__SIMTEST__`
    (vite.config.ts `define`, true only with `VITE_SIMTEST=1`), so normal builds
    contain none of it (checked: 0 bundle files mention `pharos-simtest`).
  - A release build and a normal debug build both ignore the command.
- Swift: on the notification, read `command.json` and dispatch a DOM event
  `pharos-simtest` with `{id, action, params}` into the Capacitor web view.
  `handleOpen` (links) is unchanged.
- JS (`app/src/lib/simTest.ts`, new): a listener that maps actions to app
  functions:
  | Action | Does |
  |---|---|
  | `load-trip?file=` | reads a trip JSON from `Documents/simtest/<file>` (copied in by the script) and makes it the current trip |
  | `test-mode?on=1\|0` | toggles the test flag |
  | `start`, `stop` | the same functions as the Start/Stop buttons |
  | `mark-corner`, `undo-mark` | same as the buttons (Phase 1) |
  | `strategy?id=`, `shadow?on=`, `motion?on=` | test-mode settings (Phase 1–2) |
  | `share-session` | opens the share sheet for the current session (Phase 1) |
  | `plan-preset?name=`, `plan-nl?text=` | plan a trip the way the Plan screen does (Phase 1, for planning-capture tests) |
  | `native-log-start?dir=`, `native-log-stop` | start/stop the native logger directly (Phase 1, CP1) |
  | `dump-state` | writes `Documents/simtest/state.json`: running, beaconIdx, arrived, test-mode state, the native plugin's received-fix counter |
- Cue recorder (simtest build only): every `announce()` message is appended to
  `Documents/simtest/cues.jsonl` as `{t, text}`. This lets the iOS walk be compared
  like the browser walk, with test mode on or off.
- Native-only action `inject-batch?n=5` (BackgroundLocationPlugin, `#if DEBUG`):
  calls `locationManager(_:didUpdateLocations:)` with `n` synthetic `CLLocation`s
  1 s apart, near the last real fix, to exercise batched delivery (Phase 1).
- Tests: a unit test on the action parser/dispatcher. A check that a normal build's
  JS bundle contains no `pharos-simtest` string.

### T0.4 Simulator walk script `tools/regression/sim_walk.sh` (M)
- DONE (CP0). Options: `--out <name>`, `--build`, `--trip <json>`,
  `--track <waypoints>`, and repeatable `--at <s>:<action>`, where the action is
  `background`, `foreground`, `terminate`, `launch` or `cmd:<driver action>`
  (e.g. `--at 90:cmd:mark-corner`, `--at 60:cmd:test-mode?on=0`).
- Steps:
  1. Optionally build with `VITE_SIMTEST=1`, then install and launch.
  2. `simctl privacy grant location-always` and `motion`.
  3. Copy the trip into the app container's `Documents/simtest/`, then send the
     `load-trip` command. Navigate auto-starts; `start` is the fallback.
  4. `simctl location start --speed=1.4 --interval=1` with the track's waypoints.
  5. Fire the timed actions. Each command waits for the app's acknowledgement.
  6. Wait until the app reports arrival. Simulator playback is slower than
     path ÷ speed, so the estimate only says when to start checking; the
     timeout is 2 × estimate + 60 s. Then `dump-state` and `stop`.
  7. Copy `Documents/` to `tools/regression/runs/<name>/`.
- Samples `%CPU` and memory (RSS) of the app process and its WebContent process
  every second into `runs/<name>/cpu.csv`.
- `make_track.mjs` gains `--detour` (a 30 m sideways excursion mid-route and back)
  and `--doubleback` (walk past beacon 6, return to beacon 4, continue) for CP2
  and CP4, and writes the waypoint list `simctl location start` reads from stdin.
- `compare_sim.mjs`: compares two Simulator runs' `cues.jsonl`. It requires the
  same cue texts in the same order; each cue's time may differ by up to 2 s,
  because Simulator playback runs in real time and isn't exactly repeatable.

### CHECKPOINT CP0: baseline before any feature code
**Test:**
- Simulator build and launch (done).
- **Browser regression walk** recorded and proven deterministic (done:
  `tools/regression/baseline_cp0.json`).
- **Simulator reference walk:** `sim_walk.sh` with the reference trip and track,
  test mode off (it doesn't exist yet), run **twice**. The result is saved as
  `tools/regression/baseline_sim_cp0/`.
- **Cost baseline:** CPU and memory from the same walk (`cpu.csv`). CP1 and CP5
  compare against it.
- **Driver lock check:** a Debug app with a normal web bundle ignores a driver
  command.

**Pass:**
- In the Simulator the app loads the frozen trip (no re-planning), starts,
  speaks turn cues and arrives.
- The two Simulator runs match per `compare_sim.mjs`.
- The cue texts in the Simulator walk match the browser baseline's texts, in the
  same order. If any differ, the difference is explained (for example, a native
  speech or heading difference) and recorded.
- The CPU/memory baseline is recorded in `checkpoints.md`.

---

## Phase 1 — Capture everything (complete, verified recordings after this phase)

### T1.1 Test flag module (S) — DONE
- New `app/src/lib/testMode.ts`, with a doc comment explaining it's a personal tool,
  never shipped.
- Keys: `pharos.testMode` ("1"/"0", default off), `pharos.test.strategy` (default
  `snap-blend`), `pharos.test.shadow` (default on), `pharos.test.avgN` (default 5),
  `pharos.test.motion` (default off), `pharos.test.carry` (hand / pocket / lanyard).
- Exports: `isTestMode()`, `setTestMode(on)`, a Svelte `writable` store
  `testModeStore`, and getters/setters for each key.
- Test: `app/test/testMode.test.ts` covers defaults, round trip and bad values
  falling back to defaults.

### T1.2 Settings UI for the flag (S) — DONE
- `Navigate.svelte`: a new `<fieldset class="mode-switch"><legend>Test</legend>`
  with Off/On buttons, next to the existing GPS fieldset (~L3415). Same markup
  pattern, `aria-pressed`.
- Hidden entry: the fieldset is shown only when test mode is on, or after 5 taps
  on the "GPS" legend within 3 s (there is no build number on screen, and flag
  off must mean no visible change). After "Off" the card stays visible until the
  screen is left. The driver's `test-mode?on=1` also turns it on.
- When on, also show (Phase 2 fills these in): Carry position selector, Motion
  sensors checkbox (with the "~20 MB/h" hint), and a link to the Test logs tab.
  (Done: carry and motion; motion applies from the next walk. The Test logs link
  comes with T3.3.)
- Spoken confirmation via `announce` ("Test mode on.").
- Turning it off mid-walk calls `testLog.end("test_mode_off")` and returns to the
  production path. (Wired in T1.6, once `testLog.ts` exists; `changeTestMode()`
  in Navigate is the hook point.)

### T1.3 Native raw logger in BackgroundNav.swift (L) — *the "no missed fixes" task* — DONE (CP1)
- Extend `BackgroundLocationPlugin` (jsName `BackgroundLocation`) with methods:
  - `startTestLog({ dir, motion })`: opens `gps.jsonl` and `heading.jsonl` (and
    `motion.csv` with header if `motion`) under `Documents/PharosTestLogs/<dir>/`
    with `FileHandle`, resets `seq`.
  - `stopTestLog()`: flushes and closes; returns `{ fixes, headings, motionRows, bytes, longestGapMs }`.
  - `testLogStatus()`: same counters, live.
  - `testLogInfo()`: `{ model, iosVersion, appVersion, build, freeBytes }`. Free
    space comes from `volumeAvailableCapacityForImportantUsage`.
- `didUpdateLocations` (~L189): when the test log is open, iterate **every**
  location in `locations` (today it keeps only `locations.last`). Write each as a
  gps.jsonl line with all fields from the schema, including `batch` and
  `app` (`UIApplication.shared.applicationState`).
- Also forward every location to JS (one `location` event each) with the extra
  fields (`seq`, `rx`, `alt`, `altEll`, `vAcc`, `spdAcc`, `crsAcc`, `floor`, `sim`,
  `acc`), so the JS analysis can match by `seq`.
- With the test log closed, behavior stays exactly as today (`locations.last`, same
  fields). Iterating all locations in production is a separate follow-up decision.
- `didUpdateHeading`: when open, write every heading with raw x/y/z.
- Motion: reuse the existing `CMMotionManager` (~L78; one instance per app). While
  logging with `motion`, set `deviceMotionUpdateInterval = 1/50` on a dedicated
  `OperationQueue`, reference frame `xMagneticNorthZVertical`, and append CSV rows.
  Restore the previous interval and handler on stop, without breaking the posture
  (flat/tilt) logic that uses it.
- Write buffering: an in-memory buffer, flushed every 5 GPS records or every 5 s,
  whichever comes first, and on stop, `willResignActive`, `didEnterBackground`
  and `willTerminate`. Do disk I/O on a serial background queue, never the
  location callback thread.
- Track `longestGapMs` between consecutive fix timestamps.
- Simulator driver actions (debug-only, T0.3): `native-log-start?dir=` and
  `native-log-stop`, so CP1 can test the native logger before the JS session
  (T1.5) exists.
- Test: Simulator GPS playback with `sim_walk.sh`, then check `seq` is contiguous,
  the line count matches the delivered fix count, and the file is valid JSONL.

### T1.4 TS bindings for the native logger (S) — DONE (native path; web fallback writer comes with T1.5)
- `app/src/lib/backgroundLocation.ts`: add the new fields to `BackgroundLocationFix`
  (all optional) and wrappers `safeStartTestLog`, `safeStopTestLog`,
  `safeTestLogStatus`, `safeTestLogInfo`.
- `app/src/lib/sensors.ts`: carry `seq`, `rx` and the extra fields through to
  `PositionFix` (all optional, so production code is unaffected).
- Web/dev fallback (no native plugin): the JS session writes its own `gps.jsonl`
  from `Geolocation.watchPosition` fixes, with the fields the web API has.

### CHECKPOINT CP1: the native logger captures every fix
Everything else is built on this, so it gets the most thorough test. The native
log is started and stopped with the driver actions `native-log-start` /
`native-log-stop`.

**Test (all in the Simulator, via `sim_walk.sh`):**
- **Reference walk** with the native log on (about 4 minutes of playback).
- **Long walk:** about 20 minutes on `reference_long.waypoints` (`make_long_track.mjs`:
  back and forth over 80% of the route, since arrival stops GPS).
- **Background:** during the long walk, background the app for 5 minutes
  (`simctl launch … com.apple.Preferences`), then bring it back.
- **Batched delivery:** `inject-batch?n=5` three times during a walk.
- **Force-quit:** `simctl terminate` mid-walk, relaunch, then inspect the file.
- **Fast playback:** `--interval=0.2` (5 fixes per second) for 1 minute, to check
  the writer keeps up with fixes faster than real GPS.
- **Flag off:** a walk with test mode off must create no `PharosTestLogs/`.

**Pass:**
- `seq` is contiguous (no missing numbers) in every run.
- The gps.jsonl line count equals the number of fixes the app received. The
  driver's `dump-state` reports the plugin's own received-fix counter.
- Injected batches appear as `batch` [0,5] … [4,5], with all 5 fixes written.
- While backgrounded, fixes continue at the playback rate. The longest gap is ≤ 3 s
  in the `app:"background"` stretch.
- After force-quit, at most the last 5 s is lost, and every complete line parses.
  A partial last line is detected and reported, not silently dropped.
- Fast playback: no fix is lost and lines are never interleaved or corrupted.
- All gps.jsonl fields from the schema are present, with −1 sentinels kept. The
  Simulator reports `sim: true`, which is expected.
- `heading.jsonl` exists and is empty (no compass in the Simulator); motion is
  skipped (not available). Both are recorded as "not verified on hardware".
- **CPU:** average app + WebContent %CPU during the reference walk is no more than 5
  percentage points above the CP0 baseline. Memory doesn't grow steadily over the
  20-minute walk (≤ 20 MB growth).

### T1.5 Session recorder `lib/testLog.ts` (M) — DONE
- A class `TestSession` with `start(trip, settings)`, `fix(rec)`, `event(type, data)`,
  `truth(rec)`, `step(rec)`, `hdg(rec)`, `end(reason)`.
- `start`:
  - builds `sid` = `YYYY-MM-DD_HHmm_<route-slug>`;
  - creates the folder with `@capacitor/filesystem` (`Directory.Documents`);
  - calls `safeStartTestLog({ dir: sid, motion })`;
  - writes the `meta` line (including `testLogInfo()`, `navigator.onLine` and the
    current git sha injected at build time through Vite `define`).
- Writes: a buffer, `Filesystem.appendFile` every 5 records, and immediately on
  `visibilitychange` → hidden, `end()` and `pagehide`.
- `gps_gap` detection: a timer fires when there's been no fix for > 5 s, and the
  gap is logged once until fixes resume.
- `end`: flushes, calls `safeStopTestLog()`, writes the `end` record and
  `summary.json` (merging native counters + JS counters).
- Free-space guard: if `freeBytes < 500 MB` at start, speak a warning and show it.
  Logging still proceeds.
- Pure helpers (exported, tested): `buildFixRecord`, `buildEventRecord`,
  `summarize(records)`, `slugify`, `sessionId(date, routeName)`.
- Test: `app/test/testLog.test.ts` covers record shapes, the batching flush
  threshold, summary math (gaps, intervals) and sid format. Filesystem is mocked.
- As built: filesystem and native logger are injected (`TestLogFs`,
  `TestLogNative`); a second session in the same minute gets a `-2` suffix;
  `end()` is idempotent; write failures are counted (`writeErrors`), never
  thrown. With no native logger, the session writes `gps.jsonl` itself (the
  T1.4 web fallback) with its own `seq`. Git sha: Vite define `__GIT_SHA__`
  ("+dirty" for uncommitted builds). Extra methods: `shadowConfirm()`,
  `flush()`. Driver actions `session-start` / `session-end?reason=` run a real
  session on the last loaded trip (integration check before T1.6).

### T1.6 Hook the session into Navigate (M) — DONE
- `start()` (~L2260): if test mode is on, `testSession = new TestSession(); await testSession.start(trip, settings)`.
- `stop()` (~L2417) and arrival: `testSession?.end("stop" | "arrived")`.
- Position subscriber (~L2276): after `choosePosition` + steps fusion, build the
  per-fix record. Fields set inside `update()` are collected through a
  `tickInfo` object that `update()` fills (projection, target, arrival state) and
  the subscriber logs after `update()` returns. If `update()` doesn't run (no
  heading yet), log the fix anyway with `skipped:"no-heading"`.
- Heading subscriber: `testSession?.hdg(...)` throttled to 2 Hz.
- Pedometer watcher: `testSession?.step(...)`.
- Existing `visibilitychange` handler (~L986): log `app_background` / `app_foreground`.
- As built: the session opens in `start()` before the sensors (so the first fix
  has a native `seq`) and ends last in `stop()` (`arrived` / `stop`). A
  `testModeStore` subscription starts/ends it when the flag flips mid-walk
  (UI or driver), reason `test_mode_off`. The `fix` record holds the GPS fix
  (`t`, `seq`, lat/lon, native extras), `nav` (after VPS + steps), `eff`
  (snap-blend output), `rawProj` / `navProj`, target index, distFt, aheadFt,
  bearing, arrival {radius, inner, armedIdx, confirmer hits, path, confirmed},
  heading {deg, source, confidence, headYaw}, audio (`AudioEngine.debugSnapshot()`),
  `skipped` (`no-heading` / `no-trip` / `no-target`), `procMs`. Record `t` is
  rounded to whole ms like gps.jsonl. Step records carry what the pedometer
  plugin reports today (`totalFt`, `atMs`); cadence/pace/floors would need
  plugin changes.
- `procMs` resolution is 1 ms in WebKit (`performance.now()` is coarsened), so
  CP5's p95 < 5 ms check still works but sub-ms values read as 0.
- `sim_walk.sh --pre <action>` (sent before load-trip; every run first resets
  test mode to off). `check_session.mjs` checks gps.jsonl ↔ fix records,
  meta/end placement and summary vs hand counts.

### T1.7 Event hooks (M) — DONE
One `testSession?.event(...)` call at each site in `Navigate.svelte`:
| Event | Site |
|---|---|
| `approach_cue`, `coming_up` | `checkTurnBubbles` (~L2586, ~L2600) |
| `beacon_confirmed` (+ rule), `turn_now` | confirmation block after `checkTurnBubbles` / final check (~L1866–1945) |
| `beacon_missed` | `checkMissedBeacon` (~L1956) |
| `crossing_cue` | `announceCrossing` (~L2051) |
| `hazard_cue` | `checkHazards` (~L2695) |
| `off_route`, `back_on_route` | `checkOffRoute` (~L2080) |
| `backtrack` | `checkBacktrack` / `snapToBeacon` (~L2148, ~L2228) |
| `reroute` | `rerouteFromHere` (~L2753) |
| `arrived` | final arrival branch |
| `speech` | wrap the `announce` helper once, so every spoken message is logged with its text |
- Every event carries beaconIdx, aheadFt, distFt, raw and nav position at that moment.
- Test: a unit test on the event builder; a manual check on the Simulator that every
  type appears at least once on a GPX loop.

**As built (2026-12-13):**
- `testEvent(type, extra)` in Navigate adds the shared context (`testEventCtx()`) and
  returns at once when no session is recording (flag off: one null check, only at
  event sites, never per fix).
- `speech`: `a11y.ts setAnnounceTap()` sees every message that passes announce()'s
  dedupe, with `spoken` (false when silent / read-aloud off) and `interrupt`. Set when
  the session starts, cleared when it ends; a throwing tap never blocks speech.
- Extra fields per type: `beacon_confirmed` {rule along|circle|final, hits} (logged
  before the target advances); `turn_now` {confirmedIdx, kind, phrase};
  `approach_cue` / `coming_up` {turnIdx, kind, cueAheadFt[, approachFt]};
  `beacon_missed` {missedIdx, passedByFt}; `crossing_cue` {crossingIdx,
  crossingAheadFt, warnFt, kind}; `hazard_cue` {hazardIdx, hazardAheadFt, warnFt,
  description}; `off_route` {offRouteFt, thresholdFt, fixes}; `back_on_route`
  {offRouteFt, fixesOff}; `backtrack` {fromIdx, toIdx, pastIdx, maxAlongFt,
  userAlongFt} (only when the snap really moves the target); `arrived` {finalIdx}.
- Added beyond the list: `beacons_skipped` {from, landed} when one confirmation
  fast-forwards past several beacons; `reroute_start` {reason}; `reroute` {reason, ok,
  error | trip + derived of the new route, planRef (T1.9)}, since fixes after a
  re-route index into the new trip's beacons; `test_mode_off` before the session ends.
- `buildEventRecord` keeps `k`/`t`/`type` first and un-overridable.
- `check_session.mjs` now checks events (context fields, known type, inside the
  session, confirm rule) and, given the cue log, that every cue is a `speech` event in
  order and `turn_now` events = turn-now cues one for one (CP2 rule).
- `browser_walk.mjs` uses the network as the app does (`--offline` blocks every
  non-localhost request, for a walk that must not depend on servers; a re-route then
  fails and logs `ok:false`).
- Checked in the browser (all PASS, turn_now = cues): reference (9 types), detour and
  doubleback (+ backtrack, reroute_start/reroute, beacons_skipped),
  `reference_trip_xh.json` (reference trip + one synthetic crossing and hazard:
  + crossing_cue, hazard_cue). `gps_gap`, `app_background/foreground` were shown on the
  Simulator in T1.5/T1.6; `test_mode_off` as an event is left for CP2's mid-walk test.

### T1.8 Mark corner (ground truth) button (S) — DONE
- Shown only while running in test mode: a large button (min 88 pt tall), label
  "Mark corner".
- On tap: `testSession.truth(...)` with raw fix, nav position, nearest beacon idx +
  alongFt and the distance from the tap position to it. Haptic tick + spoken
  "Marked."
- "Undo mark" for 10 s after a tap; this logs a truth record with `undone:true`
  rather than deleting anything.

**As built (2026-12-13):**
- `testLog.ts buildTruthRecord()` (pure, unit-tested): `markId`, raw fix + `accM` +
  `fixAgeMs`, nav position + `navAlongFt`, `targetIdx`, nearest beacon (`nearestIdx`,
  `nearestAlongFt`, chosen from the raw fix), `distFt` (raw -> beacon), `navDistFt`
  (nav -> beacon), `alongErrFt` (nav along minus beacon along; + = past the corner).
  `MARK_UNDO_MS` = 10 000.
- Navigate: "Mark corner" (88 px tall) + "Undo mark" (10 s) in a row above "Where am
  I?", shown only while a session records. Undo = `{markId, undone:true,
  undoneAfterMs}`. Spoken "Marked." / "Mark undone." (also logged as speech).
- Driver: `mark-corner`, `undo-mark` (ok:false with no session / nothing to undo).
  On the Simulator use `--at <s>:cmd:mark-corner` (no separate `--marks` option).
- Browser harness: `--click <fixIdx>:<label>` presses real on-screen buttons;
  `check_session.mjs --marks N --undone M` checks truth records against summary.json.
- Checked: browser walk with marks at the turns at fixes 34/112/163 and an undo at
  114: PASS (3 marks, 1 undone, raw error 3–11 ft); flag-off IDENTICAL.

### T1.9 Capture every server exchange (M) — DONE
Only Ari can read his servers, so in test mode keep a local copy of everything the
app sends to and gets back from any server, at plan time and mid-walk:
| Caller | Server | When |
|---|---|---|
| `lib/routing.ts` | pharos-osrm, routing.openstreetmap.de, router.project-osrm.org, Valhalla; Nominatim geocode | planning, re-route |
| `lib/overpass.ts` (crossings, hazards, forks, surface, nearby) | pharos-overpass, kumi, overpass-api.de | planning, re-route, **nearby watcher mid-walk** |
| `lib/nlRoute.ts` | pharos-nl `/nl-route` (+ its own Overpass queries) | NL planning |
| `lib/routeLog.ts` | pharos-nl `/log-route` | "Log route" |
| Swift: scene describe, model downloads | pharos-nl, huggingface.co | camera features |
- One JS capture point: in test mode wrap `fetch` (installed when the flag is on,
  removed when off) and write one line per exchange: `t`, duration, caller tag, method,
  URL, request body, status, response headers, response body (text/JSON in full;
  binary as size + sha256). Fallback hosts are logged too, so failed attempts show.
  App assets (`sounds/`, `presets/`) are skipped.
- Where: `PharosTestLogs/_net/<YYYY-MM-DD>.jsonl` always (also outside a walk, e.g.
  while planning); during a session also an `net` event in analysis.jsonl pointing at
  the line, so a reroute or nearby query lines up with the fixes around it.
- `lib/planTrip.ts buildTrip()`: still writes `_plans/<tripId>.json` (the parsed plan
  inputs and outputs: route, crossings, hazards, forks, surface, NL parse) with a
  `planRef` on the trip, copied into `meta` and into each `reroute` event.
- Swift (`URLSession` callers): log method, URL, status, bytes and duration to the
  same day file via the native test-log writer; response bodies only when small JSON.
- Test: unit tests on the wrapper (body capture, binary hashing, errors, removed when
  the flag goes off: flag off = the original `fetch`); browser walk with a re-route and
  nearby callouts shows every exchange in `_net/`.

**As built (2026-12-13):**
- `lib/netLog.ts` `NetCapture`: App.svelte calls `setNetCapture(flag)` from the
  test-mode store, so it is on everywhere (Plan screen too) while the flag is on.
  Records: `id, t, ms, src:"js", kind, tag, method, url, reqHeaders, reqBody, status,
  ok, resHeaders, resBytes, resBody | resSha256, error`. App-origin requests are
  skipped by scheme + host (on iOS `URL.origin` of `capacitor://localhost` is "null").
- `lib/netTag.ts` (no imports, so the Node tools can still load overpass.ts):
  `withNetTag()`; overpass.ts tags `overpass:<caller>`. `overpass:nearby` (mid-walk
  watcher) is kept out of plan files.
- `buildTrip`: with capture on, `trip.planRef = _plans/<planId>.json`
  (`YYYY-MM-DD_HHmmss-mmm_<slug>`); the file `{planId, t, input, net, trip}` is written
  after in-flight bodies settle (max 30 s) and lists the exchanges that started up to
  the end of the build since the previous plan. `meta` and `reroute` copy `planRef`.
- Navigate: a `net` event (netId, kind, tag, method, host, path, status, ms, resBytes,
  error) for every exchange during a session.
- Swift `TestNetLog` (in ModelDownloader.swift, so no project-file change): the depth
  manifest, HF file list and model file downloads log to `_net/<day>.native.jsonl`
  while `_net/.on` exists (written/deleted by netLog). Compiled; not exercised at run
  time (model downloads need the camera features, absent on the Simulator).
- Driver: `plan-preset?name=`, `plan-nl?text=` (Plan.svelte hooks; ok only when a trip
  was planned).
- `check_session.mjs`: `_net` lines parse; `net` events and session-time exchanges join
  both ways.
- Checked: unit tests (netLog 14); browser test-mode walk IDENTICAL + 2 nearby
  exchanges joined; browser detour walk with a live re-route: plan file with exactly
  the 5 planning exchanges (route + 4 Overpass), `reroute.planRef` set; Simulator
  test-mode walk (CapacitorHttp path): exchanges captured with full bodies, session
  PASS, cues MATCH baseline_sim_cp0.

### T1.10 Native share and export of a session (S) — DONE
- Native plugin method `shareSession({ dir })`: zips the session folder with
  `NSFileCoordinator` (`.forUploading`, which produces a .zip with no third-party
  library), then presents `UIActivityViewController` for AirDrop, the Google Drive
  app, Save to Files and so on.
- A Share button on the end-of-walk screen and in Test logs (T3.3).

**As built (2026-12-13):**
- `BackgroundLocation.shareSession({dir, extras, present})` + Swift `SessionExporter`:
  stages the session's files plus `extras` (only `_plans/*` / `_net/*`, missing ones
  skipped) in `tmp/PharosShare/<sid>/`, zips with `NSFileCoordinator(.forUploading)`,
  keeps `tmp/PharosShare/<sid>.zip`, opens `UIActivityViewController` (iPad popover
  anchored). Unzipped: `<sid>/gps.jsonl, analysis.jsonl, ..., _plans/..., _net/...`.
- `netLog.shareExtras(planRefs, start, end)`: the trip's and each re-route's
  `planRef` + `_net/<day>.jsonl` and `.native.jsonl` for every day walked.
- Navigate: "Share test log" below the walk controls once the last session has ended
  (only after `end` + `summary.json` are written), on the paused and arrived screens.
  Web: spoken "Sharing needs the iPhone app."
- Driver `share-session?present=1|0` (writes `simtest/share.json`); `sim_walk.sh
  --post` (cmd:/screenshot:/sleep:) runs after the walk and copies the zip to
  `runs/<name>/share.zip`; `check_zip.mjs` checks it.
- `sim_walk.sh` fix: it closed any open native log before `stop`, which in a
  fixed-duration test-mode run stripped `seq` from the session's last fix; it now
  closes it only when the run itself sent `native-log-start`.
- Checked (Simulator): 60 s test-mode walk, stop, share without and with the sheet:
  zip PASS (5 files incl. `_net/`), session PASS, screenshot of the sheet
  (`runs/t110_share/share_sheet.png`). Browser walks: flag-off IDENTICAL, test-mode
  IDENTICAL + PASS.

### CHECKPOINT CP2: complete, trustworthy walk recordings
After this checkpoint the recordings are trustworthy. Any walk the app records
from here on (Simulator now, or a phone later) is usable data.

**Test (Simulator, via `sim_walk.sh`):**
- Reference walk with test mode on.
- **Detour walk:** the reference track with a 30 m (100 ft) sideways detour in the
  middle (`make_track.mjs --detour`), to trigger off-route and back-on-route.
- 3 corner marks at known turns (`--at <s>:cmd:mark-corner`), one of them followed by
  `undo-mark`.
- Background the app for 60 s mid-walk.
- **Planning capture:** plan a trip with the driver (`plan-nl?text=…` and
  `plan-preset?name=…`, added to T0.3). Check that `_plans/<tripId>.json` holds the
  route, Overpass and natural-language responses.
- `share-session`: the share sheet opens (screenshot), and the zip it shares exists
  and unzips on the Mac.
- Turn test mode off in the middle of a walk (`test-mode?on=0`).
- Flag-off regression (see the checkpoint rules), in the browser and the Simulator.

**Pass:**
- Every gps.jsonl `seq` has a matching `fix` record in analysis.jsonl (or a
  `skipped` reason).
- Every event type that happened appears with plausible aheadFt values. The
  turn-now cues in `cues.jsonl` and the `turn_now` events logged must match one
  for one.
- Truth taps are logged with the nearest beacon; the undone tap is flagged, not
  deleted.
- `summary.json` agrees with a hand count from the files (fix count, longest gap).
- The zip opens on the Mac, and every file in it parses.
- Turning test mode off mid-walk ends the session cleanly (an `end` record is
  present) and navigation continues.
- With test mode off, nothing is written and the reference cues are unchanged.

---

## Phase 2 — GPS tracking methods (dropdown + shadow mode)

### T2.1 Strategy module `lib/gpsStrategy.ts` (L) — DONE
```ts
interface StrategyCtx { route: LonLat[]; cumFt: number[]; priorAlongFt: number | null;
                        nowMs: number; stepsAlongFt?: number | null; }
interface StrategyOut { pos: LonLat; debug: Record<string, number | null>; }
interface GpsStrategy { id: string; label: string; reset(): void;
                        process(fix: PositionFix, ctx: StrategyCtx): StrategyOut; }
export const STRATEGIES: Record<string, () => GpsStrategy>;
```
| id | Behavior | Exported constants |
|---|---|---|
| `raw` | fix as-is | — |
| `snap-blend` | today's `effectiveUserPos`, moved here unchanged: no snap under `SNAP_NO_SNAP_M` (8 m), full snap at `SNAP_FULL_SNAP_M`, linear in between; no snap if off-route > 75 ft | reuse the existing values |
| `snap-hard` | project onto the polyline whenever off-route ≤ 75 ft | `HARD_SNAP_MAX_OFFROUTE_FT = 75` |
| `avg-n` | rolling mean of the last N fixes (N = 3/5/8 from settings) | `AVG_N_DEFAULT = 3` (was 5; changed at CP3, see checkpoints.md) |
| `wavg` | 3-sample average weighted by 1/accuracy², plus a spike gate: reject a fix that jumps > max(80 ft, 3 × accuracy) from the last output (same rule as `pedometer.ts` `JUMP_MIN_FT` / `JUMP_ACC_MULT`) | `WAVG_SAMPLES = 3` |
| `kalman-cv` | 2-D constant-velocity Kalman in local ENU metres; R = accuracy², process noise q | `KALMAN_Q_MPS2 = 0.5` |
| `along-1d` | 1-D along-route filter with state [alongFt, alongBiasFt, strideScale]; measurements are the projected GPS along-distance (variance from accuracy) and pedometer distance; 75 ft off-route gate (falls back to raw when off-route). Yongqing's IMU work extends this one | `ALONG_Q_*`, `ALONG_GATE_FT = 75` |
- Debug values per strategy: its internal state (for example the Kalman velocity
  and covariance trace, the along-1d bias and stride scale, and rejected-spike flags).
- Test: `app/test/gpsStrategy.test.ts`:
  - each strategy on a synthetic straight walk with correlated noise has lower
    error than raw, except `raw`;
  - spike rejection;
  - `reset()` clears state;
  - `snap-blend` matches today's `effectiveUserPos` output exactly (regression);
  - behavior off-route and with no route.

**As built (2026-12-13):**
- Interfaces as above; strategies read `StrategyFix {position, accuracyM, timestamp}`
  (a `PositionFix` fits). `StrategyCtx` adds `snapToRoute` (snap-blend obeys the app's
  Snap setting, as today) and an optional precomputed `rawProj`.
- The snap constants and the blend (`snapBlendPos`) moved into gpsStrategy.ts;
  Navigate's `effectiveUserPos` now calls it, so there is one copy.
- wavg: after `WAVG_MAX_REJECTS` = 3 rejections in a row the next fix is accepted and
  the window restarts (a real relocation is not ignored forever). Its gate constants
  are pinned equal to pedometer.ts's by a test (pedometer.ts imports Capacitor, so it
  isn't imported here: the module stays Node-safe for CP3's offline runner).
- kalman-cv: per-axis CV filter in local metres, R = acc², q = `KALMAN_Q_MPS2`²;
  restarts after a > `FILTER_RESET_GAP_S` (30 s) gap.
- along-1d: state [alongFt, speedFtS, strideScale]; the pedometer delta drives the
  prediction when present (scale learned), else constant speed. `alongBiasFt` is
  reported as an EMA of the GPS-minus-filter residual, not a filter state: with GPS as
  the only absolute reference a bias state isn't observable (an IMU/second reference
  is where Yongqing's work would add it).
- Accuracy missing/invalid -> `ACC_FALLBACK_M` = 30, clamped 1..100 m.
- Tests (18): every non-raw strategy beats raw on a seeded straight walk with AR(1)
  noise (8 m, rho 0.6, reported 12 m); wavg spike gate + relocation; reset(); snap-blend
  bit-identical to the old function over an accuracy x offset x setting sweep;
  off-route and no-route behaviour; along-1d resumes after an off-route stretch.

**Build order for Phase 2** (sections below are in this order):
T2.1 → CP3 → T2.2 → T2.4 → CP4 → T2.3 → CP5.

### CHECKPOINT CP3: methods proven on recorded fixes before they steer anyone — PASSED 2026-12-13
**Test (offline, on the Mac):**
- Write a small script, `tools/arrival_sim/strategies_offline.mts` (a first slice of
  T4.2), that runs every strategy over:
  - the gps.jsonl files recorded in the Simulator at CP2;
  - tracks generated with `tools/arrival_sim`'s calibrated GPS error model (the
    one that reproduced the fountain field test), so the methods also see
    realistic, correlated error and not only our simple noise.
- Plot each strategy's track against the raw fixes and the route, using the
  GeoJSON from the script in geojson.io.
- Compute the position error at each mark-corner tap, and against the known true
  path (the noise-free route the track was generated from).

**Pass:**
- Every strategy runs on every recording without errors, NaN values or
  positions jumping off the map.
- `snap-blend` matches today's app positions from the CP2 logs exactly.
- No strategy is clearly worse than `raw` against the true path without a known
  reason. If one is, tune it here, while it still costs nothing.
- Record the lag of the smoothing strategies (how far behind the walker they run
  at walking pace): the meeting showed a late bias makes turn cues fire past the
  corner.

### T2.2 Pipeline integration (M) — DONE
- Position subscriber (test mode only):
  `raw → choosePosition (VPS) → steps fusion → run strategies → navPos = selected.pos → update(navPos, hd, true, rawPos)`.
- `update()` gets an optional 4th parameter `rawForSafety`. With test mode off it's
  omitted, and everything behaves as today.
- In test mode:
  - `proj` = projection of `navPos`, which drives arrival, turn cues, crossings,
    hazards and the missed-beacon check;
  - `safetyProj` = projection of `rawForSafety`, used **only** by `checkOffRoute`
    and `checkBacktrack`;
  - `effPos = navPos`, so `effectiveUserPos` is bypassed; its logic now lives in
    `snap-blend`.
- Shadow mode on: all strategies run on every fix and go into the `fix` record.
  Off: only the selected one runs.
- Strategy switch mid-walk: `reset()` the new one, log `strategy_change`.

**As built (2026-12-13):**
- Navigate: while a test session records, `runTestStrategies(fix, pos)` runs the
  selected strategy (all 7 with shadow on) on today's navigation position (after VPS
  and steps fusion) with one shared projection (`rawProj`, the app's prior);
  `update(stratPos, hd, true, rawForSafety = today's position)`. `effPos = stratPos`;
  `safetyProj` (raw, same prior) feeds only `checkOffRoute` / `checkBacktrack`;
  `maxAlongFt` / `lastProjAlongFt` still follow `proj`. Heading-only updates reuse the
  last fix's strategy and safety positions, so the audio doesn't flip between them.
  The nearby watcher keeps today's position.
- Fix record: `strategies {id: {lon, lat, ...debug}}`, `selected`, `selectedPos`,
  `safetyProj`; `procMs` includes the strategy time.
- **Strategy switch (deviation):** a strategy that was already running in shadow is
  NOT reset: it is warm on this walk, and a reset would jump the position back to the
  raw fix, breaking CP4's "jump ≤ distance between the two strategies". A cold one is
  reset. `strategy_change {from, to, warm, fromPos, toPos}`.
- Settings load at session start; `changeStrategy` / `changeShadow` / `changeAvgN`
  (avg-n restarts) persist and apply live. Driver: `strategy?id=`, `shadow?on=`,
  `avgn?n=`; `dump-state` nav shows strategy/shadow/avgN.
- Harness: `browser_walk.mjs --strategy <id> [--no-shadow]`; `check_session.mjs`
  checks strategy outputs (`--shadow` = all 7 on every fix).
- Checked: browser flag-off IDENTICAL; test mode with snap-blend IDENTICAL (all 7 in
  shadow); kalman-cv and along-1d drive to arrival with different turn timing (10/11
  turn_now vs 9); detour with avg-n: first off_route at the same raw fix and offset
  (41.8 ft) as snap-blend.

### T2.4 Dropdown UI (S) — DONE
- Test fieldset: a native `<select>` (VoiceOver-friendly) labeled "GPS solution"
  with each strategy's label; a "Shadow all methods" checkbox; and an N select
  (3/5/8) shown when `avg-n` is selected.
- Changeable while running; speaks "GPS solution: Kalman filter."
- Saved to the `pharos.test.*` keys.

**As built (2026-12-13):** in the Test card under Motion: "GPS solution" `<select>`
(`STRATEGY_LABELS`), "Average over" (3/5/8 fixes, only for avg-n; changing it restarts
avg-n), "Shadow all methods" checkbox. Each speaks its change ("GPS solution: Kalman
filter.") and saves; the card shows the saved values before a walk. Checked with an
ad-hoc Playwright script mid-walk: 14/14 (options, hidden/shown window select, speech,
saved keys, 2 strategy_change events with both positions, fix records follow the
selection, shadow off runs only the selected one, N=8 applied). Flag-off IDENTICAL.

### CHECKPOINT CP4: navigation still safe with every method driving it — PASSED 2026-12-13
This is the first time a new method steers the audio and the turn cues.

**Test (Simulator, via `sim_walk.sh`):**
- The reference walk once per strategy (7 runs, `--strategy <id>`).
- The detour track (`make_track.mjs --detour`, 30 m off the route) once per
  strategy.
- A doubling-back track (`make_track.mjs --doubleback`: walks past beacon 6,
  returns to beacon 4, then continues) once per strategy.
- A walk that switches strategy twice mid-walk (driver `strategy?id=`).
- Flag-off regression, browser and Simulator.

**Pass:**
- `snap-blend` with test mode on gives the same cues as the CP0 reference. The
  move into `gpsStrategy.ts` changed nothing.
- **Off-route fires under every strategy** on the detour track, within the same
  distance as with `raw`. This is the safety criterion: a failure blocks
  everything after it.
- Backtrack ("Returning to beacon") works under every strategy on the
  doubling-back track.
- At each strategy switch, the navigation position jumps by no more than the
  distance between the two strategies' positions at that fix (both logged), no
  beacon is repeated or skipped, and a `strategy_change` is logged.
- Turn timing differs between strategies in the events (the dropdown does
  something).

### T2.3 Shadow arrival confirmers (M) — DONE
- In shadow mode, each non-selected strategy gets its own `ArrivalConfirmer`
  (`lib/arrival.ts`) plus its own armed state, fed from that strategy's projection
  against the current target beacon.
- When one would fire, log `shadow_confirm` with the strategy id, beaconIdx and
  aheadFt. This gives turn-trigger distances for every method from one walk.
- It never affects navigation, speech or audio.

**As built (2026-12-13):** `lib/shadowArrival.ts` `ShadowArrivalTracker` (pure; 5 unit
tests): Navigate's confirm path (precise bubbles + ArrivalConfirmer, standard circle,
final rule, fast-forward landing) with Navigate's numbers passed per fix. Each tracker
follows its OWN target (a lagging method confirms after navigation moved on, which is
the delay we want to measure); it follows navigation back only on a backtrack, and
re-routes / shadow toggles / strategy switches start fresh trackers. Navigate runs it
after `update()` for every non-selected strategy and writes `shadow_confirm {strategy,
beaconIdx, aheadFt, distFt, rule, navIdx, raw, pos}`; its time is in `procMs`.
`check_session.mjs` checks the records against `summary.json`. Browser test-mode walk:
cues IDENTICAL to CP0, 18–19 confirms per shadow method.

### CHECKPOINT CP5: shadow mode is complete and affordable — PASSED 2026-12-13
**Test (Simulator):**
- The long walk (reference track 5 times, about 20 minutes) with shadow mode on.
- The same walk with test mode off, for the cost comparison.

**Pass:**
- Every `fix` record holds all 7 strategy outputs, and `shadow_confirm` events
  appear for most of the turn beacons.
- Shadow confirmers never cause speech or audio changes: `cues.jsonl` is
  identical in content to the same walk with shadow mode off.
- Processing time per fix (`procMs` in the fix records): 95th percentile < 5 ms.
  The Simulator runs on the Mac's CPU, which is faster than an iPhone's, so this
  limit keeps headroom for the phone's 20 ms budget.
- CPU: average app + WebContent %CPU no more than 8 percentage points above the
  same walk with test mode off. Memory growth ≤ 30 MB over 20 minutes.
- Not verifiable in the Simulator (recorded as such): battery, heat, audio
  stutter on real hardware.
- Flag-off regression passes.

---

## Phase 3 — Trajectory map and Test logs screen

### T3.1 RouteMap layers (M) — DONE
- `app/src/RouteMap.svelte`: optional props `rawFixes: {pos, acc}[]`,
  `tracks: Record<string, LonLat[]>`, `selectedTrack: string`,
  `events: {pos, type, label}[]`, `truthMarks: {pos, label}[]`. All default empty,
  so the production map is unchanged.
- Raw dots: `L.circleMarker` on an `L.canvas()` renderer (thousands of points),
  colored by accuracy: < 5 m green, 5–10 m yellow, 10–20 m orange, > 20 m red.
  Optional accuracy rings, off by default.
- Selected track: a solid polyline. Shadow tracks: thin dashed polylines, one color
  each, with a Leaflet layer control to show or hide each.
- Event pins: turn_now / beacon_confirmed / shadow_confirm, labeled
  "turn now · 12 ft early". Truth pins in a distinct shape.
- Live: Navigate passes the growing arrays while running in test mode (capped at
  the last 2 h of points in memory; the file has everything).

### T3.2 Live map in Navigate (S) — DONE
- In test mode, the existing `showMap` RouteMap (~L3205) receives the live layers.
- A "Follow me" toggle keeps the map centered.

### T3.3 Test logs screen (L) — DONE
- New `app/src/TestLogs.svelte`, plus a third tab in `App.svelte`, visible only
  when test mode is on.
- List: reads `PharosTestLogs/` with `Filesystem.readdir`. Each row shows date,
  route, duration, fix count, longest gap and size, with Open / Share / Delete
  (delete asks for confirmation).
- Session view:
  - parses gps.jsonl + analysis.jsonl (about 5 MB per 30 min, fine to parse whole);
  - shows the full map with all layers and a time slider (scrubs a cursor through
    the fixes and shows that fix's values);
  - shows the per-beacon stats table: for each turn beacon, the selected
    strategy's `turn_now` distance from the corner, each shadow strategy's
    `shadow_confirm` distance, and the truth tap time offset;
  - shows a per-strategy position error at each truth tap (distance from the
    strategy's position at tap time to the tapped beacon), with mean, median and
    p90 per strategy;
  - shows the recording quality: fix count, mean interval, longest gap, number of
    `gps_gap` events, batched deliveries.
- Pure stats helpers live in `lib/testLogStats.ts` and are tested.

**As built, T3.1–T3.3 (2026-12-13):**
- RouteMap: the props above + `layerVersion` (live appends: only new points drawn;
  a shrink redraws), `cursor`, `follow`, `tall`. Raw dots and accuracy rings on one
  `L.canvas()`; selected track solid, others dashed (`TRACK_COLORS`); event pins
  (turn_now red, beacon_confirmed black, shadow_confirm purple, labels "turn now · 12 ft
  early"); truth taps as yellow diamonds. **Deviation:** layer show/hide is a checkbox
  list under the map (VoiceOver-friendly, and driveable via `setLayer(id, on)`), not
  Leaflet's layer control.
- Navigate (T3.2): live arrays (`$state.raw`, appended per fix, `liveVer` bump only with
  the map shown) for raw fixes, every strategy's track, turn/confirm/shadow pins and
  marks; capped at 7,200 fixes, dropping 600 at a time. Shown while test mode is on and
  a walk was recorded this visit; "Follow me" checkbox. Driver `map?on=&follow=`.
- `lib/testLogStats.ts`: `parseSession`, `recordingQuality`, `beaconStats` (turn_now
  measured from the logged nav position to the confirmed corner `confirmedIdx`, signed
  along the route, + = early), `truthErrors` (per strategy + `nav`, nearest fix to each
  active tap; mean / median / nearest-rank p90), `sessionLayers`, `accColor`. 9 tests on
  `app/test/fixtures/session-small/` (hand-built, known answers).
- `TestLogs.svelte` + a "Test logs" tab in App.svelte only while test mode is on
  (turning it off leaves the tab). List with Open / Share / Delete; session view with the
  tall map, time slider + fix values, turn-beacon table, error at taps, recording
  quality; in-app `alertdialog` for Delete (removes only that walk's folder). Note: like
  the Plan tab, switching tabs unmounts Navigate, which stops a walk in progress.
- Driver: `open-logs`, `open-session?sid=` (msg has the open time), `layer?id=&on=`,
  `scrub?t=`, `delete-session?sid=`, `confirm`, `cancel`; dump-state `logs`.
- Tools: `make_long_session.mjs` (2 h session by tiling CP5's walk: 7,188 fixes × 7
  tracks, 18 MB; parse + stats 119 ms in Node), `sim_walk.sh --seed-logs DIR`.

### CHECKPOINT CP6: the map and stats are correct and hold up on long walks — PASSED 2026-12-13
**Test:**
- Unit tests: the stats helpers on `app/test/fixtures/session-small/` (a hand-built
  session with known answers).
- Open recorded sessions in the Simulator: the CP2 walk, the CP5 walk, and a
  synthetic 2-hour session (generated by script, about 7,200 fixes × 7 tracks,
  copied into the app container).
- Live map during the 20-minute Simulator long walk with test mode on.
- UI driven by driver actions added for this phase: `open-logs`,
  `open-session?sid=`, `layer?id=&on=`, `scrub?t=`, `delete-session?sid=`,
  `confirm`. Results checked with Simulator screenshots and `dump-state`, which
  also reports how long the session took to open.
- The delete confirmation is an in-app dialog, not `window.confirm`, so it can be
  driven and screenshotted.

**Pass:**
- The stats table matches the fixture's hand-computed values exactly.
- On a real session, three turn_now distances checked by hand on the map match the
  table.
- The 2-hour session opens in < 2 s in the Simulator (leaving headroom for a
  slower phone), scrubbing updates the cursor, and memory stays under 500 MB.
  **Amended 2026-12-13:** memory = the Test logs screen's own cost, ≤ 100 MB over the
  app's baseline (the app alone is ~500 MB in a Simulator Debug build; see
  checkpoints.md CP6).
- The live map doesn't slow the navigation loop: `procMs` 95th percentile and CPU
  with the map open stay within the CP5 limits.
- Layer toggles work, and the accuracy colors match the reported accuracy.
- Delete asks for confirmation and removes only that session.
- With test mode off, the Test logs tab and map layers are not shown.

---

## Phase 4 — Export formats and offline replay

### T4.1 GeoJSON / GPX export (S) — DONE
- New `app/src/lib/testLogExport.ts` (pure):
  - `toGeoJSON(session)` → a FeatureCollection with raw fixes as Points (all
    fields as properties), one LineString per strategy track, event and truth
    Points, and the planned route + beacons;
  - `toGPX(session, strategyId)` → one track per strategy.
- Written to `<session>/export/` before Share, so the zip includes them.
- Sizes: GeoJSON about 0.6 MB/h; GPX about 0.3 MB/h per track.
- Test: a round trip on the fixture session; the output validates as GeoJSON.

### T4.2 Simulator replay `tools/arrival_sim/replay_session.mts` (M) — DONE
- Input: a session folder (unzipped on the Mac).
- Feeds gps.jsonl fixes, in timestamp order, through every strategy in
  `app/src/lib/gpsStrategy.ts` and the real arrival code (`lib/arrival.ts`), the
  same way `sim_core.mts` reuses app code.
- Output: CSV + a console table of per-strategy turn-trigger distance and error
  vs truth taps. A `--strategy-params` flag lets you tune constants without
  re-walking.
- This replaces the synthetic GPS error model the meeting distrusted with the
  recorded data.

**As built, T4.1–T4.2 (2026-12-13):**
- `lib/testLogExport.ts` (pure, Node-safe): `toGeoJSON` (layers route / beacon / fix /
  track / event / shadow_confirm / truth in a `layer` property; fix properties flattened,
  strategy outputs as the tracks; undone marks kept with `undone: true`), `toGPX`
  (GPX 1.1, raw fixes + one `<trk>` per strategy, beacons as `<wpt>`; accuracy left out:
  GPX has no field for it). `lib/testLogExportFiles.ts` writes `<sid>/export/<sid>.geojson`
  and `.gpx` before both Share buttons; `check_zip.mjs` checks them. 6 tests (RFC 7946
  structure + round trip, every layer, GPX well-formed).
- `gpsStrategy.ts`: `StrategyParams` / `DEFAULT_PARAMS` (= the constants) passed to the
  stateful strategies; `STRATEGIES[id]({avgN, params})`. The app never passes params.
- `tools/arrival_sim/replay_session.mts`: rebuilds Navigate's per-fix inputs from the
  session's own records (prior, radii, target, re-route trips, strategy switches) and runs
  every strategy + a `ShadowArrivalTracker` per strategy (the selected one too, compared
  with `turn_now`). Events / shadow confirms are matched to the fix whose record follows
  them in the file (they are stamped at log time). Positions match the logged ones within
  0.1 ft (timestamps are stored to the ms; the app's were sub-ms). `--strategy-params JSON`,
  `--avg-n N` for tuning (then no comparison). Writes `out/replay_<sid>.csv` + `.json`.
- CP5 session: 18 turn_now and 109 shadow_confirm reproduced within 1 ft, through 9
  re-routes: MATCH.

### CHECKPOINT CP7: offline tools agree with the app — PASSED 2026-12-13
This is the last checkpoint before the Prospect Park walks.

**Test:**
- Export the CP5 session. Open the GeoJSON in geojson.io and QGIS, and the GPX in
  any GPX viewer.
- Run `replay_session.mts` on the CP5 session.

**Pass:**
- GeoJSON is valid and every layer appears (fixes, every track, events, truth taps,
  route, beacons).
- For the selected strategy, the replay's turn-trigger distances match the live
  `turn_now` events within 1 ft.
- For shadow strategies, they match the `shadow_confirm` events within 1 ft.
- The replay's error at truth taps matches the Test logs screen.
- If any of these differ, the app and the simulator are running different logic.
  Fix that before collecting field data, or the field results can't be trusted.

---

## Phase 5 — Field validation (Prospect Park) — needs a phone, not a checkpoint

Everything up to CP7 is verified in the Simulator. This phase collects real GPS
data and can only happen if the app is put on a phone (Xcode or TestFlight). It
is listed so the plan is complete. It does not block any checkpoint, and the
Simulator-only items in "Testing strategy" are verified here for the first time.

### T5.1 Phone smoke test (S)
- 10-minute loop near home: 3 truth taps, screen locked for half of it, test mode
  on, motion on.
- Check: contiguous `seq` across the locked period, no `gps_gap` events longer than
  expected, and the zip opens on the Mac.

### T5.2 Prospect Park protocol (walks)
- Path types: wide paved drive, narrow footpath, path under tree cover, open lawn
  edge, near buildings (Grand Army Plaza side), and a fountain / POI destination.
- Each route walked 3 times. Cellular data **on** every time (assisted GPS for
  consistent cold starts). The same carry position per set of walks, recorded in
  `meta`.
- Truth tap at every corner and beacon. Shadow mode on.
- Export after every walk (AirDrop to the Mac and copy to Google Drive).
- Results go into T4.2 replay and the Test logs stats. Findings go to Giles
  (Slack) and Yongqing (IMU / smoothing).

---

## Tests and checks (every phase)
- `npm test`: the existing 253 tests plus new ones (`testMode`, `testLog`,
  `gpsStrategy`, `testLogStats`, `testLogExport`).
- `npm run check` (svelte-check).
- `parity.test.ts` stays green, since `beacon.ts` is untouched.
- Simulator GPX run after each phase. Confirm test mode off means no files are
  written.

## Open items / follow-ups (not in this plan)
- Whether production should also process every batched fix (not just
  `locations.last`).
- An arrival-rule dropdown (smaller radius / longer dwell) as a second test switch.
- Offline map tiles (PMTiles of Prospect Park) if signal is ever a problem.
- Optional live mirror to the laptop over the iPhone hotspot
  (`tools/testlog_receiver.mjs`, which needs `NSAllowsLocalNetworking`).
- Moving NL / OSRM / Overpass to our own Fly account (optional: T1.9 already keeps a
  local copy of every exchange, so we don't need Ari for data).

## Size legend
S = under half a day · M = about 1 day · L = 2+ days
