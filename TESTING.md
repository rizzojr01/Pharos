# Pharos — Field & Build Test Plan

Pharos is a **spatial-audio pedestrian navigation app for blind / low-vision users**. It plants
audio "beacons" along an OpenStreetMap pedestrian route and pans synthetic tones toward the next
beacon based on the user's heading, with iOS-only **PathScout** camera curb/sidewalk detection on
top. The app is a Capacitor build (Svelte web UI + native iOS/Android).

> ⚠️ There is essentially **no automated test coverage** beyond a single beacon-algorithm parity
> test (`app/test/parity.test.ts`). Field testing is the real safety net — this document is the
> source of truth for what "tested" means.

## Before you start

- **Build target:** open `app/ios/App/App.xcworkspace` (the **workspace**, not the `.xcodeproj` —
  it uses CocoaPods) and deploy to a **physical iPhone**. The simulator has no GPS, compass, or
  camera, so most of this plan can't run there.
- **PathScout is iOS-only** and needs the bundled CoreML model (`PathScout.mlpackage`). The
  OpenPath toggle is greyed out when the model isn't present — that's expected, not a bug.
- **Crossings come from OpenStreetMap** via Overpass. Coverage is uneven; verify a test area has
  crossing data before blaming the app for missing warnings.
- Walk with a sighted buddy for safety when testing blindfolded / audio-only flows.

---

## Part 1 — Where to test (NYC locations)

Pick one route in each environment. Each one breaks a *different* part of the stack (GPS, compass,
beacon density, audio, camera), so coverage across all six is the goal.

| # | Environment | Specific NYC spots | What it stresses |
|---|-------------|--------------------|------------------|
| 1 | **Open sky / wide path** (baseline) | Central Park Great Lawn or Sheep Meadow loop; Hudson River Park promenade | Best-case GPS; sparse beacons + long straights; audio panning over distance. Prove it works here first. |
| 2 | **Winding narrow footpaths** | Central Park Ramble; Bridle Path | Dense beacon clustering on tight S-curves; whether close beacons stay audibly distinct; PathScout on narrow brush-lined paths |
| 3 | **Urban canyon grid** | Financial District (Wall / Broad St); Midtown 6th Ave between towers | GPS multipath (±30–50 ft); compass whip near steel; snap-to-route vs raw; heading-fusion fallback |
| 4 | **Cluttered commercial sidewalk + noise** | Times Square; Herald Square; Broadway commercial blocks | PathScout curb/obstacle detection in clutter; audio clarity vs ~80 dB traffic; dense curbs |
| 5 | **Crossing-dense avenue** | A signalized Manhattan avenue route (e.g. up 8th Ave / Amsterdam) | Crossing warnings: type, tactile paving, audible signal, ~8 s lead time. **Check Overpass coverage first.** |
| 6 | **Elevation / steel / GPS-denied** (edge cases) | Brooklyn Bridge walkway, High Line; a subway mezzanine | Known limits: 2D algorithm vs stairs/grade; compass dead near steel; audio mutes when GPS accuracy >40 m indoors — should degrade gracefully, not crash |

---

## Part 2 — What to test (deliverable goals)

Each goal has a clear pass bar so "done" is unambiguous. File a note (location, device, pass/fail,
notes) for each.

### 0. Build & smoke
Deploy `app/ios/App/App.xcworkspace` to a physical iPhone and complete one full
**Plan → Navigate → "You have arrived"** cycle.
**Pass:** route plans, beacons render on the map, audio plays, final-arrival announcement fires.

### 1. Planning & routing
Plan 10 routes across all three start/destination modes (**Search**, **Coords**, **Map-pin**).
**Pass:** ≥9/10 plan successfully; summary shows beacon count + distance + crossing count; invalid
input shows a clear error (not a hang); OSRM→Valhalla fallback still returns a route when OSRM is
blocked.

### 2. Beacon placement quality
On a straight, a curving, and a winding route, confirm beacon density scales with curvature and the
**Maximum drift** slider visibly changes it.
**Pass:** in-app beacon counts roughly match the Python reference for the same route
(`python central_park_demo.py`); lower drift → more beacons.

### 3. Navigation logic
While walking, verify: beacon **arrival/advancement**, **off-route warning** (drift >50 ft for 3+
GPS fixes → "off route", then "back on route" on return), **backtrack snap-back**, and **final
arrival** chord.
**Pass:** each event fires within spec distance/time; no repeated-announcement chattering on dense
beacon clusters.

### 4. Spatial audio
A/B every toggle on ≥2 hardware types (phone speaker, headphones, open-ear/bone-conduction if
available): **Continuous/Rhythmic**, **Tone/Sonar/Tick**, **Stereo/HRTF**.
**Pass:** tone pans to match your physical heading; distance attenuation is audible; document the
best combo per hardware type.

### 5. Sensor fusion
**Pass:** heading-source label switches to `gps-course` when walking (>1 m/s) and `compass` when
standing still; audio gain ducks when GPS accuracy >40 m and returns to full <10 m (compare urban
canyon vs open sky).

