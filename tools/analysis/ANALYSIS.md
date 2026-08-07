# Beacons vs expert waypoints — statistical analysis

Two independent expert sets, analyzed separately (different experts,
parks, and count-matched drift budgets):

- **Russ** — 30 segments (15 Central Park + 15 Prospect Park) (n = 30)
- **Sheldon** — 16 Central Park V2 test routes (n = 16)

All conditions are within-segment, so ANOVAs are one-way
repeated-measures and t-tests are paired. Nearest = each expert waypoint
to its closest Pharos beacon, averaged within a segment first. Holm
correction across each family of pairwise tests; \* = significant at
α = .05 after correction.

# Russ — 30 segments (15 Central Park + 15 Prospect Park)

Count-matched drift budget for this set: R = 140 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Russ's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 2301 ± 891 |
| Pharos smoothest | 2350 ± 899 |
| Russ's path (reference) | 2688 ± 1037 |

RM-ANOVA: F(2, 58) = 24.68, p = 1.8e-08

| comparison | mean Δ (ft) | t(29) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -49 | -4.39 | 0.00014 | 0.00016 **\*** | -0.80 |
| Pharos shortest − Russ's path (reference) | -387 | -5.35 | 9.7e-06 | 2.9e-05 **\*** | -0.98 |
| Pharos smoothest − Russ's path (reference) | -338 | -4.59 | 8e-05 | 0.00016 **\*** | -0.84 |

## Nearest distance, Russ waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 155 ± 177 | 394 ± 346 |
| drift5 × smoothest | 157 ± 186 | 372 ± 367 |
| drift140 × shortest | 170 ± 175 | 440 ± 340 |
| drift140 × smoothest | 182 ± 178 | 448 ± 340 |

RM-ANOVA (per-segment means): F(3, 87) = 1.81, p = 0.15

| comparison | mean Δ (ft) | t(29) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -3 | -0.18 | 0.86 | 1 | -0.03 |
| drift5 × shortest − drift140 × shortest | -15 | -3.87 | 0.00057 | 0.0034 **\*** | -0.71 |
| drift5 × shortest − drift140 × smoothest | -27 | -1.86 | 0.073 | 0.29 | -0.34 |
| drift5 × smoothest − drift140 × shortest | -12 | -0.72 | 0.47 | 1 | -0.13 |
| drift5 × smoothest − drift140 × smoothest | -24 | -3.61 | 0.0011 | 0.0057 **\*** | -0.66 |
| drift140 × shortest − drift140 × smoothest | -12 | -0.82 | 0.42 | 1 | -0.15 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Russ (hand-placed) | 5 ± 1 |
| Pharos drift-5, shortest | 24 ± 10 |
| Pharos drift-5, smoothest | 23 ± 9 |
| Pharos drift-140, shortest | 10 ± 3 |
| Pharos drift-140, smoothest | 9 ± 4 |

