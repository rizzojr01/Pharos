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