### 6. PathScout / OpenPath (iOS only)
Lift phone from flat to vertical → "scanning" haptic + announcement. Point at a real curb.
**Pass:** detects a **curb-down** within ~2 scans in daylight; CoreML vs ONNX latency A/B logged;
debug preview overlay shows colored segmentation; degrades gracefully at night and when camera
permission is denied.

### 7. Crossings
Walk a crossing-dense route.
**Pass:** crossings on the map match reality; warnings fire ~8 s before each crossing with the
correct type/attributes; low false-positive rate. (Confirm Overpass has data for the area first.)

### 8. Permissions & resilience
Deny **each** permission one at a time — **Location**, **Motion**, **Camera**.
**Pass:** every denial shows a clear message with a working Retry, never a crash. Also: force-quit
mid-trip → the trip rehydrates on relaunch; screen stays awake (wake lock) during navigation.

### 9. Accessibility
Full **VoiceOver** pass of Plan + Navigate; keyboard navigation; haptic patterns.
**Pass:** every control is labeled and reachable; all spoken announcements also appear in the
aria-live region; arrival vs crossing haptics feel distinct.

### 10. Natural-language route planning ("Describe your walk")
Prereq: the pharos-nl proxy has its key (`fly secrets set ANTHROPIC_API_KEY=... -a pharos-nl`).
1. Proxy sanity: `curl -X POST https://pharos-nl.fly.dev/nl-route -H 'Content-Type: application/json' -d '{"utterance":"walk me from the 90th Street entrance around the reservoir loop and back","near":[-73.955,40.785]}'` → intent JSON with `roundtrip: true` and the reservoir in `via_queries`.
2. In the app (or vite dev): type the same utterance → spoken confirmation names the entrance
   and the reservoir → Confirm → the map shows a **closed loop around** the reservoir, not an
   out-and-back on one side; beacon/crossing summary sane.
3. Voice paths: keyboard-dictation mic key on the input; then the Speak button
   (first run prompts for microphone + speech recognition; the app's own voice must
   not end up in the transcript).
4. Failure drills: nonsense place ("walk me around the flurble") → spoken fallback to the
   search boxes; airplane mode mid-flow → spoken network error, manual planning untouched.
**Pass:** confirmation is spoken before planning; a mis-geocoded place is catchable by ear;
loops are true loops.

### 11. Scene description (Describe scene)
Prereq: iPhone with 6 GB+ RAM recommended; model downloaded in-app
(Navigate → OpenPath section → "Download scene describer", 600 MB).
1. Download flow: start on Wi-Fi, kill the app at ~50%, relaunch, download again →
   resumes rather than restarting; spoken progress every 10%.
2. Lift the phone (OpenPath scanning) → **Describe scene** → reassurance ticks while
   thinking → one spoken description, ordered left to right, in < 10 s; segmentation
   guidance resumes ~1 s later.
3. Lower the phone mid-describe → the late description is NOT spoken.
4. Repeat 10 describes back-to-back outdoors → no crash (memory), latency may degrade
   when hot but the "phone is too warm" message must appear rather than a hang.
5. Quality spot-check: 5-10 varied scenes — descriptions must be left-to-right ordered,
   concrete, and free of invented objects.
**Pass:** description is useful and honest; a missed left-to-right ordering occasionally is
tolerable, invented obstacles are not.

### 12. Precise fix (VPS) — ARCore Geospatial
Prereq: a Google Cloud project with the **ARCore API** enabled, an iOS-restricted API key
pasted into `app/ios/App/App/Info.plist` under `ARCoreAPIKey`, and the app rebuilt. Without
the key the toggle stays hidden (by design).
1. Navigate → GPS section → **Precise fix (VPS)** → On. Walk a street with buildings in
   camera view (hold the phone upright briefly) → the GPS cell should flip to e.g.
   "±0.8 m VPS" and the legend show "(active)". Compare the map dot against your true
   position at a known landmark.
2. Heading check: stand still, rotate in place — with VPS active the beacon audio pan
   should track rotation noticeably better than compass-only (compass is often 30°+ off
   near steel structures).
3. Camera time-share: lift the phone (OpenPath scanning starts) → VPS pauses (cell falls
   back to plain GPS accuracy within ~4 s); lower it → VPS resumes.
4. Coverage reality: repeat on the reservoir track and an interior park path — note where
   VPS never activates (no Street View features). The app must behave exactly like
   GPS+snap there.
5. Toggle Off mid-walk → behavior identical to before the feature existed.
**Pass:** VPS activates on covered streets with sub-10 m (typically sub-1 m) accuracy;
navigation is bit-identical to legacy behavior wherever VPS is off, stale, or uncovered.

---

## Reporting

For each goal/location, log: **date · device model · iOS version · location · pass/fail · notes**.
Prioritize anything that crashes, hangs, or silently produces wrong guidance (a blind user can't
see that the audio is wrong) — those are the highest-severity bugs.
