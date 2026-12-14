# Test mode checkpoint log

One entry per checkpoint in `plan.md`: date, what was tested, results, open issues.

## CP0: baseline (2026-12-12) — PASSED

**Phase 0 work:** branch `shubham/test-mode`; `@capacitor/filesystem` 7.1.9;
`Info.plist` `UIFileSharingEnabled` + `LSSupportsOpeningDocumentsInPlace`;
`npx cap sync ios`.

**Incident:** the first Simulator build failed with duplicate symbols in
CapacitorCordova. Cause: iCloud Desktop sync created 3,648 " 3" conflict copies
in `node_modules` and `ios/` on 2026-11-16. Fix (approved): removed 6 verified
byte-identical copies under `ios/App/App` (`config 2.xml`, `config 3.xml`,
4 `* 2.wav`), reinstalled `node_modules` with `npm ci`, re-synced Pods. The
same thing can happen again while the repo lives on the iCloud Desktop:
if a build fails with duplicate symbols, check for `* [0-9].*` files first.

**Repo moved (2026-12-12, after CP0):** iCloud recreated 3,713 duplicates within
an hour of the clean-up, so the repo was copied to `~/Developer/Pharos` (rsync
without `node_modules`, `Pods`, duplicates or iCloud attributes), then
`npm ci` + `cap sync ios`. Verified: same HEAD, same uncommitted work, `git fsck`
clean, 0 duplicates, 0 cloud-only files. The Desktop copy was left untouched.

| Check | Result |
|---|---|
| `npm test` | 277/277 passed (before and after the reinstall) |
| `npm run check` | 0 errors, 0 warnings |
| Simulator build (iOS 26.4) | BUILD SUCCEEDED |
| Simulator launch | App opens on the Plan screen |
| Reference walk (`tools/regression`) | Recorded `baseline_cp0.json`: 37 cues, arrives at fix 220 |
| Reference walk determinism | Two runs from fresh reloads: IDENTICAL |
| T0.3 driver unit tests (`simTest.test.ts`) | 9/9 passed; full suite 286/286, 0 type errors |
| Driver absent from a normal web build | 0 bundle files mention `pharos-simtest` (present only with `VITE_SIMTEST=1`) |
| Simulator reference walk ×2 (`sim_walk.sh`) | Both arrived (t = 428 s), 35 cues each: MATCH (same texts and order, timing within 2 s). Saved as `baseline_sim_cp0/` |
| Simulator vs browser cue texts | Same turns, same order, same beacons (3, 5, 6, 7, 9, 10, 11, 13, 14, 18, 21) and arrival. Differences explained below |
| CPU/memory baseline (Simulator, app + WebContent) | mean CPU 3.8% / 4.1%, p95 7.0% / 7.2%; memory app ~365–400 MB at start settling to ~180–200 MB, WebContent ~120–180 MB |
| Driver lock check | Debug app + normal web bundle: a driver command produced no ready/actions/state files |
| Browser regression after T0.3 (App/Navigate/main changed) | IDENTICAL to `baseline_cp0.json` |

**Simulator vs browser differences (expected, not regressions):** the two runs
receive different GPS streams. The browser feeds one fix per second exactly from
`reference_track.json`, including 5 s standing at the start. The Simulator
interpolates between the waypoints at its own pace (428 s instead of ~240 s) with
no standing phase. So the "in about N feet" approach distances differ by 10–30 ft,
the browser's start-of-walk off-route cue doesn't occur, and at the sharp left the
browser skips beacons 15–17 ("Passed beacon 14…") while the Simulator confirms
beacon 18 with "Turn sharply left now". The regression gates are therefore
browser-vs-browser (exact) and Simulator-vs-Simulator (`compare_sim.mjs`).

**Driver design change during T0.3:** `pharos://simtest` links via `simctl
openurl` make iOS ask "Open in Pharos?", which a script can't answer. The driver
now uses a command file + Darwin notification (`notifyutil`); `plan.md` updated.

**Not verified on hardware (Simulator limits):** compass, step counter, motion
sensors, battery, real GPS behaviour.

Testing strategy changed 2026-12-12: all checkpoints are tested in the Xcode
Simulator only (no physical iPhone). Device run and battery baseline were dropped
from CP0; see "Testing strategy" in `plan.md`.

