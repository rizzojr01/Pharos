# Flag-off regression walk

Proves, at every test-mode checkpoint (`plan.md`), that with the test flag
**off** the app still speaks the same cues at the same beacons.

It drives the real Navigate screen of the web build with a fixed trip and a
fixed GPS track, and records every spoken cue and the fix it happened on.

| File | What |
|---|---|
| `reference_trip.json` | Frozen trip: preset `russ_robbie__Route_12` (Prospect Park, ~311 m, 21 beacons, 8 turns) |
| `make_track.mjs` | Generates `reference_track.json`: 1 fix/s at 1.4 m/s, seeded AR(1) noise σ 3 m, accuracy 6 m |
| `reference_track.json` | 243 fixes (seed 20261212) |
| `harness.js` | In-page harness: fake geolocation, fake speech (records cues), virtual clock (1000 ms per fix) |
| `serve.mjs` | 127.0.0.1:5199 helper: page fetches harness files, posts results to `runs/` |
| `compare.mjs` | Exact comparison of two runs (text, fix index, order) |
| `baseline_cp0.json` | Reference result recorded at CP0 (37 cues) |

## Run it (automated)
From `app/`:
```bash
npm run regression                  # flag off: must print IDENTICAL
npm run regression -- --test-mode   # test mode on: IDENTICAL + session check PASS
```
`browser_walk.mjs` starts Vite on a free port, drives the installed Google
Chrome with Playwright (fresh profile every run, headless; `--headed` to
watch), runs the harness, writes `runs/<out>.json` and compares it with
`baseline_cp0.json`. With `--test-mode` it also copies the recorded web
session to `runs/<out>/PharosTestLogs/` and runs `check_session.mjs`.
The walk uses the network like the app does. `--offline` blocks every
request not to localhost (listed as "blocked external requests"), for a run
that must not depend on servers; a re-route then fails and logs `ok:false`.
Buttons: `--click "112:Mark corner"` presses an on-screen button after that
fix (repeatable); with test mode, `--marks 3 --undone 1` checks the truth taps.
Other tracks/trips: `-- --test-mode --no-compare --track reference_track_detour.json
--out bw_detour`, or `--trip reference_trip_xh.json`.
About 15 s. Page errors are listed but don't fail the run; a clean walk
has none (the old 83 "Illegal invocation" errors came from a broken haptic
fallback in `a11y.ts`, removed 2026-12-13).

## Simulator extras (Phase 1)
- `sim_walk.sh --post ACTION` (repeatable) runs after the walk has stopped:
  `cmd:<driver action>`, `screenshot:NAME`, `sleep:S`. A `share-session`
  zip is copied to `runs/<name>/share.zip`.
- `sim_walk.sh --plan 'plan-preset?name=…'` / `--plan 'plan-nl?text=…'` plans the
  trip with the driver instead of loading `--trip`. Every run ends with test mode
  off, so the next run launches clean.
- `node check_zip.mjs runs/<name>/share.zip`: the zip unzips, every file
  parses, and it carries its plan and network files.
- `node check_session.mjs runs/<name> [--reason R] [--marks N --undone M]`:
  cues from `simtest/cues.jsonl` are matched automatically.

## Run it by hand (the original procedure)
1. `cd app && npm run dev` (port 5173) and `node tools/regression/serve.mjs`.
2. Open http://localhost:5173 in Chrome. In the console:
   ```js
   const H = 'http://127.0.0.1:5199/get?f=';
   eval(await (await fetch(H + 'harness.js')).text());
   await __ph.prepare(await (await fetch(H + 'reference_trip.json')).text());
   location.reload();
   ```
