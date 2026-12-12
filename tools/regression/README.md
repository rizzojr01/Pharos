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

## Run it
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
| `baseline_sim_cp0/` | Simulator reference result recorded at CP0 (35 cues, arrived) plus CPU/memory baseline |

The driver (`app/src/lib/simTest.ts` + `SimTestBridge` in `AppDelegate.swift`)
receives commands as `Documents/simtest/command.json` + the Darwin notification
`org.pharos.simtest.command`; both halves are absent from normal builds.
