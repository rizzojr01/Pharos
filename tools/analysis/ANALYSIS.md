# Beacons vs expert waypoints — statistical analysis

Two independent expert sets, analyzed separately (different experts,
parks, and count-matched drift budgets):

- **Russ** — 30 segments (15 Central Park + 15 Prospect Park) (n = 30)
- **Sheldon** — 22 Central Park V2 segments (16 test routes; the 6 longest split at a mid-route waypoint so a single path is viable) (n = 22)
- **Russ/Robbie** — 16 Prospect Park comparison segments (15 trail routes authored for the NYU-NIH grant; Route 04 split at a mid-route waypoint and Route 08 trimmed to its wp3-7 span) (n = 16)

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

# Sheldon — 22 Central Park V2 segments (16 test routes; the 6 longest split at a mid-route waypoint so a single path is viable)

Count-matched drift budget for this set: R = 115 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Sheldon's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 1561 ± 939 |
| Pharos smoothest | 1568 ± 939 |
| Sheldon's path (reference) | 1575 ± 940 |

RM-ANOVA: F(2, 42) = 5.64, p = 0.0067

| comparison | mean Δ (ft) | t(21) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -7 | -1.53 | 0.14 | 0.22 | -0.33 |
| Pharos shortest − Sheldon's path (reference) | -13 | -3.80 | 0.001 | 0.0031 **\*** | -0.81 |
| Pharos smoothest − Sheldon's path (reference) | -7 | -1.67 | 0.11 | 0.22 | -0.36 |

## Nearest distance, Sheldon waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 12 ± 7 | 36 ± 29 |
| drift5 × smoothest | 21 ± 36 | 58 ± 103 |
| drift115 × shortest | 26 ± 23 | 90 ± 86 |
| drift115 × smoothest | 42 ± 45 | 140 ± 130 |

RM-ANOVA (per-segment means): F(3, 63) = 5.69, p = 0.0016

| comparison | mean Δ (ft) | t(21) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -9 | -1.21 | 0.24 | 0.48 | -0.26 |
| drift5 × shortest − drift115 × shortest | -13 | -3.11 | 0.0052 | 0.021 **\*** | -0.66 |
| drift5 × shortest − drift115 × smoothest | -30 | -3.32 | 0.0033 | 0.016 **\*** | -0.71 |
| drift5 × smoothest − drift115 × shortest | -5 | -0.53 | 0.6 | 0.6 | -0.11 |
| drift5 × smoothest − drift115 × smoothest | -21 | -3.74 | 0.0012 | 0.0072 **\*** | -0.80 |
| drift115 × shortest − drift115 × smoothest | -17 | -1.95 | 0.065 | 0.2 | -0.42 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Sheldon (hand-placed) | 6 ± 2 |
| Pharos drift-5, shortest | 20 ± 8 |
| Pharos drift-5, smoothest | 19 ± 7 |
| Pharos drift-115, shortest | 8 ± 3 |
| Pharos drift-115, smoothest | 7 ± 2 |

