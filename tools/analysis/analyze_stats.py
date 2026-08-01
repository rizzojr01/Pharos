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

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy import stats

HERE = Path(__file__).parent
FIGS = HERE / "figs"

import json
META = json.loads((HERE / "collect_meta.json").read_text())
R = META["driftRFt"]  # count-matched (anchor-floor) drift, ft
PATH_MATCH_FT = 150  # Russ off-route below this = same path walked

# Dependent-variable families: {figure key: (title, y-label, {label: column})}
FAMILIES: dict[str, tuple[str, str, dict[str, str]]] = {
    "route_length": (
        "Walking distance",
        "route length (ft)",
        {
            "shortest": "len_shortest_ft",
            "smoothest": "len_smoothest_ft",
            "Russ's path": "len_russ_path_ft",
        },
    ),
    "nn_mean": (
        "Nearest distance, Russ waypoints → beacons (segment mean)",
        "nearest distance (ft)",
        {
            "d5 × short": "nn_mean_drift5_shortest",
            "d5 × smooth": "nn_mean_drift5_smoothest",
            f"d{R} × short": "nn_mean_driftR_shortest",
            f"d{R} × smooth": "nn_mean_driftR_smoothest",
        },
    ),
    "nn_max": (
        "Nearest distance, Russ waypoints → beacons (segment max)",
        "nearest distance (ft)",
        {
            "d5 × short": "nn_max_drift5_shortest",
            "d5 × smooth": "nn_max_drift5_smoothest",
            f"d{R} × short": "nn_max_driftR_shortest",
            f"d{R} × smooth": "nn_max_driftR_smoothest",
        },
    ),
    "beacon_count": (
        "Beacon counts",
        "beacons per segment",
        {
            "Russ": "russ_n",
            "d5 × short": "count_drift5_shortest",
            "d5 × smooth": "count_drift5_smoothest",
            f"d{R} × short": "count_driftR_shortest",
            f"d{R} × smooth": "count_driftR_smoothest",
        },
    ),
}

SUBSETS = [
    ("All", None),
    ("Central Park", "central_park"),
    ("Prospect Park", "prospect_park"),
]


def subset(df: pd.DataFrame, park: str | None) -> pd.DataFrame:
    return df if park is None else df[df["park"] == park]


def bar_dot(ax, data: pd.DataFrame, cols: dict[str, str], ylab: str, title: str) -> None:
    """Bar (mean) + SD error bar + jittered per-segment dots."""
    rng = np.random.default_rng(42)  # fixed seed: reproducible jitter
    labels = list(cols)
    for i, c in enumerate(cols.values()):
        v = data[c].to_numpy()
        ax.bar(i, v.mean(), width=0.62, color="#a8c4f0", edgecolor="#2455c3",
               zorder=1)
        ax.errorbar(i, v.mean(), yerr=v.std(ddof=1), color="#16305e",
                    capsize=5, lw=1.4, zorder=3)
        ax.scatter(i + rng.uniform(-0.16, 0.16, v.size), v, s=14,
                   color="#16305e", alpha=0.65, zorder=2)
    ax.set_xticks(range(len(labels)), labels, rotation=20, ha="right", fontsize=8)
    ax.set_title(title, fontsize=10)
    ax.set_ylabel(ylab, fontsize=9)
    ax.spines[["top", "right"]].set_visible(False)


def make_figures(df: pd.DataFrame) -> None:
    FIGS.mkdir(exist_ok=True)
    for key, (title, ylab, cols) in FAMILIES.items():
        fig, axes = plt.subplots(1, 3, figsize=(10.5, 3.4), sharey=True)
        for ax, (name, park) in zip(axes, SUBSETS):
            d = subset(df, park)
            bar_dot(ax, d, cols, ylab if ax is axes[0] else "", f"{name} (n={len(d)})")
        fig.suptitle(title, fontsize=12)
        fig.tight_layout(rect=(0, 0, 1, 0.96))
        fig.savefig(FIGS / f"{key}.png", dpi=150)
        plt.close(fig)


