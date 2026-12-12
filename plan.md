# Test mode — task plan

**Status:** planned, nothing implemented (2026-12-12).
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
2. **All data on our own devices and accounts.** Nothing goes to `pharos-nl`,
   `pharos-osrm` or `pharos-overpass`. Those Fly apps and the upstream repo
   (`arikanev/Pharos`) are Ari's, and we can't read data back from them. Our fork
   is `rizzojr01/Pharos`.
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
2. **Flag-off regression:** run the reference Simulator walk (recorded at CP0)
   with test mode **off**. The spoken cues must be the same, in the same order, at
   the same beacons, and no files may be written to `PharosTestLogs/`.
3. Commit, tag `test-mode-cpN`, and push to `origin/shubham/test-mode`, so there's
   a known-good point to return to.
4. Write a short note in `checkpoints.md` (repo root): the date, what was tested,
   the results and any open issues.
5. **If a criterion fails:** fix it before continuing. If the fix is a design
   change, update this plan first.

| CP | After | Main risk it catches | Where tested |
|---|---|---|---|
| CP0 | Phase 0 | Plugin/config changes broke the build or the app | Simulator + device |
| CP1 | T1.3–T1.4 native logger | Dropped fixes, background gaps, battery drain | Simulator + device, screen locked |
| CP2 | End of Phase 1 | Incomplete or corrupt logs; flag off not truly off | Device, 10-minute walk |
| CP3 | T2.1 strategies (before they drive navigation) | A method that looks fine on synthetic data but fails on real fixes | Offline, on CP2 recordings |
| CP4 | T2.2 + T2.4 pipeline + dropdown | Navigation or off-route safety broken by a method | Simulator + supervised device walk |
| CP5 | End of Phase 2 | Shadow mode too slow or too battery-hungry | Device, 30-minute walk |
| CP6 | End of Phase 3 | Map slow or crashing on long sessions; wrong stats | Simulator + device |
| CP7 | End of Phase 4 | Exports or replay disagree with the in-app numbers | Mac |

Device builds: install through Xcode, or TestFlight for walks away from the laptop
(see `.claude/docs/testflight.md`).

---

## Data layout (the target every task writes to)