Pharos drift-5 (shortest) vs Russ's N: t(29) = 11.36, p = 3.4e-12 — the
app intentionally places far more beacons (continuous guidance);
Russ marks decision points only. The sparse condition uses the drift
budget (140 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~9.68
vs Russ's 5.13 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

10/30 segments where the shortest route follows the same path
Russ walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-30 mean ± SD |
|---|---|---|
| drift5 × shortest | 32 ± 22 | 155 ± 177 |
| drift5 × smoothest | 51 ± 67 | 157 ± 186 |
| drift140 × shortest | 49 ± 34 | 170 ± 175 |
| drift140 × smoothest | 72 ± 71 | 182 ± 178 |

RM-ANOVA (matched only): F(3, 27) = 1.32, p = 0.29

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Russ

![Walking distance — Russ](figs/russ_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | All | 30 | 2301 | 891 | 2061 | 943 | 4891 |
| shortest | Central Park | 15 | 2862 | 914 | 2505 | 1615 | 4891 |
| shortest | Prospect Park | 15 | 1739 | 368 | 1801 | 943 | 2299 |
| smoothest | All | 30 | 2350 | 899 | 2128 | 943 | 4912 |
| smoothest | Central Park | 15 | 2918 | 920 | 2540 | 1737 | 4912 |
| smoothest | Prospect Park | 15 | 1782 | 372 | 1887 | 943 | 2299 |
| Russ's path | All | 30 | 2688 | 1037 | 2392 | 943 | 5105 |
| Russ's path | Central Park | 15 | 3336 | 966 | 3280 | 2314 | 5105 |
| Russ's path | Prospect Park | 15 | 2039 | 625 | 2047 | 943 | 3452 |

### Nearest distance, Russ waypoints → beacons (segment mean)

![Nearest distance, Russ waypoints → beacons (segment mean)](figs/russ_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | All | 30 | 155 | 177 | 102 | 2 | 794 |
| d5 × short | Central Park | 15 | 187 | 224 | 125 | 11 | 794 |
| d5 × short | Prospect Park | 15 | 122 | 113 | 74 | 2 | 320 |
| d5 × smooth | All | 30 | 157 | 186 | 76 | 2 | 794 |
| d5 × smooth | Central Park | 15 | 196 | 231 | 142 | 8 | 794 |
| d5 × smooth | Prospect Park | 15 | 119 | 124 | 52 | 2 | 320 |
| d140 × short | All | 30 | 170 | 175 | 136 | 13 | 806 |
| d140 × short | Central Park | 15 | 201 | 223 | 145 | 13 | 806 |
| d140 × short | Prospect Park | 15 | 138 | 106 | 113 | 17 | 331 |
| d140 × smooth | All | 30 | 182 | 178 | 135 | 17 | 806 |
| d140 × smooth | Central Park | 15 | 222 | 221 | 160 | 17 | 806 |
| d140 × smooth | Prospect Park | 15 | 142 | 114 | 104 | 17 | 331 |

### Nearest distance, Russ waypoints → beacons (segment max)

![Nearest distance, Russ waypoints → beacons (segment max)](figs/russ_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | All | 30 | 394 | 346 | 345 | 4 | 1583 |
| d5 × short | Central Park | 15 | 484 | 417 | 365 | 20 | 1583 |
| d5 × short | Prospect Park | 15 | 304 | 239 | 226 | 4 | 761 |
| d5 × smooth | All | 30 | 372 | 367 | 265 | 4 | 1583 |
| d5 × smooth | Central Park | 15 | 466 | 437 | 452 | 17 | 1583 |
| d5 × smooth | Prospect Park | 15 | 278 | 263 | 138 | 4 | 761 |
| d140 × short | All | 30 | 440 | 340 | 433 | 38 | 1609 |
| d140 × short | Central Park | 15 | 532 | 416 | 547 | 38 | 1609 |
| d140 × short | Prospect Park | 15 | 348 | 220 | 298 | 60 | 761 |
| d140 × smooth | All | 30 | 448 | 340 | 457 | 50 | 1609 |
| d140 × smooth | Central Park | 15 | 550 | 404 | 495 | 50 | 1609 |
| d140 × smooth | Prospect Park | 15 | 345 | 232 | 297 | 60 | 761 |

### Beacon counts — Russ

![Beacon counts — Russ](figs/russ_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Russ | All | 30 | 5 | 1 | 5 | 4 | 7 |
| Russ | Central Park | 15 | 5 | 1 | 5 | 4 | 7 |
| Russ | Prospect Park | 15 | 5 | 1 | 5 | 4 | 6 |
| d5 × short | All | 30 | 24 | 10 | 26 | 9 | 45 |
| d5 × short | Central Park | 15 | 32 | 6 | 31 | 21 | 45 |
| d5 × short | Prospect Park | 15 | 17 | 6 | 18 | 9 | 27 |
| d5 × smooth | All | 30 | 23 | 9 | 23 | 8 | 44 |
| d5 × smooth | Central Park | 15 | 30 | 7 | 29 | 20 | 44 |
| d5 × smooth | Prospect Park | 15 | 17 | 5 | 18 | 8 | 24 |
| d140 × short | All | 30 | 10 | 3 | 10 | 4 | 17 |
| d140 × short | Central Park | 15 | 12 | 3 | 12 | 7 | 17 |
| d140 × short | Prospect Park | 15 | 8 | 2 | 9 | 4 | 12 |
| d140 × smooth | All | 30 | 9 | 4 | 8 | 4 | 20 |
| d140 × smooth | Central Park | 15 | 11 | 4 | 10 | 5 | 20 |
| d140 × smooth | Prospect Park | 15 | 8 | 2 | 7 | 4 | 12 |

# Sheldon — 16 Central Park V2 test routes

Count-matched drift budget for this set: R = 115 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Sheldon's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 2101 ± 784 |
| Pharos smoothest | 2133 ± 798 |
| Sheldon's path (reference) | 2184 ± 757 |

RM-ANOVA: F(2, 30) = 6.50, p = 0.0045

| comparison | mean Δ (ft) | t(15) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -32 | -1.87 | 0.082 | 0.11 | -0.47 |
| Pharos shortest − Sheldon's path (reference) | -83 | -3.10 | 0.0073 | 0.022 **\*** | -0.78 |
| Pharos smoothest − Sheldon's path (reference) | -51 | -2.07 | 0.056 | 0.11 | -0.52 |

## Nearest distance, Sheldon waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 41 ± 47 | 140 ± 151 |
| drift5 × smoothest | 77 ± 114 | 194 ± 248 |
| drift115 × shortest | 59 ± 45 | 199 ± 139 |
| drift115 × smoothest | 104 ± 107 | 291 ± 209 |

RM-ANOVA (per-segment means): F(3, 45) = 3.68, p = 0.019

| comparison | mean Δ (ft) | t(15) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -37 | -1.53 | 0.15 | 0.29 | -0.38 |
| drift5 × shortest − drift115 × shortest | -18 | -3.34 | 0.0045 | 0.023 **\*** | -0.83 |
| drift5 × shortest − drift115 × smoothest | -63 | -2.70 | 0.017 | 0.066 | -0.67 |
| drift5 × smoothest − drift115 × shortest | +18 | 0.73 | 0.48 | 0.48 | +0.18 |
| drift5 × smoothest − drift115 × smoothest | -27 | -3.79 | 0.0018 | 0.011 **\*** | -0.95 |
| drift115 × shortest − drift115 × smoothest | -45 | -1.91 | 0.075 | 0.22 | -0.48 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Sheldon (hand-placed) | 9 ± 3 |
| Pharos drift-5, shortest | 25 ± 7 |
| Pharos drift-5, smoothest | 24 ± 7 |
| Pharos drift-115, shortest | 10 ± 4 |
| Pharos drift-115, smoothest | 9 ± 3 |

Pharos drift-5 (shortest) vs Sheldon's N: t(15) = 10.80, p = 1.8e-08 — the
app intentionally places far more beacons (continuous guidance);
Sheldon marks decision points only. The sparse condition uses the drift
budget (115 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~9.56
vs Sheldon's 8.69 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

10/16 segments where the shortest route follows the same path
Sheldon walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-16 mean ± SD |
|---|---|---|
| drift5 × shortest | 17 ± 9 | 41 ± 47 |
| drift5 × smoothest | 24 ± 23 | 77 ± 114 |
| drift115 × shortest | 38 ± 28 | 59 ± 45 |
| drift115 × smoothest | 59 ± 35 | 104 ± 107 |

RM-ANOVA (matched only): F(3, 27) = 7.97, p = 0.00058

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Sheldon

![Walking distance — Sheldon](figs/sheldon_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | Central Park V2 | 16 | 2101 | 784 | 1864 | 1197 | 3538 |
| smoothest | Central Park V2 | 16 | 2133 | 798 | 1930 | 1197 | 3538 |
| Sheldon's path | Central Park V2 | 16 | 2184 | 757 | 2037 | 1197 | 3538 |

### Nearest distance, Sheldon waypoints → beacons (segment mean)

![Nearest distance, Sheldon waypoints → beacons (segment mean)](figs/sheldon_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 16 | 41 | 47 | 23 | 6 | 179 |
| d5 × smooth | Central Park V2 | 16 | 77 | 114 | 23 | 6 | 392 |
| d115 × short | Central Park V2 | 16 | 59 | 45 | 42 | 6 | 184 |
| d115 × smooth | Central Park V2 | 16 | 104 | 107 | 69 | 24 | 409 |

### Nearest distance, Sheldon waypoints → beacons (segment max)

![Nearest distance, Sheldon waypoints → beacons (segment max)](figs/sheldon_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 16 | 140 | 151 | 82 | 9 | 544 |
| d5 × smooth | Central Park V2 | 16 | 194 | 248 | 65 | 9 | 786 |
| d115 × short | Central Park V2 | 16 | 199 | 139 | 156 | 9 | 544 |
| d115 × smooth | Central Park V2 | 16 | 291 | 209 | 231 | 107 | 806 |

### Beacon counts — Sheldon

![Beacon counts — Sheldon](figs/sheldon_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Sheldon | Central Park V2 | 16 | 9 | 3 | 8 | 5 | 16 |
| d5 × short | Central Park V2 | 16 | 25 | 7 | 24 | 14 | 36 |
| d5 × smooth | Central Park V2 | 16 | 24 | 7 | 22 | 13 | 35 |
| d115 × short | Central Park V2 | 16 | 10 | 4 | 10 | 5 | 17 |
| d115 × smooth | Central Park V2 | 16 | 9 | 3 | 8 | 5 | 17 |
