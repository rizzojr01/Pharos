# Pharos code map

"I need to change X — where is it?" Paths relative to repo root.

## Web app: `app/src/`
| File | Responsibility |
|---|---|
| `main.ts` | Bootstrap; mounts `App.svelte` |
| `App.svelte` | 2-screen router (Plan / Navigate), global aria-live region, cold-boot trip rehydrate, aware-mode flag |
| `Plan.svelte` | Plan-a-trip UI (~1k lines): text/voice/coords/map inputs, drift slider. NL flow: `understand()` ~L383 → clarify question `answerClarify()` / loop candidates `chooseOption()` → `confirmNlPlan()` ~L454 → `planWith()` ~L298 (delegates to `lib/planTrip.ts buildTrip`). A failed plan clears the cached trip |
| `Navigate.svelte` | **Core nav loop** (~3.5k lines). Key functions: `update()` ~L1710 (per-fix tick: arrival, stop announcements), `checkMissedBeacon` ~L1867, `checkCrossings` ~L1912, `checkOffRoute` ~L1991 (adaptive 40–90 ft, 2 fixes), `checkBacktrack`, `syncStartBeacon` ~L2092 (prefers loop start), `start()` ~L2171, `startAware()`, `stop()`, `checkHazards` ~L2536, `rerouteFromHere()` ~L2591 (auto/manual re-route), PathScout `runPathScoutLoop()` ~L1058. UI has "To destination" / "Next stop" cells and a "Where am I?" button. Line numbers as of 156b760 |
| `RouteMap.svelte` | Leaflet debug map (polyline, beacons, GPS fix) |
| `PickPointMap.svelte` | Tap-to-pick destination map |
| `app.css` | Global styles |
| `assets/README.md` | Synthesized tones vs Soundscape WAVs |