Pharos drift-5 (shortest) vs Sheldon's N: t(21) = 9.13, p = 9.3e-09 — the
app intentionally places far more beacons (continuous guidance);
Sheldon marks decision points only. The sparse condition uses the drift
budget (115 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~7.57
vs Sheldon's 6.5 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

22/22 segments where the shortest route follows the same path
Sheldon walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-22 mean ± SD |
|---|---|---|
| drift5 × shortest | 12 ± 7 | 12 ± 7 |
| drift5 × smoothest | 21 ± 36 | 21 ± 36 |
| drift115 × shortest | 26 ± 23 | 26 ± 23 |
| drift115 × smoothest | 42 ± 45 | 42 ± 45 |

RM-ANOVA (matched only): F(3, 63) = 5.69, p = 0.0016

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Sheldon

![Walking distance — Sheldon](figs/sheldon_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | Central Park V2 | 22 | 1561 | 939 | 1293 | 375 | 3538 |
| smoothest | Central Park V2 | 22 | 1568 | 939 | 1293 | 375 | 3538 |
| Sheldon's path | Central Park V2 | 22 | 1575 | 940 | 1299 | 375 | 3538 |

### Nearest distance, Sheldon waypoints → beacons (segment mean)

![Nearest distance, Sheldon waypoints → beacons (segment mean)](figs/sheldon_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 22 | 12 | 7 | 11 | 2 | 27 |
| d5 × smooth | Central Park V2 | 22 | 21 | 36 | 13 | 2 | 177 |
| d115 × short | Central Park V2 | 22 | 26 | 23 | 24 | 2 | 108 |
| d115 × smooth | Central Park V2 | 22 | 42 | 45 | 32 | 2 | 190 |

### Nearest distance, Sheldon waypoints → beacons (segment max)

![Nearest distance, Sheldon waypoints → beacons (segment max)](figs/sheldon_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Central Park V2 | 22 | 36 | 29 | 32 | 5 | 108 |
| d5 × smooth | Central Park V2 | 22 | 58 | 103 | 35 | 5 | 490 |
| d115 × short | Central Park V2 | 22 | 90 | 86 | 75 | 5 | 383 |
| d115 × smooth | Central Park V2 | 22 | 140 | 130 | 118 | 5 | 513 |

### Beacon counts — Sheldon

![Beacon counts — Sheldon](figs/sheldon_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Sheldon | Central Park V2 | 22 | 6 | 2 | 6 | 3 | 12 |
| d5 × short | Central Park V2 | 22 | 20 | 8 | 19 | 6 | 35 |
| d5 × smooth | Central Park V2 | 22 | 19 | 7 | 19 | 6 | 33 |
| d115 × short | Central Park V2 | 22 | 8 | 3 | 6 | 3 | 14 |
| d115 × smooth | Central Park V2 | 22 | 7 | 2 | 6 | 3 | 13 |

# Russ/Robbie — 16 Prospect Park comparison segments (15 trail routes authored for the NYU-NIH grant; Route 04 split at a mid-route waypoint and Route 08 trimmed to its wp3-7 span)

Count-matched drift budget for this set: R = 115 ft.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Russ/Robbie's path` is the suggested
route reconstructed through the expert's waypoints — a **reference
measurement of what they proposed**, not a Pharos routing mode (their
waypoints are never input to our algorithm).

| route | mean ± SD |
|---|---|
| Pharos shortest | 1273 ± 738 |
| Pharos smoothest | 1303 ± 752 |
| Russ/Robbie's path (reference) | 1302 ± 769 |

RM-ANOVA: F(2, 30) = 2.42, p = 0.11

| comparison | mean Δ (ft) | t(15) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| Pharos shortest − Pharos smoothest | -30 | -1.72 | 0.11 | 0.21 | -0.43 |
| Pharos shortest − Russ/Robbie's path (reference) | -29 | -2.76 | 0.014 | 0.043 **\*** | -0.69 |
| Pharos smoothest − Russ/Robbie's path (reference) | +1 | 0.04 | 0.97 | 0.97 | +0.01 |

## Nearest distance, Russ/Robbie waypoints → Pharos beacons (ft)

| condition | per-segment mean ± SD | per-segment max ± SD |
|---|---|---|
| drift5 × shortest | 14 ± 10 | 46 ± 43 |
| drift5 × smoothest | 19 ± 20 | 52 ± 56 |
| drift115 × shortest | 25 ± 23 | 97 ± 105 |
| drift115 × smoothest | 29 ± 27 | 101 ± 110 |

RM-ANOVA (per-segment means): F(3, 45) = 3.10, p = 0.036

| comparison | mean Δ (ft) | t(15) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | -5 | -1.06 | 0.3 | 0.91 | -0.27 |
| drift5 × shortest − drift115 × shortest | -11 | -2.33 | 0.034 | 0.18 | -0.58 |
| drift5 × shortest − drift115 × smoothest | -15 | -2.41 | 0.029 | 0.18 | -0.60 |
| drift5 × smoothest − drift115 × shortest | -6 | -0.92 | 0.37 | 0.91 | -0.23 |
| drift5 × smoothest − drift115 × smoothest | -10 | -2.06 | 0.057 | 0.23 | -0.52 |
| drift115 × shortest − drift115 × smoothest | -4 | -0.93 | 0.37 | 0.91 | -0.23 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Russ/Robbie (hand-placed) | 6 ± 2 |
| Pharos drift-5, shortest | 17 ± 7 |
| Pharos drift-5, smoothest | 17 ± 7 |
| Pharos drift-115, shortest | 8 ± 4 |
| Pharos drift-115, smoothest | 8 ± 4 |

Pharos drift-5 (shortest) vs Russ/Robbie's N: t(15) = 7.64, p = 1.5e-06 — the
app intentionally places far more beacons (continuous guidance);
Russ/Robbie marks decision points only. The sparse condition uses the drift
budget (115 ft) whose mean count comes closest to the expert's: placement
there is dominated by the app's MANDATORY safety anchors (corners,
walkway forks, crossings), which floor the count at ~7.81
vs Russ/Robbie's 5.69 — the app refuses to drop safety beacons
even at maximum sparsity, so exact count parity is unreachable by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

16/16 segments where the shortest route follows the same path
Russ/Robbie walked. On the rest, nearest-distance is bounded by route choice,
not placement quality.

| condition | matched mean ± SD | all-16 mean ± SD |
|---|---|---|
| drift5 × shortest | 14 ± 10 | 14 ± 10 |
| drift5 × smoothest | 19 ± 20 | 19 ± 20 |
| drift115 × shortest | 25 ± 23 | 25 ± 23 |
| drift115 × smoothest | 29 ± 27 | 29 ± 27 |

RM-ANOVA (matched only): F(3, 45) = 3.10, p = 0.036

## Descriptive statistics and plots

Bars = mean, whiskers = ±1 SD, dots = individual segments.

### Walking distance — Russ/Robbie

![Walking distance — Russ/Robbie](figs/russ_robbie_route_length.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| shortest | Prospect Park comparison | 16 | 1273 | 738 | 1206 | 276 | 3011 |
| smoothest | Prospect Park comparison | 16 | 1303 | 752 | 1278 | 276 | 3112 |
| Russ/Robbie's path | Prospect Park comparison | 16 | 1302 | 769 | 1216 | 276 | 3189 |

### Nearest distance, Russ/Robbie waypoints → beacons (segment mean)

![Nearest distance, Russ/Robbie waypoints → beacons (segment mean)](figs/russ_robbie_nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Prospect Park comparison | 16 | 14 | 10 | 12 | 2 | 37 |
| d5 × smooth | Prospect Park comparison | 16 | 19 | 20 | 12 | 2 | 77 |
| d115 × short | Prospect Park comparison | 16 | 25 | 23 | 17 | 2 | 76 |
| d115 × smooth | Prospect Park comparison | 16 | 29 | 27 | 17 | 2 | 77 |

### Nearest distance, Russ/Robbie waypoints → beacons (segment max)

![Nearest distance, Russ/Robbie waypoints → beacons (segment max)](figs/russ_robbie_nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | Prospect Park comparison | 16 | 46 | 43 | 34 | 3 | 130 |
| d5 × smooth | Prospect Park comparison | 16 | 52 | 56 | 34 | 3 | 203 |
| d115 × short | Prospect Park comparison | 16 | 97 | 105 | 50 | 3 | 358 |
| d115 × smooth | Prospect Park comparison | 16 | 101 | 110 | 49 | 3 | 358 |

### Beacon counts — Russ/Robbie

![Beacon counts — Russ/Robbie](figs/russ_robbie_beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Russ/Robbie | Prospect Park comparison | 16 | 6 | 2 | 6 | 2 | 9 |
| d5 × short | Prospect Park comparison | 16 | 17 | 7 | 18 | 5 | 29 |
| d5 × smooth | Prospect Park comparison | 16 | 17 | 7 | 18 | 5 | 29 |
| d115 × short | Prospect Park comparison | 16 | 8 | 4 | 7 | 2 | 18 |
| d115 × smooth | Prospect Park comparison | 16 | 8 | 4 | 7 | 2 | 18 |