**Observations in today's app (not regressions; for later investigation):**
- Fix 7: "You appear to be off route. 46 feet from the path" then "Back on route"
  one fix later, at the start of the walk, with only ~3 m of simulated noise.
- Fix 181: "Passed beacon 14 of 21. Continuing to beacon 18" — beacons 15–17 at
  the sharp left turn were skipped.

## CP1: native logger captures every fix (2026-12-13) — PASSED

Built: T1.1 (`lib/testMode.ts`), T1.3 (native raw logger in `BackgroundNav.swift`;
GPS encoding and disk I/O moved off the location callback thread onto the
writer's serial queue), T1.4 (TS bindings, `PositionFix.raw`), driver actions
`test-mode`, `native-log-start/stop`, `inject-batch`, native counters in
`dump-state`. `sim_walk.sh` gained `--interval` and `--duration`, relaunch
after `terminate`, and closes an open native log at the end. New tools:
`make_long_track.mjs` (5-leg back-and-forth over 80% of the route; navigation
stops GPS on arrival, so "reference ×5" would not work) and `check_cp1.mjs`.

| Check | Result |
|---|---|
| `npm test` / `npm run check` | 296/296 (+5 testMode, +5 driver) / 0 errors, 0 warnings |
| Reference walk, native log on (`cp1_ref`) | 426 fixes, seq 1..426 contiguous, file = plugin `received` = 426, all JSONL valid, all schema fields present; cues MATCH `baseline_sim_cp0` |
| Long walk 20 min, 5 min backgrounded (`cp1_long`) | 1192 fixes, contiguous, = plugin counter; 296 fixes with `app:"background"`, longest background gap 1012 ms (limit 3 s) |
| Batched delivery, `inject-batch?n=5` ×3 (`cp1_batch`) | batches at seq 60, 125, 190, each [0,5]..[4,5], all written; 254 = counter |
| Force-quit at 120 s (`cp1_kill`) | 119 complete lines, no partial line, last fix 0.4 s after the scripted terminate time: nothing measurable lost (design bound 5 fixes / 5 s) |
| Fast playback 0.2 s for 60 s (`cp1_fast`) | 291 fixes, median interval 208 ms, contiguous, no corrupt lines |
| Flag off (`cp1_flagoff`) | no `PharosTestLogs/` created; cues MATCH `baseline_sim_cp0` |
| Browser regression walk | IDENTICAL to `baseline_cp0.json` (37 cues) |
| CPU, reference walk, app+WebContent mean | 4.04% vs CP0 3.90% (+0.14 pp; limit +5). Same method (`check_cp1.mjs`) on both |
| Memory, 20-min walk | app+WebContent minute 2 → last minute: −36 MB (limit +20 MB) |

**Not verified on hardware (Simulator limits):** `heading.jsonl` is created and
stays empty (no compass); `motion.csv` path not exercised (no device motion).

**Notes:**
- The Simulator reports `app:"inactive"` (not `active`) for the foreground app
  while the Simulator window isn't focused; backgrounding correctly gives
  `background`.
- Injected batch fixes carry `sim:false` (synthetic `CLLocation`s have no
  `sourceInformation` flags set); real playback fixes are `sim:true`.
- `JSONSerialization` writes doubles with up to 17 digits (e.g.
  `40.658073520000002`); harmless, ~10% larger files.
- `simctl terminate` is a hard kill, so this tested the worst case (no
  `willTerminate` flush).

## CP2: complete, trustworthy walk recordings (2026-12-13) — PASSED

**Phase 1 work since CP1:** T1.7 events (+ speech via the announce tap), T1.8 Mark
corner, T1.9 local copy of every server exchange (`_net/`, `_plans/`, `planRef`),
T1.10 Share test log (self-contained zip). Also: the broken `navigator.vibrate`
fallback removed; ground rule 2 corrected (Ari's servers are fine, everything is
also logged locally).

**Gate:** `npm test` 337/337 (29 files, parity 11/11), `npm run check` 0 errors,
browser flag-off walk IDENTICAL to `baseline_cp0.json`, browser test-mode walk
IDENTICAL + session PASS.

**Simulator runs** (`tools/regression/runs/`, all `check_session.mjs` PASS):
| Run | What | Result |
|---|---|---|
| `cp2_main` | test mode on; marks at the turns at 63 / 217 / 330 s, undo at 220 s; background 90–150 s | 427/427 gps seqs have fix records; longest gap 1014 ms (also in background); 39 cues all logged as speech, turn_now 10 = 10 turn-now cues; 3 marks + 1 undo (separate record), raw error 5–7 ft to the nearest beacon; app_background/foreground events |
| `cp2_detour` | detour track | off_route ×3, back_on_route ×2, live re-route (OSRM + 4 Overpass captured, plan file + `reroute.planRef`); 45 cues, turn_now 11 = 11 |
| `cp2_off_mid` | `test-mode?on=0` at 120 s | session ended with an `end` record (reason test_mode_off, `test_mode_off` event); navigation went on and arrived |
| `cp2_preset` | `plan-preset` of russ_robbie__Route_12, walked; share without and with the sheet | `_plans/<id>.json` with the 4 Overpass planning exchanges, `meta.planRef` = it; share zip PASS (`check_zip.mjs`: 6 files incl. the plan file and `_net/`, every file parses); sheet screenshot `runs/cp2_preset/share_sheet.png` |
| `cp2_nl` | `plan-nl` "Walk to Grand Army Plaza in Brooklyn", 40 s | plan file with nlContext Overpass, pharos-nl `/nl-route` (utterance + full response), Nominatim, OSRM, 4 Overpass; `meta.planRef` matches |
| `cp2_flagoff` | flag off | cues MATCH `baseline_sim_cp0`; no `PharosTestLogs/` written |

**Harness fixes found during CP2:**
- `sim_walk.sh` closed any open native log before `stop`; in a fixed-duration test
  run that stripped `seq` from the session's last fix. Now only when the run itself
  sent `native-log-start`.
- `check_session.mjs` compared all of a walk's cues with a session that ended
  mid-walk; it now uses only the cues spoken while the session recorded.
- The flag persists in localStorage, so a run after a test-mode run launched with
  capture on (an empty `_net/` appeared in the first flag-off run). `sim_walk.sh` now
  turns test mode off at the end of every run; the flag-off run was redone clean.
- New: `--plan ACTION` (plan instead of load-trip, 180 s ack), `--post ACTION`,
  share zip pulled to `runs/<name>/share.zip`.

**Open issues / notes:**
- The first NL attempt ("Take me to the Prospect Park Boathouse") was refused by the
  app: pharos-nl resolved it to a "Boathouse Drive" ~1,500 miles away. Correct
  handling of a bad parse, but worth knowing for field use.
- Native `TestNetLog` (model downloads) compiles but was not exercised: the camera
  features are absent on the Simulator.
- A stale system "Open in Pharos?" prompt (from an old `pharos://` link) survived
  across app launches until the Simulator was rebooted; not caused by the app.

## CP3: GPS methods proven on recorded fixes (2026-12-13) — PASSED

**Tested offline** with `node --experimental-strip-types tools/arrival_sim/strategies_offline.mts --seeds 20`
(results `tools/arrival_sim/out/strategies_offline.json`; tracks for geojson.io in
`out/strategies_<input>.geojson`): all 7 strategies (+ avg-n windows 3 and 8) over the
5 CP2 Simulator recordings and 40 walks from arrival_sim's calibrated GPS model (fountain
calibration: error scale 0.6, error time constant 10 s, lag 0; Prospect 4 m / Central 7 m
accuracy; a pedometer reading 6 % long).