### `app/src/lib/`
| Module | Responsibility |
|---|---|
| `beacon.ts` | Beacon placement + `autotune()` (port of `beacon_placement.py`); `haversineFt`, `bearingDeg`, `LonLat` |
| `routing.ts` | `fetchRoute()` fallback chain (self-hosted OSRM foot/smooth, Valhalla), `geocode()` (Nominatim), `pickSmoothestRoute` |
| `nlRoute.ts` | Natural-language planning (~1.3k lines). `getPlaceContext()` (park you're in + nearby named places, sent to the LLM), `parseUtterance()` -> `pharos-nl.fly.dev`, `validateIntent()` (incl. clarify question, `walk_minutes`/`walk_distance_ft`), `resolveNlRequest()` ~L1037 (main entry → `NlOutcome`: plan / clarify / options), open-ended loops `buildLoopOptions()` + `refineLoopVias()` (rescale to target length), perimeter loops `deriveLoopVias()`, amenity stops `findAmenity()`, far-place warnings `placeWarnings()` |
| `planTrip.ts` | `buildTrip()`: shared route → Trip pipeline (route, Overpass enrichments incl. hazards, beacon placement, crossing classes). Used by Plan and mid-walk re-routing. Rejects start≈end without vias (`SAME_SPOT_FT`) |
| `hazards.ts` | Mapped construction / closed paths along the route (Overpass), announced ahead in Navigate |
| `overpass.ts` | Overpass endpoint list (self-hosted first, public fallback) + `overpassElements()` |
| `crossings.ts` | Street crossings along route + polyline projection helpers (`projectPointOntoPolylineFt`, `pointAtAlongFt`) |
| `forks.ts` | Walkway junction (decision point) detection |
| `surface.ts` | Paved/unpaved per-segment labels |
| `nearby.ts` | Aware mode (no route): `NearbyWatcher` crossings + POIs callouts |
| `storage.ts` | IndexedDB single "current" trip (`saveCurrentTrip/loadCurrentTrip`) |
| `sensors.ts` | Capacitor Geolocation + compass/course heading; `startSensors()`, iOS orientation permission |
| `backgroundLocation.ts` | TS side of native `BackgroundLocation` plugin (screen-off GPS) |
| `headingPolicy.ts` | Pocket-heading priority policy (`choosePocketHeading`), Soundscape-style |
| `headTracking.ts` | AirPods head yaw + `HeadYawCalibrator` |
| `pedometer.ts` | Step-based dead reckoning when GPS is stale/bad |
| `geoFix.ts` | ARCore VPS "Precise fix" substitution policy |
| `audio.ts` | Web Audio HRTF beacon engine; modes, pitch/gain mappings, obstacle audio, native `BeaconAudio` bridge |
| `a11y.ts` | `announce()` speech, haptics, wake lock, `liveAnnouncement` store |
| `nativeSpeech.ts` | Native AVSpeechSynthesizer bridge (works screen-off) |
| `speech.ts` | Push-to-talk speech recognition (community plugin) |
| `pathScout.ts` | PathScout plugin wrapper (camera segmentation, depth, engines CoreML/ONNX) + guidance policy |
| `sceneDescribe.ts` | On-device VLM scene description (SmolVLM2 / FastVLM, downloaded on demand) |
| `metaGlasses.ts` | Meta glasses (Wearables DAT) plugin wrapper + glasses heading choice |

### Tests: `app/test/*.test.ts` (vitest, node env)
One file per lib module (e.g. `parity.test.ts` = beacon.ts vs Python on root `central_park_*.geojson`, `headingPolicy.test.ts`, `pedometer.test.ts`, `nl-intent.test.ts`, `nl-loops.test.ts`, `hazards.test.ts`, …). 23 files / 253 tests as of d3a0f15. New since 156b760: `lib/turns.ts` (two-bubble turn cues), nearest-first place resolution in `nlRoute.ts`. Line numbers above may have drifted.
Proxy tests: `proxy/test/handler.test.mjs` (`node --test`, needs `npm install` in `proxy/`).
Voice test phrases for the NL planner: `docs/VOICE_PHRASES.md`.

## Native iOS: `app/ios/App/App/`
Custom plugins are registered by hand in `MainViewController` (in `PathScoutPlugin.swift`, ~L56) —
app-target plugins are NOT auto-discovered by Capacitor. Note: `HeadTrackingPlugin` is defined but
still not registered there (as of commit 156b760), so `safeHeadTrackingAvailable()` resolves false.
`GlassesFrameSource.swift` now degrades to "unsupported" when `Wearables.configure()` fails (no crash).
| File | JS name(s) | Responsibility |
|---|---|---|
| `AppDelegate.swift` | — | App lifecycle; Meta Wearables configure + URL handling (`#if canImport(MWDATCore)`) |
| `PathScoutPlugin.swift` | `PathScout` | Rear camera, YOLO-seg (CoreML or ONNX Runtime), open-path grid, depth & describer entry points; also `MainViewController` |
| `BeaconAudio.swift` | `BeaconAudio` | Native port of `lib/audio.ts` (AVAudioEngine), `NavAudioSession` |
| `BackgroundNav.swift` | `BackgroundLocation`, `HeadTracking`, `NativeSpeech` | Screen-off GPS, AirPods motion, native TTS |
| `GeoFixPlugin.swift` | `GeoFix` | ARCore Geospatial VPS (pod `ARCore/Geospatial`) |
| `GlassesFrameSource.swift` | `MetaGlasses` | Meta glasses camera stream; stub when SPM pkg absent |
| `DepthEstimator.swift` | — | YOLO26-depth CoreML (models downloaded; manifest `models/depth/manifest.json`) |
| `SceneDescriber.swift`, `FastVLM.swift`, `MediaProcessingExtensions.swift` | — | VLM describers via mlx-swift-lm |
| `ModelDownloader.swift` | — | HuggingFace / proxy model downloads |
| `Info.plist`, `App.entitlements` | — | Permissions strings, background modes, URL scheme `pharos://` |

Dependencies: **CocoaPods** (`app/ios/App/Podfile`: Capacitor pods, `onnxruntime-objc`, `ARCore/Geospatial`) +
**SPM** (in `project.pbxproj`; pinned in `App.xcworkspace/xcshareddata/swiftpm/Package.resolved`):
`mlx-swift-lm` 3.31.4, `swift-huggingface`, `swift-transformers`, `meta-wearables-dat-ios` 0.8.0.

Bundled models: `app/ios/App/PathScout.mlpackage`, `app/ios/App/PathScout.onnx` (copies also at repo root).

## Android: `app/android/`
Stock Capacitor scaffold; no custom plugins (PathScout etc. are iOS-only).

## Backends (all optional for running the app; app uses deployed Fly instances)
| Dir | Service | Notes |
|---|---|---|
| `proxy/` | `pharos-nl.fly.dev` | `server.mjs` (POST `/nl-route`, GET `/healthz`, model files, AASA), `prompt.mjs` system prompt + schema. Needs `ANTHROPIC_API_KEY` |
| `osrm/` | `pharos-osrm.fly.dev` | Two foot profiles (`foot-distance.lua`, `foot-smooth.lua`) behind nginx |
| `overpass/` | `pharos-overpass.fly.dev` | NY-state Overpass instance |

External public endpoints used by the app: Nominatim, Valhalla (`valhalla1.openstreetmap.de`), routing.openstreetmap.de, overpass-api.de / kumi.systems.

## Research / tooling (repo root)
- `beacon_placement.py` + `ALGORITHM.md` — reference algorithm; `baselines.py`, `examples.py`, `central_park_demo.py` — experiments/plots.
- `convert_to_coreml.py`, `convert_depth_to_coreml.py` — export PathScout / depth models.
- `tools/` — `run_*_beacons.mts` reproduction harness (see `tools/README.md`), `analysis/`, route datasets.
- `docs/Pharos_Milestone_Deliverables.pdf`.
