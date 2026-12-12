# Test mode checkpoint log

One entry per checkpoint in `plan.md`: date, what was tested, results, open issues.

## CP0: baseline (2026-12-12) — IN PROGRESS (Simulator walk pending T0.3/T0.4)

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

| Check | Result |
|---|---|
| `npm test` | 277/277 passed (before and after the reinstall) |
| `npm run check` | 0 errors, 0 warnings |
| Simulator build (iOS 26.4) | BUILD SUCCEEDED |
| Simulator launch | App opens on the Plan screen |
| Reference walk (`tools/regression`) | Recorded `baseline_cp0.json`: 37 cues, arrives at fix 220 |
| Reference walk determinism | Two runs from fresh reloads: IDENTICAL |
| Simulator reference walk ×2 (`sim_walk.sh`) | PENDING (needs T0.3 driver + T0.4 script) |
| CPU/memory baseline (Simulator) | PENDING (same walk) |
| Driver lock check (normal build ignores `pharos://simtest`) | PENDING |

Testing strategy changed 2026-12-12: all checkpoints are tested in the Xcode
Simulator only (no physical iPhone). Device run and battery baseline were dropped
from CP0; see "Testing strategy" in `plan.md`.

**Observations in today's app (not regressions; for later investigation):**
- Fix 7: "You appear to be off route. 46 feet from the path" then "Back on route"
  one fix later, at the start of the walk, with only ~3 m of simulated noise.
- Fix 181: "Passed beacon 14 of 21. Continuing to beacon 18" — beacons 15–17 at
  the sharp left turn were skipped.
