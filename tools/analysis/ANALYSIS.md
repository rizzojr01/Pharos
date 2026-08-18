# Beacons vs expert waypoints — statistical analysis

Two independent expert sets, analyzed separately (different experts,
parks, and count-matched drift budgets):

- **Sheldon** — 19 ruleset-conformant Central Park V2 segments (of 22; routes failing the route-creation ruleset are excluded, see tools/ruleset_survivors.json) (n = 19)
- **Russ/Robbie** — 14 ruleset-conformant Prospect Park comparison segments (of 16; trail routes authored for the NYU-NIH grant) (n = 14)

All conditions are within-segment, so ANOVAs are one-way
repeated-measures and t-tests are paired. Nearest = each expert waypoint
to its closest Pharos beacon, averaged within a segment first. Holm
correction across each family of pairwise tests; \* = significant at
α = .05 after correction.

# Sheldon — 19 ruleset-conformant Central Park V2 segments (of 22; routes failing the route-creation ruleset are excluded, see tools/ruleset_survivors.json)

Count-matched drift budget for this set: R = 110 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Sheldon's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 1439 ± 767 |
| Pharos smoothest | 1447 ± 768 |
| Sheldon's path (reference) | 1455 ± 771 |

RM-ANOVA: F(2, 36) = 5.85, p = 0.0063

| comparison | mean Δ (ft) | t(18) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -8 | -1.54 | 0.14 | 0.22 | -0.35 |
| Pharos shortest − Sheldon's path (reference) | -15 | -4.01 | 0.00082 | 0.0025 **\*** | -0.92 |
| Pharos smoothest − Sheldon's path (reference) | -8 | -1.68 | 0.11 | 0.22 | -0.38 |

## Nearest distance, Sheldon waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 12 ± 7 | 38 ± 31 |
| drift5 × smoothest | 22 ± 39 | 63 ± 110 |
| drift110 × shortest | 22 ± 14 | 77 ± 57 |
| drift110 × smoothest | 41 ± 45 | 134 ± 124 |

RM-ANOVA (per-segment means): F(3, 54) = 4.72, p = 0.0054

| comparison | mean Δ (ft) | t(18) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -10 | -1.21 | 0.24 | 0.48 | -0.28 |
| drift5 × shortest − drift110 × shortest | -10 | -3.87 | 0.0011 | 0.0068 **\*** | -0.89 |
| drift5 × shortest − drift110 × smoothest | -29 | -2.96 | 0.0083 | 0.033 **\*** | -0.68 |
| drift5 × smoothest − drift110 × shortest | +0 | 0.03 | 0.98 | 0.98 | +0.01 |
| drift5 × smoothest − drift110 × smoothest | -19 | -3.59 | 0.0021 | 0.011 **\*** | -0.82 |
| drift110 × shortest − drift110 × smoothest | -19 | -1.97 | 0.065 | 0.19 | -0.45 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Sheldon (hand-placed) | 7 ± 2 |
| Pharos drift-5, shortest | 20 ± 7 |
| Pharos drift-5, smoothest | 19 ± 6 |
| Pharos drift-110, shortest | 8 ± 3 |
| Pharos drift-110, smoothest | 7 ± 2 |

