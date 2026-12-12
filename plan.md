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

### Phase 1 done when
- A Simulator GPX walk and a real 10-minute device walk each produce a session folder
  with contiguous `seq`, a `fix` record for every gps.jsonl line, events and truth
  taps, and a summary.
- The zip AirDrops to the Mac and opens.
- With test mode off, a walk writes nothing and behaves as before. `npm test` and
  `npm run check` pass.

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

### T2.3 Shadow arrival confirmers (M)
- In shadow mode, each non-selected strategy gets its own `ArrivalConfirmer`
  (`lib/arrival.ts`) plus its own armed state, fed from that strategy's projection
  against the current target beacon.
- When one would fire, log `shadow_confirm` with the strategy id, beaconIdx and
  aheadFt. This gives turn-trigger distances for every method from one walk.
- It never affects navigation, speech or audio.

### T2.4 Dropdown UI (S)
- Test fieldset: a native `<select>` (VoiceOver-friendly) labeled "GPS solution"
  with each strategy's label; a "Shadow all methods" checkbox; and an N select
  (3/5/8) shown when `avg-n` is selected.
- Changeable while running; speaks "GPS solution: Kalman filter."
- Saved to the `pharos.test.*` keys.

### Phase 2 done when
- Strategy unit tests pass and the `snap-blend` regression matches.
- On a Simulator GPX walk, switching strategies changes the turn timing seen in
  events, and off-route still fires when walking 100 ft off the route under every
  strategy.
- The `fix` records hold all 7 outputs, and `shadow_confirm` events appear.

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

### Phase 3 done when
- A recorded session opens, replays, and the stats table matches hand-computed
  values for a small fixture session (`app/test/fixtures/session-small/`).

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
