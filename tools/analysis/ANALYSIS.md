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