def descriptives(df: pd.DataFrame, cols: dict[str, str], out: list[str]) -> None:
    out.append("")
    out.append("| condition | subset | n | mean | SD | median | min | max |")
    out.append("|---|---|---|---|---|---|---|---|")
    for label, c in cols.items():
        for name, park in SUBSETS:
            v = subset(df, park)[c]
            out.append(
                f"| {label} | {name} | {len(v)} | {v.mean():.0f} | {v.std(ddof=1):.0f} "
                f"| {v.median():.0f} | {v.min():.0f} | {v.max():.0f} |"
            )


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
    out.append("Pharos routes come from start/end only. `Russ's path` is his suggested")
    out.append("route reconstructed through his waypoints — a **reference measurement of")
    out.append("what he proposed**, not a Pharos routing mode (his waypoints are never")
    out.append("input to our algorithm).")
    out.append("")
    out.append("| route | mean ± SD |")
    out.append("|---|---|")
    route_cols = {
        "Pharos shortest": "len_shortest_ft",
        "Pharos smoothest": "len_smoothest_ft",
        "Russ's path (reference)": "len_russ_path_ft",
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
        f"drift{R} × shortest": "nn_mean_driftR_shortest",
        f"drift{R} × smoothest": "nn_mean_driftR_smoothest",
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
    out.append(f"| Pharos drift-{R}, shortest | {msd(df['count_driftR_shortest'])} |")
    out.append(f"| Pharos drift-{R}, smoothest | {msd(df['count_driftR_smoothest'])} |")
    t, p = stats.ttest_rel(df["count_drift5_shortest"], df["russ_n"])
    out.append("")
    out.append(f"Pharos drift-5 (shortest) vs Russ N: t(29) = {t:.2f}, p = {p:.2g} — the")
    out.append("app intentionally places far more beacons (continuous guidance),")
    out.append("Russ marks decision points only. The sparse condition uses the drift")
    out.append(f"budget ({R} ft) whose mean count comes closest to Russ's: placement")
    out.append("there is dominated by the app's MANDATORY safety anchors (corners,")
    out.append(f"walkway forks, crossings), which floor the count at ~{META['meanCountAtR']}")
    out.append(f"vs Russ's {META['meanRussN']} — the app refuses to drop safety beacons")
    out.append("even at maximum sparsity, so exact count parity is unreachable by design.")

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

    # ------------------------------------- descriptives + bar-dot plots
    make_figures(df)
    out.append("")
    out.append("## Descriptive statistics and plots — all data and by park")
    out.append("")
    out.append("Bars = mean, whiskers = ±1 SD, dots = individual segments")
    out.append("(15 Central Park, 15 Prospect Park).")
    for key, (title, _ylab, cols) in FAMILIES.items():
        out.append("")
        out.append(f"### {title}")
        out.append("")
        out.append(f"![{title}](figs/{key}.png)")
        descriptives(df, cols, out)

    md = "\n".join(out) + "\n"
    (HERE / "ANALYSIS.md").write_text(md)
    (HERE / "analysis.html").write_text(to_html(md))
    print(md)


def to_html(md: str) -> str:
    """Minimal renderer for the limited markdown this script emits
    (headings, pipe tables, paragraphs, **bold**, `code`, escaped \\*)."""
    import html as html_mod
    import re

    def inline(s: str) -> str:
        s = html_mod.escape(s, quote=False)
        s = s.replace("\\*", "*")
        s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
        s = re.sub(r"`(.+?)`", r"<code>\1</code>", s)
        return s

    body: list[str] = []
    lines = md.split("\n")
    i = 0
    para: list[str] = []

    def flush() -> None:
        if para:
            body.append(f"<p>{inline(' '.join(para))}</p>")
            para.clear()

    while i < len(lines):
        ln = lines[i]
        if ln.startswith("|"):
            flush()
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                cells = [c.strip() for c in lines[i].strip("|").split("|")]
                rows.append(cells)
                i += 1
            body.append("<table>")
            body.append(
                "<tr>" + "".join(f"<th>{inline(c)}</th>" for c in rows[0]) + "</tr>"
            )
            for r in rows[2:]:  # skip separator row
                body.append("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>")
            body.append("</table>")
            continue
        img = re.match(r"^!\[(.*?)\]\((.*?)\)$", ln.strip())
        if img:
            flush()
            body.append(
                f'<img src="{img.group(2)}" alt="{html_mod.escape(img.group(1))}" '
                'style="max-width:100%">'
            )
        elif ln.startswith("#"):
            flush()
            level = len(ln) - len(ln.lstrip("#"))
            body.append(f"<h{level}>{inline(ln.lstrip('# '))}</h{level}>")
        elif not ln.strip():
            flush()
        else:
            para.append(ln.strip())
        i += 1
    flush()

    return f"""<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Beacons vs Russ — statistical analysis</title>
<style>
  body {{ font: 15px/1.55 -apple-system, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; color: #222; }}
  table {{ border-collapse: collapse; margin: 0.8em 0; }}
  th, td {{ border: 1px solid #ccc; padding: 4px 10px; text-align: left; }}
  th {{ background: #f2f2f2; }}
  code {{ background: #f4f4f4; padding: 1px 4px; border-radius: 3px; }}
  a {{ color: #2455c3; }}
</style>
</head>
<body>
<p><a href="compare_beacons.html">&larr; back to the map</a></p>
{chr(10).join(body)}
</body>
</html>
"""


if __name__ == "__main__":
    main()
