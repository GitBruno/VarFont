#!/usr/bin/env python3
"""Render paper charts from a VarFont `bench` CSV.

The `bench` target (research/bench.cpp) writes a CSV whose first lines are a
``# key,value`` metadata header (date, GPU, GL version, font, frame counts)
followed by one row per (config, cull, em) measured cell. This script turns that
data into a small set of figures for the paper / docs, so the charts are always
reproducible from the recorded numbers rather than hand-drawn.

Usage:
    python research/tools/plot_bench.py research/bench_results/<gpu>.csv
    python research/tools/plot_bench.py research/bench_results/*.csv --outdir paper/figures

Produces (in --outdir, default paper/figures):
    bench_gpu_by_config.(png|svg)   GPU ms per config across em sizes (cull on)
    bench_cull_ab.(png|svg)         convex-hull cull on/off GPU ms vs em
    bench_fps_by_config.(png|svg)   uncapped FPS per config across em sizes
    bench_cpu_split.(png|svg)       CPU cost split: blend vs raster per config

Requires matplotlib (`pip install matplotlib`).
"""
import argparse
import csv
import glob
import os
import sys

# Same unified stroke scheme as research/tools/make_figures.py (anchored to the paper's
# ~0.8 pt table rules): a hairline for receding elements (grids, bar edges) and one
# main weight for foreground linework (fit curves, marker edges).
LW_HAIR = 0.6
LW_MAIN = 1.0

# Same three-tier type scale as research/tools/make_figures.py so charts and diagrams carry
# labels at identical sizes: title, normal label, and small (legend/tick/annotation).
FS_TITLE = 11.0
FS_LABEL = 9.0
FS_SMALL = 8.0


def read_bench_csv(path):
    """Return (meta: dict, rows: list[dict]) from a bench CSV with a # header."""
    meta, data_lines = {}, []
    with open(path, "r", encoding="utf-8", newline="") as f:
        for line in f:
            if line.startswith("#"):
                parts = line[1:].strip().split(",")
                if len(parts) >= 2:
                    meta[parts[0].strip()] = ",".join(parts[1:]).strip()
            else:
                data_lines.append(line)
    rows = []
    for r in csv.DictReader(data_lines):
        # Coerce numeric columns.
        for k, v in list(r.items()):
            if k in ("config", "cull"):
                continue
            try:
                r[k] = float(v)
            except (TypeError, ValueError):
                pass
        rows.append(r)
    return meta, rows


def _subtitle(meta):
    bits = []
    if meta.get("gpu"):
        bits.append(meta["gpu"])
    if meta.get("font"):
        bits.append(os.path.basename(meta["font"]))
    return "  |  ".join(bits)