3. After the reload, run the same `eval(...)`, then `__ph.install()`. Open the
   Navigate tab and press **Resume/Start** with a real click (if navigation
   resumed by itself, that's fine: check that `__ph.state.watchers.size === 1`).
4. ```js
   const track = await (await fetch(H + 'reference_track.json')).json();
   const res = await __ph.run(track, 40);
   await fetch('http://127.0.0.1:5199/put?f=cpN.json', { method: 'POST', body: JSON.stringify(res) });
   ```
5. `node tools/regression/compare.mjs tools/regression/baseline_cp0.json tools/regression/runs/cpN.json`
   must print `IDENTICAL`.

Covers the shared navigation logic (Navigate.svelte, arrival, turn cues,
off-route, missed beacons). It does not cover the native iOS layer; the
Simulator walk below does.

# Simulator walk (`sim_walk.sh`)

Same idea in the Xcode iOS Simulator, fully scripted (no clicking). It needs a
Debug app whose web bundle was built with `VITE_SIMTEST=1` (`--build` does both).

```bash
tools/regression/sim_walk.sh --build --out cpN_sim           # flag-off reference walk
node tools/regression/compare_sim.mjs tools/regression/baseline_sim_cp0 tools/regression/runs/cpN_sim
```
Must print `MATCH` (same cue texts and order, each within 2 s of the baseline).

| File | What |
|---|---|
| `sim_walk.sh` | launch fresh, `load-trip`, play `*.waypoints` with `simctl location start`, timed `--at <s>:<action>`, wait for arrival, copy results + `cpu.csv` to `runs/<name>/` |
| `compare_sim.mjs` | compare two Simulator runs (or `--texts-only` against a browser result) |
| `reference_track*.waypoints` | `lat,lon` lines for simctl (`make_track.mjs --waypoints`) |
| `reference_track_detour.json` / `_doubleback.json` | CP2/CP4 variants (`make_track.mjs --detour` / `--doubleback`) |
| `reference_trip_xh.json` | reference trip + one synthetic marked crossing (~500 ft) and construction hazard (~1000 ft), to exercise `crossing_cue` / `hazard_cue` |
| `make_long_track.mjs` → `reference_long.waypoints` | CP1/CP5 long walk: back and forth over the first 80% of the reference track (5 legs, never arrives, so GPS keeps running) |
| `check_cp1.mjs` | CP1 checker for one run: gps.jsonl parses, `seq` contiguous, line count = plugin counter, schema fields, batches, gaps (background stretch), CPU/memory |
| `baseline_sim_cp0/` | Simulator reference result recorded at CP0 (35 cues, arrived) plus CPU/memory baseline |

The driver (`app/src/lib/simTest.ts` + `SimTestBridge` in `AppDelegate.swift`)
receives commands as `Documents/simtest/command.json` + the Darwin notification
`org.pharos.simtest.command`; both halves are absent from normal builds.

## CP1: native logger runs
Quote `--at` arguments in zsh (`?` is a glob). Options added for CP1:
`--interval S` (Simulator fix spacing) and `--duration S` (collect after S
seconds instead of waiting for arrival). An open native log is closed at the
end with `native-log-stop`, whose counters land in `simtest/native-log.json`.
```bash
R=tools/regression
$R/sim_walk.sh --out cp1_ref --at '0:cmd:native-log-start?dir=cp1_ref'
node $R/check_cp1.mjs $R/runs/cp1_ref
$R/sim_walk.sh --out cp1_long --track $R/reference_long.waypoints --duration 1200 \
  --at '0:cmd:native-log-start?dir=cp1_long' --at 300:background --at 600:foreground
$R/sim_walk.sh --out cp1_batch --duration 240 --at '0:cmd:native-log-start?dir=cp1_batch' \
  --at '60:cmd:inject-batch?n=5' --at '120:cmd:inject-batch?n=5' --at '180:cmd:inject-batch?n=5'
node $R/check_cp1.mjs $R/runs/cp1_batch --expect-batches 3
$R/sim_walk.sh --out cp1_kill --duration 150 --at '0:cmd:native-log-start?dir=cp1_kill' \
  --at 120:terminate --at 130:launch
node $R/check_cp1.mjs $R/runs/cp1_kill --allow-partial
$R/sim_walk.sh --out cp1_fast --interval 0.2 --duration 60 --at '0:cmd:native-log-start?dir=cp1_fast'
```