Pharos drift-5 (shortest) vs Sheldon's N: t(18) = 9.28, p = 2.8e-08 — the
app intentionally places far more beacons (continuous guidance);
Sheldon marks decision points only. The sparse condition uses the drift
budget (110 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~7.82
vs Sheldon's 6.79 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

19/19 segments where the shortest route follows the same path
Sheldon walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-19 mean ± SD |
|---|---|---|
| drift5 × shortest | 12 ± 7 | 12 ± 7 |
| drift5 × smoothest | 22 ± 39 | 22 ± 39 |
| drift110 × shortest | 22 ± 14 | 22 ± 14 |
| drift110 × smoothest | 41 ± 45 | 41 ± 45 |

RM-ANOVA (matched only): F(3, 54) = 4.72, p = 0.0054

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Sheldon

![Walking distance — Sheldon](figs/sheldon_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | Central Park V2 | 19 | 1439 | 767 | 1286 | 448 | 3124 |
| smoothest | Central Park V2 | 19 | 1447 | 768 | 1286 | 448 | 3129 |
| Sheldon's path | Central Park V2 | 19 | 1455 | 771 | 1297 | 448 | 3136 |

### Nearest distance, Sheldon waypoints → beacons (segment mean)

![Nearest distance, Sheldon waypoints → beacons (segment mean)](figs/sheldon_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 19 | 12 | 7 | 10 | 2 | 27 |
| d5 × smooth | Central Park V2 | 19 | 22 | 39 | 11 | 2 | 177 |
| d110 × short | Central Park V2 | 19 | 22 | 14 | 23 | 2 | 46 |
| d110 × smooth | Central Park V2 | 19 | 41 | 45 | 31 | 2 | 190 |

### Nearest distance, Sheldon waypoints → beacons (segment max)

![Nearest distance, Sheldon waypoints → beacons (segment max)](figs/sheldon_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 19 | 38 | 31 | 29 | 5 | 108 |
| d5 × smooth | Central Park V2 | 19 | 63 | 110 | 35 | 5 | 490 |
| d110 × short | Central Park V2 | 19 | 77 | 57 | 72 | 5 | 179 |
| d110 × smooth | Central Park V2 | 19 | 134 | 124 | 110 | 5 | 513 |

### Beacon counts — Sheldon

![Beacon counts — Sheldon](figs/sheldon_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Sheldon | Central Park V2 | 19 | 7 | 2 | 6 | 4 | 12 |
| d5 × short | Central Park V2 | 19 | 20 | 7 | 18 | 9 | 35 |
| d5 × smooth | Central Park V2 | 19 | 19 | 6 | 18 | 9 | 32 |
| d110 × short | Central Park V2 | 19 | 8 | 3 | 6 | 5 | 14 |
| d110 × smooth | Central Park V2 | 19 | 7 | 2 | 6 | 5 | 13 |

# Russ/Robbie — 14 ruleset-conformant Prospect Park comparison segments (of 16; trail routes authored for the NYU-NIH grant)

Count-matched drift budget for this set: R = 65 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Russ/Robbie's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 1264 ± 792 |
| Pharos smoothest | 1298 ± 807 |
| Russ/Robbie's path (reference) | 1294 ± 825 |

RM-ANOVA: F(2, 26) = 2.23, p = 0.13

| comparison | mean Δ (ft) | t(13) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -34 | -1.74 | 0.11 | 0.21 | -0.46 |
| Pharos shortest − Russ/Robbie's path (reference) | -30 | -2.47 | 0.028 | 0.084 | -0.66 |
| Pharos smoothest − Russ/Robbie's path (reference) | +4 | 0.21 | 0.84 | 0.84 | +0.06 |

## Nearest distance, Russ/Robbie waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 14 ± 10 | 47 ± 45 |
| drift5 × smoothest | 20 ± 21 | 53 ± 58 |
| drift65 × shortest | 20 ± 19 | 75 ± 91 |
| drift65 × smoothest | 25 ± 25 | 78 ± 98 |

RM-ANOVA (per-segment means): F(3, 39) = 1.41, p = 0.25

| comparison | mean Δ (ft) | t(13) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -6 | -1.06 | 0.31 | 0.92 | -0.28 |
| drift5 × shortest − drift65 × shortest | -6 | -1.59 | 0.14 | 0.68 | -0.43 |
| drift5 × shortest − drift65 × smoothest | -11 | -1.69 | 0.11 | 0.68 | -0.45 |
| drift5 × smoothest − drift65 × shortest | -1 | -0.09 | 0.93 | 0.93 | -0.03 |
| drift5 × smoothest − drift65 × smoothest | -5 | -1.27 | 0.23 | 0.91 | -0.34 |
| drift65 × shortest − drift65 × smoothest | -4 | -0.93 | 0.37 | 0.92 | -0.25 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Russ/Robbie (hand-placed) | 6 ± 2 |
| Pharos drift-5, shortest | 17 ± 7 |
| Pharos drift-5, smoothest | 16 ± 7 |
| Pharos drift-65, shortest | 8 ± 4 |
| Pharos drift-65, smoothest | 8 ± 4 |

Pharos drift-5 (shortest) vs Russ/Robbie's N: t(13) = 6.54, p = 1.9e-05 — the
app intentionally places far more beacons (continuous guidance);
Russ/Robbie marks decision points only. The sparse condition uses the drift
budget (65 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~7.93
vs Russ/Robbie's 5.64 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

14/14 segments where the shortest route follows the same path
Russ/Robbie walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-14 mean ± SD |
|---|---|---|
| drift5 × shortest | 14 ± 10 | 14 ± 10 |
| drift5 × smoothest | 20 ± 21 | 20 ± 21 |
| drift65 × shortest | 20 ± 19 | 20 ± 19 |
| drift65 × smoothest | 25 ± 25 | 25 ± 25 |

RM-ANOVA (matched only): F(3, 39) = 1.41, p = 0.25

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Russ/Robbie

![Walking distance — Russ/Robbie](figs/russ_robbie_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | Prospect Park comparison | 14 | 1264 | 792 | 1078 | 276 | 3011 |
| smoothest | Prospect Park comparison | 14 | 1298 | 807 | 1208 | 276 | 3112 |
| Russ/Robbie's path | Prospect Park comparison | 14 | 1294 | 825 | 1101 | 276 | 3189 |

### Nearest distance, Russ/Robbie waypoints → beacons (segment mean)

![Nearest distance, Russ/Robbie waypoints → beacons (segment mean)](figs/russ_robbie_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Prospect Park comparison | 14 | 14 | 10 | 12 | 2 | 37 |
| d5 × smooth | Prospect Park comparison | 14 | 20 | 21 | 12 | 2 | 77 |
| d65 × short | Prospect Park comparison | 14 | 20 | 19 | 14 | 2 | 76 |
| d65 × smooth | Prospect Park comparison | 14 | 25 | 25 | 14 | 2 | 77 |

### Nearest distance, Russ/Robbie waypoints → beacons (segment max)

![Nearest distance, Russ/Robbie waypoints → beacons (segment max)](figs/russ_robbie_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Prospect Park comparison | 14 | 47 | 45 | 34 | 3 | 130 |
| d5 × smooth | Prospect Park comparison | 14 | 53 | 58 | 34 | 3 | 203 |
| d65 × short | Prospect Park comparison | 14 | 75 | 91 | 49 | 3 | 358 |
| d65 × smooth | Prospect Park comparison | 14 | 78 | 98 | 45 | 3 | 358 |

### Beacon counts — Russ/Robbie

![Beacon counts — Russ/Robbie](figs/russ_robbie_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Russ/Robbie | Prospect Park comparison | 14 | 6 | 2 | 6 | 2 | 9 |
| d5 × short | Prospect Park comparison | 14 | 17 | 7 | 16 | 5 | 29 |
| d5 × smooth | Prospect Park comparison | 14 | 16 | 7 | 16 | 5 | 29 |
| d65 × short | Prospect Park comparison | 14 | 8 | 4 | 7 | 2 | 18 |
| d65 × smooth | Prospect Park comparison | 14 | 8 | 4 | 7 | 2 | 18 |