def _save(fig, outdir, name):
    os.makedirs(outdir, exist_ok=True)
    for ext in ("png", "svg"):
        p = os.path.join(outdir, f"{name}.{ext}")
        fig.savefig(p, bbox_inches="tight", dpi=140)
        print(f"wrote {p}")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("csv", nargs="+", help="bench CSV file(s) or glob(s)")
    ap.add_argument("--outdir", default="paper/figures", help="output directory")
    args = ap.parse_args()

    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        sys.exit("matplotlib is required: pip install matplotlib")

    # Match the conceptual figures (make_figures.py): serif labels, Computer-Modern
    # math, and thin strokes so the charts read classy next to the paper's body text.
    plt.rcParams.update({
        "font.family": "serif",
        "mathtext.fontset": "cm",
        "lines.linewidth": LW_MAIN,
        "patch.linewidth": LW_HAIR,
        "axes.linewidth": LW_HAIR,
        "grid.linewidth": LW_HAIR,
        "font.size": FS_LABEL,
        "axes.titlesize": FS_TITLE,
        "figure.titlesize": FS_TITLE,
        "legend.fontsize": FS_SMALL,
        "xtick.labelsize": FS_SMALL,
        "ytick.labelsize": FS_SMALL,
    })

    # Expand globs; take the first CSV that exists for the charts (one machine).
    paths = []
    for pat in args.csv:
        paths.extend(sorted(glob.glob(pat)))
    paths = [p for p in paths if os.path.isfile(p)]
    if not paths:
        sys.exit("no CSV files matched")
    path = paths[0]
    meta, rows = read_bench_csv(path)
    if not rows:
        sys.exit(f"{path}: no data rows")

    sub = _subtitle(meta)
    configs = []
    for r in rows:                       # preserve first-seen order
        if r["config"] not in configs:
            configs.append(r["config"])
    ems = sorted({r["em"] for r in rows})

    # Greyscale, print-friendly palette: shades from light to dark plus hatches so
    # the bars/series stay distinguishable in black & white.
    def _greys(n):
        if n <= 1:
            return ["#888888"]
        return ["#%02x%02x%02x" % ((round(0xdc + i / (n - 1) * (0x20 - 0xdc)),) * 3)
                for i in range(n)]
    colors = _greys(len(configs))
    hatches = ["", "////", "\\\\\\\\", "xxxx", "....", "++++", "oo"]

    # The CSV stores cull as "1"/"0"; the markdown uses on/off. Accept any spelling.
    def _cull_match(val, want):
        v = str(val).strip().lower()
        return (want == "on" and v in ("1", "on", "true")) or \
               (want == "off" and v in ("0", "off", "false"))

    def rows_for(cfg, cull=None):
        out = [r for r in rows if r["config"] == cfg]
        if cull is not None:
            out = [r for r in out if _cull_match(r["cull"], cull)]
        return out

    # 1) GPU ms per config across em sizes (cull on, the shipping default).
    fig, ax = plt.subplots(figsize=(7.5, 4.2))
    bw = 0.8 / max(1, len(configs))
    for ci, cfg in enumerate(configs):
        rs = {r["em"]: r for r in rows_for(cfg, cull="on")}
        if not rs:                       # static-cache has no cull dimension; use any
            rs = {r["em"]: r for r in rows_for(cfg)}
        xs = [i + ci * bw for i in range(len(ems))]
        ys = [rs[e]["gpu_mean"] if e in rs else 0.0 for e in ems]
        ax.bar(xs, ys, width=bw, label=cfg, color=colors[ci],
               edgecolor="black", linewidth=LW_HAIR, hatch=hatches[ci % len(hatches)])
    ax.set_xticks([i + bw * (len(configs) - 1) / 2 for i in range(len(ems))])
    ax.set_xticklabels([f"{int(e)} px" for e in ems])
    ax.set_ylabel("GPU time per frame (ms)")
    ax.set_title("GPU render time by configuration (cull on)\n" + sub, fontsize=FS_TITLE)
    ax.legend(fontsize=FS_SMALL)
    ax.grid(axis="y", alpha=0.3)
    _save(fig, args.outdir, "bench_gpu_by_config")
    plt.close(fig)

    # 2) Convex-hull cull A/B for the live GPU-reconstruction morph path only, so the
    # chart is exactly two lines (cull on vs off) and matches the paper's table. The
    # cull lives in the coverage shader, so the CPU-blend config behaves identically;
    # showing both would just draw two overlapping pairs.
    def _is_gpu_morph(cfg):
        c = cfg.lower()
        return "gpu" in c and "static" not in c
    ab_cfgs = [c for c in configs if _is_gpu_morph(c)] or \
              [c for c in configs if rows_for(c, "on") and rows_for(c, "off")]
    import numpy as np
    fig, ax = plt.subplots(figsize=(7.5, 4.2))
    plotted = False

    # GPU fill cost is area-bound (covered pixels grow ~ em^2), so the samples are
    # joined by a smooth curve rather than straight segments. We use a shape-preserving
    # monotone cubic (Fritsch-Carlson) that (a) passes exactly through every measured
    # marker and (b) never overshoots or dips between them -- fill time only grows with
    # em, so a plain least-squares parabola (which floats off the flat low-em samples)
    # or an unconstrained polyfit (whose vertex can fall in-range) are both wrong here.
    def _mono(xs, ys, n=200):
        h = np.diff(xs)
        d = np.diff(ys) / h                       # secant slopes
        m = np.empty_like(xs)                     # node tangents
        m[1:-1] = (d[:-1] + d[1:]) / 2.0
        m[0], m[-1] = d[0], d[-1]
        for k in range(len(d)):                   # enforce monotonicity
            if d[k] == 0.0:
                m[k] = m[k + 1] = 0.0
            else:
                a, b = m[k] / d[k], m[k + 1] / d[k]
                s = a * a + b * b
                if s > 9.0:
                    t = 3.0 / np.sqrt(s)
                    m[k], m[k + 1] = t * a * d[k], t * b * d[k]
        xx = np.linspace(xs[0], xs[-1], n)
        yy = np.empty_like(xx)
        idx = np.clip(np.searchsorted(xs, xx) - 1, 0, len(xs) - 2)
        for j, (xi, i) in enumerate(zip(xx, idx)):
            t = (xi - xs[i]) / h[i]
            h00 = 2 * t**3 - 3 * t**2 + 1
            h10 = t**3 - 2 * t**2 + t
            h01 = -2 * t**3 + 3 * t**2
            h11 = t**3 - t**2
            yy[j] = (h00 * ys[i] + h10 * h[i] * m[i]
                     + h01 * ys[i + 1] + h11 * h[i] * m[i + 1])
        return xx, yy

    def series(d, style, marker, fill, label):
        xs = np.array(sorted(d), dtype=float)
        ys = np.array([d[x] for x in xs], dtype=float)
        ax.plot(xs, ys, marker, color="#222222", linestyle="none", markeredgewidth=LW_MAIN,
                markerfacecolor=fill, markeredgecolor="#222222", zorder=4)
        if len(xs) >= 2:
            xx, yy = _mono(xs, ys)
            ax.plot(xx, yy, style, color="#222222", label=label, zorder=3)

    for cfg in ab_cfgs[:1]:               # a single config -> two clear curves
        on = {r["em"]: r["gpu_mean"] for r in rows_for(cfg, cull="on")}
        off = {r["em"]: r["gpu_mean"] for r in rows_for(cfg, cull="off")}
        if not (on and off):
            continue
        plotted = True
        series(off, "--", "s", "white", "cull off")
        series(on, "-", "o", "#222222", "cull on")
    if plotted:
        ax.set_xlabel("em size (px)")
        ax.set_ylabel("GPU fill time per frame (ms)")
        ax.set_title("Per-fragment convex-hull cull: on vs off (morph-exact-gpu)\n"
                     "markers measured, curve = monotone interpolation through them\n" + sub,
                     fontsize=FS_TITLE)
        ax.legend(fontsize=FS_SMALL)
        ax.grid(alpha=0.3)
        _save(fig, args.outdir, "bench_cull_ab")
    plt.close(fig)

    # 3) Uncapped FPS per config across em sizes.
    fig, ax = plt.subplots(figsize=(7.5, 4.2))
    for ci, cfg in enumerate(configs):
        rs = {r["em"]: r for r in rows_for(cfg, cull="on")} or {r["em"]: r for r in rows_for(cfg)}
        if not rs:
            rs = {r["em"]: r for r in rows_for(cfg)}
        xs = [i + ci * bw for i in range(len(ems))]
        ys = [rs[e]["fps"] if e in rs else 0.0 for e in ems]
        ax.bar(xs, ys, width=bw, label=cfg, color=colors[ci],
               edgecolor="black", linewidth=LW_HAIR, hatch=hatches[ci % len(hatches)])
    ax.set_xticks([i + bw * (len(configs) - 1) / 2 for i in range(len(ems))])
    ax.set_xticklabels([f"{int(e)} px" for e in ems])
    ax.set_ylabel("frames per second (uncapped)")
    ax.set_title("Throughput by configuration\n" + sub, fontsize=FS_TITLE)
    ax.legend(fontsize=FS_SMALL)
    ax.grid(axis="y", alpha=0.3)
    _save(fig, args.outdir, "bench_fps_by_config")
    plt.close(fig)

    # 4) CPU cost split (blend vs raster submit), stacked, at the largest em (cull on).
    em = ems[-1]
    fig, ax = plt.subplots(figsize=(7.5, 4.2))
    blend, raster, labels = [], [], []
    for cfg in configs:
        rs = rows_for(cfg, cull="on") or rows_for(cfg)
        rs = [r for r in rs if r["em"] == em]
        if not rs:
            continue
        labels.append(cfg)
        blend.append(rs[0]["blend_mean"])
        raster.append(rs[0]["raster_mean"])
    x = range(len(labels))
    ax.bar(x, blend, label="CPU morph blend", color="#bbbbbb",
           edgecolor="black", linewidth=LW_HAIR, hatch="////")
    ax.bar(x, raster, bottom=blend, label="CPU raster submit", color="#444444",
           edgecolor="black", linewidth=LW_HAIR)
    ax.set_xticks(list(x))
    ax.set_xticklabels(labels, rotation=15, ha="right", fontsize=FS_SMALL)
    ax.set_ylabel("CPU time per frame (ms)")
    ax.set_title(f"CPU cost breakdown at {int(em)} px (cull on)\n" + sub, fontsize=FS_TITLE)
    ax.legend(fontsize=FS_SMALL)
    ax.grid(axis="y", alpha=0.3)
    _save(fig, args.outdir, "bench_cpu_split")
    plt.close(fig)

    print("done.")


if __name__ == "__main__":
    main()
