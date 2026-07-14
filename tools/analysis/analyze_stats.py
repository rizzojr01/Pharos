#!/usr/bin/env python3
"""Statistical analysis of the Beacons-vs-Russ segment stats.

Reads tools/analysis/segment_stats.csv (see collect_stats.mts) and writes
tools/analysis/ANALYSIS.md with:

  - means +/- SD for every stat on the compare page, across the 30 segments
  - one-way repeated-measures ANOVAs (conditions are within-segment, so RM
    is the appropriate design; computed manually -- no statsmodels needed)
  - pairwise paired t-tests with Holm correction and Cohen's dz effect sizes
  - a sensitivity split on path match (Russ off-route <= 150 ft), since
    beacon agreement is bounded by route choice on mismatched segments

Usage:
    python3 tools/analysis/analyze_stats.py
"""
from __future__ import annotations

import itertools
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats

HERE = Path(__file__).parent
PATH_MATCH_FT = 150  # Russ off-route below this = same path walked


def rm_anova(data: np.ndarray) -> tuple[float, float, tuple[int, int]]:
    """One-way repeated-measures ANOVA. data: (subjects, conditions)."""
    n, k = data.shape
    grand = data.mean()
    ss_cond = n * ((data.mean(axis=0) - grand) ** 2).sum()
    ss_subj = k * ((data.mean(axis=1) - grand) ** 2).sum()
    ss_tot = ((data - grand) ** 2).sum()
    ss_err = ss_tot - ss_cond - ss_subj
    df_cond = k - 1
    df_err = (k - 1) * (n - 1)
    f = (ss_cond / df_cond) / (ss_err / df_err)
    p = stats.f.sf(f, df_cond, df_err)
    return f, p, (df_cond, df_err)


def holm(pvals: list[float]) -> list[float]:
    """Holm-Bonferroni adjusted p-values."""
    m = len(pvals)
    order = np.argsort(pvals)
    adj = np.empty(m)
    running = 0.0
    for rank, idx in enumerate(order):
        running = max(running, (m - rank) * pvals[idx])
        adj[idx] = min(1.0, running)
    return adj.tolist()


def msd(x: pd.Series) -> str:
    return f"{x.mean():.0f} ± {x.std(ddof=1):.0f}"


def pairwise(df: pd.DataFrame, cols: dict[str, str], out: list[str]) -> None:
    """Paired t-tests over all column pairs, Holm-corrected, with Cohen's dz."""
    pairs = list(itertools.combinations(cols, 2))
    raw = []
    rows = []
    for a, b in pairs:
        d = df[cols[a]] - df[cols[b]]
        t, p = stats.ttest_rel(df[cols[a]], df[cols[b]])
        dz = d.mean() / d.std(ddof=1)
        raw.append(p)
        rows.append((a, b, d.mean(), t, p, dz))
    adj = holm(raw)
    out.append("")
    out.append("| comparison | mean Δ (ft) | t(29) | p | p (Holm) | Cohen's dz |")
    out.append("|---|---|---|---|---|---|")
    for (a, b, dm, t, p, dz), pa in zip(rows, adj):
        star = " **\\***" if pa < 0.05 else ""
        out.append(f"| {a} − {b} | {dm:+.0f} | {t:.2f} | {p:.2g} | {pa:.2g}{star} | {dz:+.2f} |")