```
iPhone: Files → On My iPhone → Pharos → PharosTestLogs/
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
| `fix` | every position fix the JS layer sees | `t`, `seq` (matches gps.jsonl), source (`bg-native` / `web` / `vps`), VPS fix + accuracy if present, steps output + stepsSource + strideScale, every strategy's `{id: {lon, lat, ...debug}}`, `selected`, raw projection {alongFt, offRouteFt}, nav projection {alongFt, offRouteFt}, beaconIdx, distFt, aheadFt, targetBearing, bearingDiff, arrivalRadiusFt, innerRadiusFt, armedIdx, confirmerHits, arrival path (`along` / `circle`), heading {deg, source, confidence, headYaw}, audio {pan, gain, gpsAttenuation}, `skipped` reason if `update()` didn't run (for example `no-heading`, `no-trip`) |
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

### CHECKPOINT CP0: baseline before any feature code
**Test:**
- Build and run on the Simulator and on the iPhone. Plan a route, start, walk it,
  and arrive.
- Create the **reference Simulator walk**: one Xcode GPX file
  (`tools/arrival_sim/data/reference_walk.gpx`) covering at least 2 turns, a
  crossing and a final destination. Run it with test mode off, then write down the
  spoken cues in order and which beacon each fired at. Every later checkpoint
  compares against this.
- **Battery baseline:** a 30-minute device walk with the current app. Note the
  battery % used, the phone model and the screen state. CP1 and CP5 compare
  against it.

**Pass:** the app behaves as before the plugin and Info.plist changes. The
reference walk and the battery baseline are recorded in `checkpoints.md`.

---

## Phase 1 — Capture everything (run real walks after this phase)

### T1.1 Test flag module (S)
- New `app/src/lib/testMode.ts`, with a doc comment explaining it's a personal tool,
  never shipped.
- Keys: `pharos.testMode` ("1"/"0", default off), `pharos.test.strategy` (default
  `snap-blend`), `pharos.test.shadow` (default on), `pharos.test.avgN` (default 5),
  `pharos.test.motion` (default off), `pharos.test.carry` (hand / pocket / lanyard).
- Exports: `isTestMode()`, `setTestMode(on)`, a Svelte `writable` store
  `testModeStore`, and getters/setters for each key.
- Test: `app/test/testMode.test.ts` covers defaults, round trip and bad values
  falling back to defaults.

### T1.2 Settings UI for the flag (S)
- `Navigate.svelte`: a new `<fieldset class="mode-switch"><legend>Test</legend>`
  with Off/On buttons, next to the existing GPS fieldset (~L3415). Same markup
  pattern, `aria-pressed`.
- Optional hidden entry: tap the build number 5 times to show the fieldset.
- When on, also show (Phase 2 fills these in): Carry position selector, Motion
  sensors checkbox (with the "~20 MB/h" hint), and a link to the Test logs tab.
- Spoken confirmation via `announce` ("Test mode on.").
- Turning it off mid-walk calls `testLog.end("test_mode_off")` and returns to the
  production path.

### T1.3 Native raw logger in BackgroundNav.swift (L) — *the "no missed fixes" task*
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
- Test: run on the Simulator with Xcode GPX playback, then check `seq` is
  contiguous, the line count matches the delivered fix count, and the file is
  valid JSONL.

### T1.4 TS bindings for the native logger (S)
- `app/src/lib/backgroundLocation.ts`: add the new fields to `BackgroundLocationFix`
  (all optional) and wrappers `safeStartTestLog`, `safeStopTestLog`,
  `safeTestLogStatus`, `safeTestLogInfo`.
- `app/src/lib/sensors.ts`: carry `seq`, `rx` and the extra fields through to
  `PositionFix` (all optional, so production code is unaffected).
- Web/dev fallback (no native plugin): the JS session writes its own `gps.jsonl`
  from `Geolocation.watchPosition` fixes, with the fields the web API has.

### CHECKPOINT CP1: the native logger captures every fix
Everything else is built on this, so it gets the most thorough test. For this
checkpoint, start and stop the native log from a temporary debug button (removed in
T1.6).

**Test:**
- **Simulator:** play the reference GPX. Then play a GPX with fixes 0.2 s apart,
  to force iOS to deliver fixes in batches.
- **Device, stationary:** 10 minutes standing still (checks that fixes keep coming
  with no distance filter).
- **Device, walking:** 20 minutes, in three stretches: screen on (app open), screen
  locked with the phone in a pocket, and the app in the background behind another
  app.
- **Kill test:** force-quit the app mid-walk, then reopen it and check the file.
- **Motion on:** 10 minutes with 50 Hz motion logging.

**Pass:**
- `seq` is contiguous (no missing numbers) in every run.
- In the Simulator batch test, gps.jsonl has as many lines as fixes delivered, and
  `batch` sizes above 1 appear.
- With the screen locked or the app in the background, fixes continue at about 1 Hz
  (longest gap ≤ 3 s outside known GPS dropouts).
- Standing still still produces about 1 fix per second.
- After force-quit, at most the last 5 s of data is lost, and the file is valid
  JSONL (a partial last line is acceptable but must be detected).
- motion.csv runs at about 50 rows per second, and the posture-based compass logic
  still works (it shares the motion manager).
- All fields from the gps.jsonl schema are present, with −1 sentinels kept.
- Battery: no more than 5 percentage points per 30 minutes above the CP0 baseline
  without motion (record the figure with motion separately).

### T1.5 Session recorder `lib/testLog.ts` (M)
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

### T1.6 Hook the session into Navigate (M)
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

### T1.7 Event hooks (M)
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

### T1.8 Mark corner (ground truth) button (S)
- Shown only while running in test mode: a large button (min 88 pt tall), label
  "Mark corner".
- On tap: `testSession.truth(...)` with raw fix, nav position, nearest beacon idx +
  alongFt and the distance from the tap position to it. Haptic tick + spoken
  "Marked."
- "Undo mark" for 10 s after a tap; this logs a truth record with `undone:true`
  rather than deleting anything.

### T1.9 Plan-time capture of server responses (M)
- Those servers are Ari's and can't be queried later, so in test mode keep the raw
  responses locally.
- `lib/routing.ts`: keep the raw OSRM/Valhalla JSON. `lib/overpass.ts`: keep the
  raw Overpass JSON for each query. `lib/nlRoute.ts`: keep the request utterance +
  parsed response. Nominatim geocode results too.
- `lib/planTrip.ts buildTrip()`: when test mode is on, collect these into a
  `planCapture` object and write `PharosTestLogs/_plans/<tripId>.json`. The trip
  gets a `planRef`, which `meta` copies.
- Mid-walk reroutes go through the same builder, so they write a new plan file and
  the `reroute` event references it.
- "Log route" (`routeLog.ts`): in test mode also write the same payload locally to
  `_plans/<tripId>.logroute.json`.

### T1.10 Native share and export of a session (S)
- Native plugin method `shareSession({ dir })`: zips the session folder with
  `NSFileCoordinator` (`.forUploading`, which produces a .zip with no third-party
  library), then presents `UIActivityViewController` for AirDrop, the Google Drive
  app, Save to Files and so on.
- A Share button on the end-of-walk screen and in Test logs (T3.3).

### CHECKPOINT CP2: complete, trustworthy walk recordings
After this checkpoint, real data collection can start: Prospect Park walks with
today's tracking behavior, even before Phase 2 exists.

**Test:**
- Reference Simulator walk with test mode on.
- **Device:** a 10-minute walk with at least 2 turns, 3 truth taps (one of them
  undone), a deliberate 100 ft detour off the route (to trigger off-route), half
  the time with the screen locked, then Share → AirDrop to the Mac.
- Plan a trip with a natural-language request and check that `_plans/<tripId>.json`
  holds the route, Overpass and natural-language responses.
- Turn test mode off in the middle of a walk.
- Flag-off regression (see the checkpoint rules).

**Pass:**
- Every gps.jsonl `seq` has a matching `fix` record in analysis.jsonl (or a
  `skipped` reason).
- Every event type that happened appears with plausible aheadFt values. Count the
  turn_now cues heard and compare with the turn_now events logged: they must match.
- Truth taps are logged with the nearest beacon; the undone tap is flagged, not
  deleted.
- `summary.json` agrees with a hand count from the files (fix count, longest gap).
- The zip opens on the Mac, and every file in it parses.
- Turning test mode off mid-walk ends the session cleanly (an `end` record is
  present) and navigation continues.
- With test mode off, nothing is written and the reference cues are unchanged.

---

## Phase 2 — GPS tracking methods (dropdown + shadow mode)

### T2.1 Strategy module `lib/gpsStrategy.ts` (L)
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
| `avg-n` | rolling mean of the last N fixes (N = 3/5/8 from settings) | `AVG_N_DEFAULT = 5` |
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

**Build order for Phase 2:** T2.1 → CP3 → T2.2 → T2.4 → CP4 → T2.3 → CP5.
The dropdown (T2.4) is built before CP4, so methods can be switched on the device.

### CHECKPOINT CP3: methods proven on real data before they steer anyone
**Test:**
- Write a small script, `tools/arrival_sim/strategies_offline.mts` (a first slice of
  T4.2), that runs every strategy over the gps.jsonl files recorded at CP2.
- Plot each strategy's track against the raw fixes and the route, using the
  GeoJSON from the script in geojson.io.
- Compute the position error at each truth tap for each strategy.

**Pass:**
- Every strategy runs on every recording without errors, NaN values or
  positions jumping off the map.
- `snap-blend` matches today's app positions from the CP2 logs exactly.
- No strategy is clearly worse than `raw` at truth taps without a known reason. If
  one is, tune it here, while it still costs nothing.
- Record the lag of the smoothing strategies (how far behind the walker they run
  at walking pace): the meeting showed a late bias makes turn cues fire past the
  corner.

### T2.2 Pipeline integration (M)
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

*(Next: T2.4 dropdown, then CP4, then T2.3.)*

### T2.3 Shadow arrival confirmers (M)
- In shadow mode, each non-selected strategy gets its own `ArrivalConfirmer`
  (`lib/arrival.ts`) plus its own armed state, fed from that strategy's projection
  against the current target beacon.
- When one would fire, log `shadow_confirm` with the strategy id, beaconIdx and
  aheadFt. This gives turn-trigger distances for every method from one walk.
- It never affects navigation, speech or audio.

### CHECKPOINT CP5: shadow mode is complete and affordable
**Test:**
- **Device:** a 30-minute walk with shadow mode on and motion off, then the same
  route with motion on.
- Profile one fix's processing time in Safari Web Inspector, connected to the
  phone, with all 7 strategies and 6 shadow confirmers running.

**Pass:**
- Every `fix` record holds all 7 strategy outputs, and `shadow_confirm` events
  appear for at least most of the turn beacons.
- Shadow confirmers never cause speech, haptics or audio changes.
- Processing all strategies takes < 20 ms per fix, and the audio stays smooth (no
  stutter in the beacon tone).
- Battery: no more than 8 percentage points per 30 minutes above the CP0 baseline
  without motion. Note the figure with motion.
- The phone doesn't get noticeably hot.
- Flag-off regression passes.

### T2.4 Dropdown UI (S)
- Test fieldset: a native `<select>` (VoiceOver-friendly) labeled "GPS solution"
  with each strategy's label; a "Shadow all methods" checkbox; and an N select
  (3/5/8) shown when `avg-n` is selected.
- Changeable while running; speaks "GPS solution: Kalman filter."
- Saved to the `pharos.test.*` keys.

### CHECKPOINT CP4: navigation still safe with every method driving it
This is the first time a new method steers the audio and the turn cues.

**Test:**
- **Simulator:** the reference walk once per strategy (7 runs), plus a GPX with a
  100 ft detour off the route and a GPX that doubles back to a past beacon.
- Switch strategies mid-walk in the Simulator twice.
- **Supervised device walk** (another person beside you, on a known safe path):
  15 minutes, switching between `snap-blend`, `kalman-cv` and `along-1d`.

**Pass:**
- `snap-blend` with test mode on gives the same cues as the CP0 reference. The
  move into `gpsStrategy.ts` changed nothing.
- **Off-route fires under every strategy** on the detour GPX, within the same
  distance as with `raw`. This is the safety criterion: a failure blocks
  everything after it.
- Backtrack ("Returning to beacon") works under every strategy.
- Switching strategies mid-walk causes no jump in the audio direction larger than
  the difference between the two positions, no repeated or skipped beacon, and
  logs a `strategy_change`.
- Turn timing visibly differs between strategies in the events (the dropdown does
  something).
- Flag-off regression passes.


---

## Phase 3 — Trajectory map and Test logs screen

### T3.1 RouteMap layers (M)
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

### T3.2 Live map in Navigate (S)
- In test mode, the existing `showMap` RouteMap (~L3205) receives the live layers.
- A "Follow me" toggle keeps the map centered.

### T3.3 Test logs screen (L)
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

### CHECKPOINT CP6: the map and stats are correct and hold up on long walks
**Test:**
- Unit tests: the stats helpers on `app/test/fixtures/session-small/` (a hand-built
  session with known answers).
- Open real sessions: the CP2 walk, the CP5 walk, and a synthetic 2-hour session
  (generated by script, about 7,200 fixes × 7 tracks).
- Live map during a 20-minute device walk with test mode on.

**Pass:**
- The stats table matches the fixture's hand-computed values exactly.
- On a real session, three turn_now distances checked by hand on the map match the
  table.
- The 2-hour session opens in < 5 s on the phone, the time slider scrubs smoothly,
  and the app doesn't run out of memory.
- The live map doesn't slow the navigation loop. Audio stays smooth with the map
  open.
- Layer toggles work, and the accuracy colors match the reported accuracy.
- Delete asks for confirmation and removes only that session.
- With test mode off, the Test logs tab and map layers are not shown.

---

## Phase 4 — Export formats and offline replay

### T4.1 GeoJSON / GPX export (S)
- New `app/src/lib/testLogExport.ts` (pure):
  - `toGeoJSON(session)` → a FeatureCollection with raw fixes as Points (all
    fields as properties), one LineString per strategy track, event and truth
    Points, and the planned route + beacons;
  - `toGPX(session, strategyId)` → one track per strategy.
- Written to `<session>/export/` before Share, so the zip includes them.
- Sizes: GeoJSON about 0.6 MB/h; GPX about 0.3 MB/h per track.
- Test: a round trip on the fixture session; the output validates as GeoJSON.

### T4.2 Simulator replay `tools/arrival_sim/replay_session.mts` (M)
- Input: a session folder (unzipped on the Mac).
- Feeds gps.jsonl fixes, in timestamp order, through every strategy in
  `app/src/lib/gpsStrategy.ts` and the real arrival code (`lib/arrival.ts`), the
  same way `sim_core.mts` reuses app code.
- Output: CSV + a console table of per-strategy turn-trigger distance and error
  vs truth taps. A `--strategy-params` flag lets you tune constants without
  re-walking.
- This replaces the synthetic GPS error model the meeting distrusted with the
  recorded data.

### CHECKPOINT CP7: offline tools agree with the app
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

## Phase 5 — Field validation (Prospect Park)

### T5.1 Device smoke test (S)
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
- Moving NL / OSRM / Overpass to our own Fly account, since planning depends on
  Ari's servers.

## Size legend
S = under half a day · M = about 1 day · L = 2+ days