**Pass criteria:**
- Runs on every input with no NaN, no jump > 300 ft between outputs, nothing > 500 ft
  from raw: **0 failures**.
- `snap-blend` = the app's logged `eff` position on every fix of every CP2 recording:
  **0 mismatches** (Simulator accuracy is 5 m, under the 8 m blend threshold; the blend
  itself is pinned bit-identical by the unit test's accuracy sweep).
- Against the true path (calibrated walks, mean over 20 walks):

| strategy | Prospect mean / p95 ft | Central mean / p95 ft | along bias ft (- = behind) | error at corners ft (P / C) |
|---|---|---|---|---|
| raw | 8.3 / 18.1 | 14.2 / 31.1 | +0.2 | 8.3 / 13.9 |
| snap-blend | 8.2 / 17.5 | 12.9 / 28.2 | +0.2 / +0.8 | 7.7 / 12.7 |
| snap-hard | 5.5 / 14.9 | 9.4 / 26.4 | +0.5 / +1.6 | 4.7 / 9.2 |
| avg-n (N=3, new default) | 8.7 / 18.2 | 13.7 / 29.8 | **−4.2** | 8.5 / 13.2 |
| wavg | 8.5 / 17.6 | 13.4 / 28.6 | **−4.2** | 8.4 / 12.9 |
| kalman-cv | 8.2 / 17.3 | 13.6 / 28.4 | −0.4 / −0.7 | 8.6 / 13.8 |
| along-1d | **4.1 / 11.0** | **7.0 / 19.0** | +0.5 / +1.7 | 4.7 / 9.1 |

- **Tuned here:** avg-n with N=5 was worse than raw (10.8 vs 8.3 ft) because the mean
  runs ~(N−1)/2 fixes behind the walker (−8.4 ft; N=8: −14.8 ft, 15.5 ft error). Default
  changed to N=3 (−4.2 ft, about level with raw, better in Central). 5 and 8 stay
  selectable.
- **Known reasons, not tuned:** avg-n(3) and wavg are 0.2–0.4 ft worse than raw in
  Prospect Park: their ~4 ft lag at walking pace. kalman-cv ≈ raw: the calibrated error
  is correlated over ~10 s, slower than a position filter can average out.
- **Lag recorded** (Simulator recordings, where raw = the replayed track): avg-n −4.8 ft
  (old N=5), wavg −2.5, kalman −0.2, along-1d −1.0, snap −0.9. A late bias makes turn
  cues fire past the corner: watch avg-n / wavg turn timing at CP4.
- In the Simulator recordings snap-hard / along-1d sit ~8 ft from "truth" because the
  replayed track carries make_track.mjs's deliberate AR(1) noise; they put it back on the
  route (correct).

**Gate:** `npm test` 355/355 (parity included), `npm run check` 0 errors, browser flag-off
IDENTICAL, Simulator flag-off (`cp3_flagoff`, rebuilt) MATCH `baseline_sim_cp0`, no
`PharosTestLogs/` written.

**Note:** one unit test (testLog meta) hard-coded the old avg-n default; caught by the
gate's full suite and updated.

## CP4: navigation still safe with every GPS method driving it (2026-12-13) — PASSED

**Deviation from the plan's test list (recorded here):** the 7 × 3 strategy matrix ran
in the browser harness (same JS strategy/arrival/off-route code, ~15 s per walk)
instead of 21 Simulator walks (~3 h); the Simulator ran the switch walk, the two
riskiest combinations and the flag-off regression. Detour and double-back browser
walks ran `--offline`, so a live re-route can't replace the trip mid-test.

**Found and fixed during CP4 (with Shubham's go-ahead):** off-route/backtrack used
the navigation projection's continuity prior, which follows the selected strategy,
so the same raw fixes measured differently (snap-hard / along-1d missed the first
off-route that raw fired). Safety now has its own prior (`lastSafetyAlongFt`), updated
only from the raw projection and seeded with the beacon today's start rule picks for
the raw fix (`startBeaconFor`, shared with `syncStartBeacon`); steps fusion uses it in
test mode. Commit `892c70d`.

**Browser matrix** (`node tools/regression/check_cp4.mjs --prefix bw4 --switch runs/cp4_switch`: PASS):
| strategy | turn_now | off_route (same fix as raw) | back_on | backtrack | arrives on double-back |
|---|---|---|---|---|---|
| raw | 9 | 3 (0.0 ft) | 3 | 2 | yes |
| snap-blend | 9 | 3 (0.0 ft) | 3 | 2 | yes |
| snap-hard | 9 | 3 (0.0 ft) | 3 | 2 | yes |
| avg-n | 9 | 3 (0.0 ft) | 3 | 2 | no |
| wavg | 9 | 3 (0.0 ft) | 3 | 2 | no |
| kalman-cv | 10 | 3 (0.0 ft) | 3 | 2 | yes |
| along-1d | 11 | 3 (0.0 ft) | 3 | 2 | yes |
- snap-blend with test mode on: cues IDENTICAL to CP0 (browser) — the move into
  gpsStrategy.ts changed nothing.
- 7 distinct turn-timing patterns: the dropdown changes something.
- Double-back arrival is informational (Shubham agreed it is not a CP4 criterion): the
  track's walker stops ~20 ft short, just outside beacon 20's confirm zone; raw arrives
  only on noise spikes, the smoothing methods (avg-n, wavg) correctly don't.

**Simulator** (rebuilt at `892c70d`):
- `cp4_switch`: snap-blend → kalman-cv at 100 s → along-1d at 220 s, shadow on: nav
  jump 3.2 ft (gap 2.2 + step 4.6) and 6.5 ft (gap 7.8); 2 strategy_change; beacons
  confirmed 0–14,16,18–21 strictly increasing (15/17 fast-forwarded); session PASS.
- `cp4_detour_along`: along-1d driving: off_route ×2, live re-route, arrived; PASS.
- `cp4_dbl_avgn`: avg-n driving: off_route ×4 then a live re-route 2 s after the turn
  back, so the walker was on a new route and no backtrack was due. The re-route
  decision runs on the raw safety projection (strategy-independent, shown above); the
  offline browser run, where the re-route fails, shows backtrack ×2 under avg-n.
- `cp4_flagoff`: MATCH `baseline_sim_cp0`, no `PharosTestLogs/`.

**Gate:** `npm test` 361/361, `npm run check` 0 errors, browser flag-off IDENTICAL.

## CP5: shadow mode complete and affordable (2026-12-13) — PASSED

**Simulator** (rebuilt at `d8f1978`, T2.3 included), 20-minute long walk
(`reference_long.waypoints`, 5 legs back and forth), three times; checked with
`node tools/regression/check_cp5.mjs --shadow runs/cp5_shadow --noshadow runs/cp5_noshadow --off runs/cp5_off`: PASS.
| criterion | result | limit |
|---|---|---|
| every fix holds all 7 strategy outputs (shadow on) | 1198/1198 | all |
| shadow_confirm for the turn beacons navigation confirmed | 100 % for each of the 6 shadow methods (235 confirms) | most |
| speech with shadow on vs off | 108 vs 108 cues, same sequence (even with 9 live re-routes per walk) | identical |
| procMs per fix (shadow on) | p50 1 ms, p95 3 ms, max 22 ms | p95 < 5 ms |
| CPU app + WebContent mean | shadow 4.48 %, shadow off 4.19 %, test off 4.09 % → **+0.39 pp** | ≤ +8 pp |
| memory growth (minute 2 → last minute) | shadow −114 MB, shadow off −46 MB, test off −24 MB | ≤ 30 MB |

- Flag-off regression: `cp5_flagoff` MATCH `baseline_sim_cp0`; neither `cp5_off` nor
  `cp5_flagoff` wrote `PharosTestLogs/`. Browser flag-off IDENTICAL; `npm test` 361/361,
  `npm run check` 0 errors (no app code changed since CP4's gate).
- Not verifiable in the Simulator (recorded as such): battery drain, heat, audio
  stutter on real hardware. The Simulator runs on the Mac's CPU, so the 3 ms p95 keeps
  headroom against the phone's 20 ms budget but is not a phone measurement.
- Note: the long walk's leg reversals go > 50 ft off route, so every run re-routed live
  ~9 times (pharos-osrm + Overpass, all captured in `_net/`).

## CP6: the map and stats are correct and hold up on long walks (2026-12-13) — PASSED

**Built (Phase 3):** RouteMap test layers (raw fixes by accuracy, per-strategy tracks,
event / shadow / truth pins, scrub cursor; checkbox layer list), live map in Navigate
with Follow me, Test logs tab (list / open / share / delete with in-app confirm;
session view with map, time slider, turn-beacon table, error at corner taps,
recording quality), `lib/testLogStats.ts`.

**Results:**
| check | result |
|---|---|
| stats on `app/test/fixtures/session-small/` | 9/9 tests match the hand-computed values |
| three turn_now distances on a real walk (cp2_main) vs an independent hand calculation | 5.14 / 10.19 / 6.06 ft, all MATCH the table |
| 2-hour synthetic session (7,188 fixes × 7 tracks, 18 MB; `make_long_session.mjs`) | opens in 235–239 ms in the Simulator (limit 2 s) |
| scrub | cursor to fix 3,594 (middle) and 7,187 (end); screenshots `runs/cp6_logs2/03_*`, `04_*` |
| layer toggles | raw and avg-n track toggled off; accuracy colours per band (unit-tested `accColor`) |
| delete | in-app confirm dialog (screenshot `07_confirm`); only that walk removed, the 2 others kept |
| test mode off | Test logs tab gone, back to Plan (screenshot `08_flag_off`) |
| live map during the 20-min long walk (`cp6_livemap`, map shown + follow) | procMs p95 3 ms, CPU +1.23 pp over test off, no memory growth, speech identical to shadow off: CP5 limits met |
| flag-off regression | `cp6_flagoff2` MATCH `baseline_sim_cp0`, nothing written (`cp6_flagoff` had one Simulator playback stall: every text matched, a constant 2.1–2.3 s shift from cue 13; rerun matched) |

**Memory criterion — decided with Shubham (2026-12-13):** the plan's "memory stays under
500 MB" is read as **the Test logs screen's own cost: ≤ 100 MB over the app's baseline**.
Why the absolute 500 MB was set aside: the app already sits at ~503 MB in the Simulator
while simply navigating, with test mode off too (CP5 test-off walk 508–520 MB). That is
a Debug build with the native ML/AR frameworks linked, measured as Mac RSS (app +
WebContent), which over-counts against iOS's physical-footprint limit; the Simulator
enforces no memory limit at all. Measured: 2-hour session open ≈ +70 MB steady (~570 MB
vs ~503 MB) → passes. A transient ~+200 MB peak (698–722 MB) occurs for a few seconds
while switching to the Test logs tab (Navigate torn down, the logs screen built); not
pursued, since all test-mode code is removed before shipping.

**Found and fixed:** opening a second walk reused the first walk's map (route and layer
toggles stale) → keyed on the session id (`6849c5f`), verified in `cp6_logs2`. Event
pins moved to the canvas renderer for long walks (`9c6a2ea`).

**Follow-up for the clean (shipped) app, not test mode:** measure a Release build's
physical footprint during backgrounded navigation (screen off) before shipping — iOS
kills memory-heavy background apps first under pressure, which would stop guidance.
Ideally on a real iPhone (Xcode memory gauge); in the Simulator, `footprint` on the app
process is the closer proxy.

**Gate:** `npm test` 371/371, `npm run check` 0 errors, browser flag-off IDENTICAL.

## CP7: offline tools agree with the app (2026-12-13) — PASSED

Last checkpoint before the Prospect Park walks.

**Exports (T4.1):**
- CP5 session (`tools/arrival_sim/out/cp7_exports/`, for geojson.io / QGIS / a GPX viewer):
  GeoJSON 2.26 MB, 1,597 features, 0 invalid geometries (RFC 7946 structure checked);
  layers route 1, beacon 22, fix 1,198, track 7, event 134, shadow_confirm 235 (no taps in
  that walk). GPX 0.95 MB: raw fixes + all 7 strategy tracks, well-formed.
- New Simulator walk with taps (`cp7_marks`: reference walk, shadow on, marks at 63 / 217
  (undone at 220) / 330 s): Share wrote `export/<sid>.geojson` + `.gpx` into the zip;
  `check_zip.mjs` PASS (7 files); its GeoJSON has every layer incl. truth (#1, #2 undone,
  #3).
- Not done: opening the files in QGIS / geojson.io by hand (no QGIS or GDAL on this Mac);
  the structural checks stand in. Size note: GeoJSON is ~6.8 MB/h (every fix keeps all
  its logged fields) vs the plan's 0.6 MB/h estimate; GPX ~0.36 MB/h per track as planned.

**Replay (T4.2, `node --experimental-strip-types tools/arrival_sim/replay_session.mts <run>`):**
| session | turn_now (selected) | shadow_confirm | tap errors | positions | result |
|---|---|---|---|---|---|
| CP5 long walk (1,198 fixes, 9 re-routes) | 18/18 within 1 ft | 109/109 within 1 ft | no taps | ≤ 0.033 ft | MATCH |
| cp7_marks (427 fixes, 3 taps, 1 undone) | 10/10 within 1 ft | 60/60 within 1 ft | 8/8 rows equal to the Test logs screen | ≤ 0.004 ft | MATCH |
- Replay error at the 2 active taps (this Simulator walk): along-1d 1.9 ft, snap-hard 1.5 ft,
  raw / snap-blend 6.0 ft, avg-n / wavg 5.8 ft, kalman-cv 5.0 ft.
- Found while building it (fixed in the tool, not the app): events and shadow confirms are
  stamped at log time, so they are matched to the fix whose record follows them; re-routes
  change the beacons, so each fix is compared with its own trip's geometry.

**Flag-off:** `cp7_flagoff` MATCH `baseline_sim_cp0`, nothing written. **Gate:** `npm test`
377/377, `npm run check` 0 errors, browser flag-off IDENTICAL.
