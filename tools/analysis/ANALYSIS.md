# Beacons vs Russ — statistical analysis

30 segments (15 Central Park + 15 Prospect Park). All conditions are
within-segment, so ANOVAs are one-way repeated-measures and t-tests are
paired. Nearest = each Russ waypoint to its closest Pharos beacon,
averaged within a segment first. Holm correction across each family of
pairwise tests; \* = significant at α = .05 after correction.

## Walking distance (route length, ft)

Pharos routes come from start/end only. `Russ's path` is his suggested
route reconstructed through his waypoints — a **reference measurement of
what he proposed**, not a Pharos routing mode (his waypoints are never
input to our algorithm).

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
| drift5 × shortest | 165 ± 175 | 432 ± 343 |
| drift5 × smoothest | 163 ± 185 | 391 ± 366 |
| matchN × shortest | 215 ± 167 | 553 ± 323 |
| matchN × smoothest | 210 ± 176 | 509 ± 335 |

RM-ANOVA (per-segment means): F(3, 87) = 7.69, p = 0.00013

| comparison | mean Δ (ft) | t(29) | p | p (Holm) | Cohen's dz |
|---|---|---|---|---|---|
| drift5 × shortest − drift5 × smoothest | +2 | 0.15 | 0.88 | 1 | +0.03 |
| drift5 × shortest − matchN × shortest | -50 | -5.78 | 3e-06 | 1.8e-05 **\*** | -1.05 |
| drift5 × shortest − matchN × smoothest | -45 | -2.67 | 0.012 | 0.037 **\*** | -0.49 |
| drift5 × smoothest − matchN × shortest | -52 | -3.00 | 0.0055 | 0.022 **\*** | -0.55 |
| drift5 × smoothest − matchN × smoothest | -47 | -5.13 | 1.8e-05 | 8.9e-05 **\*** | -0.94 |
| matchN × shortest − matchN × smoothest | +5 | 0.32 | 0.75 | 1 | +0.06 |

## Beacon counts

| method | mean ± SD |
|---|---|
| Russ (hand-placed) | 5 ± 1 |
| Pharos drift-5, shortest | 24 ± 10 |
| Pharos drift-5, smoothest | 23 ± 9 |

Pharos drift-5 (shortest) vs Russ N: t(29) = 10.73, p = 1.3e-11 — the
app intentionally places far more beacons (audio guidance every ~100 ft),
Russ marks decision points only. Match-N mode equalizes counts by design.

## Sensitivity: path-matched segments only (off-route ≤ 150 ft)

10/30 segments where the shortest route follows the same path
Russ walked. On the rest, nearest-distance is bounded by route choice, not
placement quality.

| condition | matched mean ± SD | all-30 mean ± SD |
|---|---|---|
| drift5 × shortest | 63 ± 75 | 165 ± 175 |
| drift5 × smoothest | 67 ± 79 | 163 ± 185 |
| matchN × shortest | 125 ± 76 | 215 ± 167 |
| matchN × smoothest | 118 ± 91 | 210 ± 176 |

RM-ANOVA (matched only): F(3, 27) = 4.48, p = 0.011

## Descriptive statistics and plots — all data and by park

Bars = mean, whiskers = ±1 SD, dots = individual segments
(15 Central Park, 15 Prospect Park).

### Walking distance

![Walking distance](figs/route_length.png)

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

![Nearest distance, Russ waypoints → beacons (segment mean)](figs/nn_mean.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | All | 30 | 165 | 175 | 118 | 6 | 794 |
| d5 × short | Central Park | 15 | 189 | 223 | 128 | 9 | 794 |
| d5 × short | Prospect Park | 15 | 141 | 112 | 108 | 6 | 320 |
| d5 × smooth | All | 30 | 163 | 185 | 98 | 6 | 794 |
| d5 × smooth | Central Park | 15 | 196 | 231 | 138 | 9 | 794 |
| d5 × smooth | Prospect Park | 15 | 130 | 123 | 78 | 6 | 320 |
| N × short | All | 30 | 215 | 167 | 198 | 30 | 806 |
| N × short | Central Park | 15 | 260 | 209 | 201 | 46 | 806 |
| N × short | Prospect Park | 15 | 170 | 100 | 184 | 30 | 320 |
| N × smooth | All | 30 | 210 | 176 | 181 | 9 | 806 |
| N × smooth | Central Park | 15 | 257 | 220 | 219 | 9 | 806 |
| N × smooth | Prospect Park | 15 | 164 | 107 | 123 | 29 | 320 |

### Nearest distance, Russ waypoints → beacons (segment max)

![Nearest distance, Russ waypoints → beacons (segment max)](figs/nn_max.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| d5 × short | All | 30 | 432 | 343 | 374 | 17 | 1583 |
| d5 × short | Central Park | 15 | 494 | 408 | 383 | 18 | 1583 |
| d5 × short | Prospect Park | 15 | 370 | 262 | 326 | 17 | 761 |
| d5 × smooth | All | 30 | 391 | 366 | 315 | 17 | 1583 |
| d5 × smooth | Central Park | 15 | 467 | 437 | 458 | 18 | 1583 |
| d5 × smooth | Prospect Park | 15 | 315 | 272 | 208 | 17 | 761 |
| N × short | All | 30 | 553 | 323 | 559 | 62 | 1609 |
| N × short | Central Park | 15 | 646 | 378 | 584 | 151 | 1609 |
| N × short | Prospect Park | 15 | 461 | 234 | 535 | 62 | 761 |
| N × smooth | All | 30 | 509 | 335 | 513 | 18 | 1609 |
| N × smooth | Central Park | 15 | 593 | 402 | 600 | 18 | 1609 |
| N × smooth | Prospect Park | 15 | 424 | 236 | 492 | 62 | 761 |

### Beacon counts

![Beacon counts](figs/beacon_count.png)

| condition | subset | n | mean | SD | median | min | max |
|---|---|---|---|---|---|---|---|
| Russ | All | 30 | 5 | 1 | 5 | 4 | 7 |
| Russ | Central Park | 15 | 5 | 1 | 5 | 4 | 7 |
| Russ | Prospect Park | 15 | 5 | 1 | 5 | 4 | 6 |
| d5 × short | All | 30 | 24 | 10 | 25 | 4 | 40 |
| d5 × short | Central Park | 15 | 31 | 6 | 29 | 20 | 40 |
| d5 × short | Prospect Park | 15 | 16 | 7 | 18 | 4 | 28 |
| d5 × smooth | All | 30 | 23 | 9 | 22 | 7 | 41 |
| d5 × smooth | Central Park | 15 | 30 | 6 | 29 | 21 | 41 |
| d5 × smooth | Prospect Park | 15 | 16 | 5 | 18 | 7 | 22 |