def main() -> None:
    df = pd.read_csv(HERE / "segment_stats.csv")
    n = len(df)
    out: list[str] = []
    out.append("# Beacons vs Russ — statistical analysis")
    out.append("")
    out.append(f"{n} segments (15 Central Park + 15 Prospect Park). All conditions are")
    out.append("within-segment, so ANOVAs are one-way repeated-measures and t-tests are")
    out.append("paired. Nearest = each Russ waypoint to its closest Pharos beacon,")
    out.append("averaged within a segment first. Holm correction across each family of")
    out.append("pairwise tests; \\* = significant at α = .05 after correction.")

    # ---------------------------------------------------------------- routes
    out.append("")
    out.append("## Walking distance (route length, ft)")
    out.append("")
    out.append("`russ_via` = OSRM foot route forced through Russ's waypoints — the")
    out.append("distance a user walks if his waypoints dictate the path.")
    out.append("")
    out.append("| route | mean ± SD |")
    out.append("|---|---|")
    route_cols = {
        "shortest": "len_shortest_ft",
        "smoothest": "len_smoothest_ft",
        "russ_via": "len_russ_via_ft",
    }
    for k, c in route_cols.items():
        out.append(f"| {k} | {msd(df[c])} |")
    f, p, dfree = rm_anova(df[list(route_cols.values())].to_numpy())
    out.append("")
    out.append(f"RM-ANOVA: F({dfree[0]}, {dfree[1]}) = {f:.2f}, p = {p:.2g}")
    pairwise(df, route_cols, out)

    # -------------------------------------------------------------- nn means
    out.append("")
    out.append("## Nearest distance, Russ waypoints → Pharos beacons (ft)")
    out.append("")
    out.append("| condition | per-segment mean ± SD | per-segment max ± SD |")
    out.append("|---|---|---|")
    nn_cols = {
        "drift5 × shortest": "nn_mean_drift5_shortest",
        "drift5 × smoothest": "nn_mean_drift5_smoothest",
        "matchN × shortest": "nn_mean_matchN_shortest",
        "matchN × smoothest": "nn_mean_matchN_smoothest",
    }
    for k, c in nn_cols.items():
        cmax = c.replace("nn_mean", "nn_max")
        out.append(f"| {k} | {msd(df[c])} | {msd(df[cmax])} |")
    f, p, dfree = rm_anova(df[list(nn_cols.values())].to_numpy())
    out.append("")
    out.append(f"RM-ANOVA (per-segment means): F({dfree[0]}, {dfree[1]}) = {f:.2f}, p = {p:.2g}")
    pairwise(df, nn_cols, out)

    # ---------------------------------------------------------------- counts
    out.append("")
    out.append("## Beacon counts")
    out.append("")
    out.append("| method | mean ± SD |")
    out.append("|---|---|")
    out.append(f"| Russ (hand-placed) | {msd(df['russ_n'])} |")
    out.append(f"| Pharos drift-5, shortest | {msd(df['count_drift5_shortest'])} |")
    out.append(f"| Pharos drift-5, smoothest | {msd(df['count_drift5_smoothest'])} |")
    t, p = stats.ttest_rel(df["count_drift5_shortest"], df["russ_n"])
    out.append("")
    out.append(f"Pharos drift-5 (shortest) vs Russ N: t(29) = {t:.2f}, p = {p:.2g} — the")
    out.append("app intentionally places far more beacons (audio guidance every ~100 ft),")
    out.append("Russ marks decision points only. Match-N mode equalizes counts by design.")

    # --------------------------------------------------- path-match split
    matched = df[df["russ_offroute_shortest_ft"] <= PATH_MATCH_FT]
    out.append("")
    out.append(f"## Sensitivity: path-matched segments only (off-route ≤ {PATH_MATCH_FT} ft)")
    out.append("")
    out.append(f"{len(matched)}/{n} segments where the shortest route follows the same path")
    out.append("Russ walked. On the rest, nearest-distance is bounded by route choice, not")
    out.append("placement quality.")
    out.append("")
    out.append("| condition | matched mean ± SD | all-30 mean ± SD |")
    out.append("|---|---|---|")
    for k, c in nn_cols.items():
        out.append(f"| {k} | {msd(matched[c])} | {msd(df[c])} |")
    if len(matched) > 3:
        f, p, dfree = rm_anova(matched[list(nn_cols.values())].to_numpy())
        out.append("")
        out.append(f"RM-ANOVA (matched only): F({dfree[0]}, {dfree[1]}) = {f:.2f}, p = {p:.2g}")

    (HERE / "ANALYSIS.md").write_text("\n".join(out) + "\n")
    print("\n".join(out))


if __name__ == "__main__":
    main()
