# Pharos — Claude index

Audio-beacon pedestrian navigation for blind / low-vision walkers. Plants audio
"beacons" along an OSM pedestrian route and pans a tone toward the next one.
One Svelte 5 + TS web app, wrapped by **Capacitor 7** into iOS (primary) and Android.

**Location:** the repo lives at `~/Developer/Pharos` (moved off the iCloud-synced
Desktop on 2026-12-12: iCloud kept creating " 2"/" 3" duplicate files in
`node_modules`/`ios`, which break the iOS build with duplicate symbols). Don't move
it back under `~/Desktop` or `~/Documents`.

Read this first; go to the detailed maps only when needed:
- [.claude/docs/codemap.md](.claude/docs/codemap.md) — file-by-file "where is X" map (web, native iOS, backends, research)
- [.claude/docs/ios-build.md](.claude/docs/ios-build.md) — how to build/run on the iOS Simulator, toolchain, known pitfalls
- [.claude/docs/testflight.md](.claude/docs/testflight.md) — how TestFlight uploads are done (manual, branch-independent)

## Layout (top level)
| Path | What |
|---|---|
| `app/` | **The app.** Svelte UI (`src/`), vitest tests (`test/`), Capacitor config, `ios/`, `android/` |
| `app/ios/App/` | Xcode project. Open **`App.xcworkspace`** (CocoaPods + SPM), never the `.xcodeproj` alone |
| `app/ios/App/App/*.swift` | Custom native Capacitor plugins (audio, background GPS, PathScout ML, VPS, glasses) |
| `proxy/` | `pharos-nl` Node server (Fly.io): Claude-backed NL route parsing + model file hosting |
| `osrm/`, `overpass/` | Self-hosted routing / OSM-query backends (Fly.io, Docker). Not needed to run the app |
| `beacon_placement.py`, `ALGORITHM.md` | Python reference algorithm; `app/src/lib/beacon.ts` is its parity-tested port |
| `tools/` | Node/TS harness reproducing in-app beacon placement for external route sets |
| root `*.geojson`, `*.png`, `central_park_demo.py`, `baselines.py` | Research fixtures/plots; geojson feeds `app/test/parity.test.ts` |
| `TESTING.md` | Field test plan (physical device) |

## Commands (run from `app/`)
```bash
npm install
npm run dev        # PWA at http://localhost:5173
npm test           # vitest (29 files / 337 tests, all passing as of 2026-12-13, test-mode CP2)
npm run test:e2e   # Playwright/WebKit browser tests (e2e/, network replayed from HAR fixtures)
npm run check      # svelte-check type check
npm run regression # browser regression walk vs tools/regression/baseline_cp0.json (Playwright + installed Chrome, ~15 s)
npm run build      # -> dist/ (Capacitor webDir)
npx cap sync ios   # copy dist/ + config into ios/, runs pod install
```
iOS Simulator build: see [.claude/docs/ios-build.md](.claude/docs/ios-build.md).

## Architecture in one breath
`App.svelte` routes between two screens. **Plan.svelte**: geocode (Nominatim) or
NL utterance (`lib/nlRoute.ts` -> `pharos-nl` proxy) -> route (`lib/routing.ts`,
self-hosted OSRM foot, Valhalla fallback) -> `autotune()` in `lib/beacon.ts` ->
`lib/planTrip.ts buildTrip()` (crossings/forks/surface/hazards from Overpass, beacons) -> saved to IndexedDB (`lib/storage.ts`). Same builder handles mid-walk re-routing.
**Navigate.svelte** (~3.5k lines, the core loop): sensors (`lib/sensors.ts`,
`backgroundLocation.ts`, `headingPolicy.ts`, `headTracking.ts`, `pedometer.ts`,
`geoFix.ts`) -> `update()` -> audio (`lib/audio.ts` web, or native `BeaconAudio`
plugin) + speech/haptics (`lib/a11y.ts`, `nativeSpeech.ts`). Optional camera
features (PathScout segmentation, depth, scene description, Meta glasses) live in
`lib/pathScout.ts` / `sceneDescribe.ts` / `metaGlasses.ts` + Swift plugins.

## Conventions
- Coordinates are `[lon, lat]` (`LonLat` in `lib/beacon.ts`); distances in **feet**.
- Every native feature has a JS `safe*Available()` probe; UI hides the feature when
  the plugin/model is absent (web, Android, Simulator). Missing features ≠ bugs.
- Safety thresholds are exported constants in pure functions (tested in `app/test/`).
- `beacon.ts` must stay byte-identical to `beacon_placement.py` (parity test).
- Long "why" doc comments at the top of every module; keep that style.
