#!/usr/bin/env python3
"""Render the paper's *conceptual* figures (precise, code-drawn, reproducible).

Unlike research/tools/plot_bench.py (which charts measured data), this draws the
architecture/algorithm diagrams so they are versioned and editable rather than
hand-illustrated:

    fig_pipeline.(png|svg)        gvar/CFF2 -> knot-lattice sampling -> base+deltas
                                  -> GPU reconstruct -> exact coverage
    fig_bilinear_sheet.(png|svg)  curved bilinear sheet through 4 corner masters
    fig_order2_select.(png|svg)   order-2 pair selection among the K strongest axes
    fig_convex_hull_cull.(png|svg) per-fragment convex-hull cull on a real glyph's
                                  quadratic Beziers (abstract fallback w/o a font)
    fig_quality.(png|svg)         our analytic coverage vs FreeType AA + |difference|
                                  (needs a dump from `morph_probe --quality`)

Usage: python research/tools/make_figures.py [--outdir paper/figures]
       [--quality-bin paper/figures/quality.bin]
Requires matplotlib (+ numpy for the quality figure).
"""
import argparse
import os
import sys

# Unified line-width scheme for every figure, anchored to the paper's table rules
# (~0.8 pt) so the diagram linework reads at the same weight as the surrounding
# text. Only two tiers: a hairline for elements that must recede (grids, faint
# wireframes, helper polygons) and one main weight for all foreground linework
# (boxes, arrows, curves, arcs, marker edges). Meaning that used to ride on line
# width (kept vs pruned, order-1 vs order-2) is carried by colour/linestyle instead,
# so the stroke weight itself stays uniform across the whole figure set.
LW_HAIR = 0.6   # grids, faint wireframes/edges, dotted helper polygons
LW_MAIN = 1.0   # everything foreground: boxes, arrows, curves, arcs, marker edges

# Matching three-tier type scale (mirrors the line-width scheme): every figure uses
# only these sizes so label weight is uniform across the whole set. No per-label
# emphasis by size -- emphasis is carried by colour, exactly like the stroke scheme.
FS_TITLE = 11.0   # the figure title / suptitle only
FS_LABEL = 9.0    # all normal labels (axis labels, master/point labels, notes)
FS_SMALL = 8.0    # secondary annotations, legends, tags, magnifier captions


def save(fig, outdir, name, pad_inches=0.02):
    os.makedirs(outdir, exist_ok=True)
    for ext in ("png", "svg"):
        p = os.path.join(outdir, f"{name}.{ext}")
        fig.savefig(p, bbox_inches="tight", pad_inches=pad_inches, dpi=150)
        print(f"wrote {p}")


def glyph_segments(fontpath, char, axes):
    """Real glyph outline as quadratic/line segments (font units, y-up).

    Returns (segments, upm). Each segment is ('q', P0, P1, P2) for a quadratic
    Bezier (P1 off-curve) or ('l', P0, P1) for a line. TrueType outlines (e.g.
    Roboto Flex) are natively quadratic, so this mirrors what the coverage shader
    sees. Requires fontTools.
    """
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont
    from fontTools.pens.recordingPen import RecordingPen
    f = TTFont(fontpath)
    instantiateVariableFont(f, axes, inplace=True)
    upm = f["head"].unitsPerEm
    gname = f.getBestCmap()[ord(char)]
    pen = RecordingPen()
    f.getGlyphSet()[gname].draw(pen)
    f.close()

    segs, start, last = [], None, None
    for op, args in pen.value:
        if op == "moveTo":
            start = last = args[0]
        elif op == "lineTo":
            segs.append(("l", last, args[0])); last = args[0]
        elif op == "qCurveTo":
            pts = list(args); on_last = pts[-1]; offs = pts[:-1]
            prev = last
            for i, off in enumerate(offs):
                on = on_last if i == len(offs) - 1 else \
                    ((off[0] + offs[i + 1][0]) / 2.0, (off[1] + offs[i + 1][1]) / 2.0)
                segs.append(("q", prev, off, on)); prev = on
            last = on_last
        elif op == "curveTo":   # cubic (CFF); coarse split — RobotoFlex won't hit this
            c1, c2, on = args[-3], args[-2], args[-1]
            mid = ((c1[0] + c2[0]) / 2.0, (c1[1] + c2[1]) / 2.0)
            segs.append(("q", last, c1, mid)); segs.append(("q", mid, c2, on)); last = on
        elif op in ("closePath", "endPath"):
            if start and last and last != start:
                segs.append(("l", last, start))
            last = start
    return segs, upm


def fig_pipeline(plt, outdir):
    import matplotlib.patches as mp
    fig, ax = plt.subplots(figsize=(12, 3.4))
    ax.set_xlim(0, 12); ax.set_ylim(0, 3.4); ax.axis("off")

    stages = [
        ("gvar / CFF2\n(font deltas)", "#37474f"),
        ("knot-lattice\ncorner sampling\n(FreeType)", "#1565c0"),
        ("base +\nper-term deltas\n(design units)", "#1565c0"),
        ("static GPU\ndelta buffer\n(RGBA32F)", "#2e7d32"),
        ("GPU reconstruct\nbase + Σ w·Δ", "#2e7d32"),
        ("exact-area\ncoverage + cull\n(1 pass)", "#6a1b9a"),
        ("atlas →\ncomposite", "#37474f"),
    ]
    n = len(stages)
    bw, gap = 1.45, 0.18
    x0 = 0.15
    y = 1.5
    centers = []
    for i, (label, color) in enumerate(stages):
        x = x0 + i * (bw + gap)
        box = mp.FancyBboxPatch((x, y - 0.55), bw, 1.1,
                                boxstyle="round,pad=0.02,rounding_size=0.08",
                                linewidth=LW_MAIN, edgecolor=color, facecolor=color + "22")
        ax.add_patch(box)
        ax.text(x + bw / 2, y, label, ha="center", va="center", fontsize=FS_SMALL, color="#101010")
        centers.append((x, x + bw))
        if i > 0:
            ax.annotate("", xy=(x - 0.02, y), xytext=(centers[i - 1][1] + 0.02, y),
                        arrowprops=dict(arrowstyle="-|>", lw=LW_MAIN, color="#555"))

    # "once per (re)build" vs "every frame" bands.
    build_end = centers[3][1]
    ax.annotate("", xy=(build_end, 2.55), xytext=(x0, 2.55),
                arrowprops=dict(arrowstyle="-", lw=LW_MAIN, color="#1565c0"))
    ax.text((x0 + build_end) / 2, 2.72, "once per cell (re)build  ·  O(axes) FreeType loads",
            ha="center", fontsize=FS_SMALL, color="#1565c0")
    ax.annotate("", xy=(centers[-1][1], 2.55), xytext=(build_end + 0.1, 2.55),
                arrowprops=dict(arrowstyle="-", lw=LW_MAIN, color="#2e7d32"))
    ax.text((build_end + centers[-1][1]) / 2 + 0.1, 2.72,
            "every frame  ·  axis drag / zoom = uniform update", ha="center",
            fontsize=FS_SMALL, color="#2e7d32")

    # uniforms feeding reconstruct
    rx = x0 + 4 * (bw + gap) + bw / 2
    ax.text(rx, 0.55, "term weights (uniforms):\nfrac_i  ·  frac_i·frac_j",
            ha="center", va="top", fontsize=FS_SMALL, color="#2e7d32")
    ax.annotate("", xy=(rx, y - 0.58), xytext=(rx, 0.78),
                arrowprops=dict(arrowstyle="-|>", lw=LW_MAIN, color="#2e7d32"))

    ax.set_title("Variation-morphing render pipeline", fontsize=FS_TITLE, pad=2)
    save(fig, outdir, "fig_pipeline")
    plt.close(fig)


def fig_bilinear_sheet(plt, outdir):
    """The reconstruction is a curved bilinear sheet through four corner masters.

    The four corner masters (base, i, j, i+j) are *not* coplanar when there is
    coupling, so no flat facet can hold them. The true reconstruction P(f) rides the
    bilinear (saddle) sheet B(s,t)=s*d_i + t*d_j + s*t*d_ij pinned at the four masters.
    We draw the flat order-1 facet (what you'd get with zero coupling) underneath and
    the curved sheet bowing up off it to the lifted i+j master; P(f) sits on the sheet,
    a height f_i f_j * d_ij above its in-plane order-1 foot. This shows why P lies on
    neither the (base,i,j) triangle nor the (i,j,i+j) triangle -- it is on the curve
    that only touches each flat triangle along a shared edge.
    """
    import numpy as np
    from mpl_toolkits.mplot3d.art3d import Poly3DCollection

    fig = plt.figure(figsize=(7.0, 6.0))
    ax = fig.add_subplot(111, projection="3d")
    ax.view_init(elev=22, azim=-58)
    ax.set_axis_off()

    C_O1 = "#111111"    # order-1 step (in the plane)
    C_Q = "#1d4ed8"     # query point / coupling height (blue, as in the sibling fig)
    C_M = "#333333"     # masters
    C_PL = "#8ea0c8"    # flat order-1 facet
    C_SH = "#8a97b5"    # sheet rulings

    base = np.array([0., 0., 0.])
    u = np.array([1.75, 0.25, 0.50])    # d_i (in plane)
    w = np.array([0.35, 1.65, 0.45])    # d_j (in plane)
    nrm = np.cross(u, w); nrm = nrm / np.linalg.norm(nrm)
    twist = nrm * 1.35                  # d_ij: off-plane coupling

    M00, M10, M01 = base, base + u, base + w
    F11 = base + u + w                  # flat (additive) corner, on the plane
    M11 = F11 + twist                   # true i+j master, lifted off the plane

    # Bilinear sheet B(s,t) = s*u + t*w + s*t*twist (== flat facet + s*t*twist).
    N = 24
    s = np.linspace(0, 1, N)
    S, T = np.meshgrid(s, s)
    X = S * u[0] + T * w[0] + S * T * twist[0]
    Y = S * u[1] + T * w[1] + S * T * twist[1]
    Z = S * u[2] + T * w[2] + S * T * twist[2]

    # Flat order-1 facet (zero-coupling reference): the parallelogram through the
    # three in-plane masters and the additive corner F11.
    ax.add_collection3d(Poly3DCollection([[M00, M10, F11, M01]], alpha=0.16,
                                         facecolor=C_PL, edgecolor=C_PL,
                                         linewidths=LW_HAIR))

    # The curved sheet: faint translucent surface + a sparse ruling wireframe so the
    # saddle shape reads without hiding the masters behind it.
    ax.plot_surface(X, Y, Z, color="#c4cee0", alpha=0.30, linewidth=0,
                    antialiased=True, shade=False, zorder=2)
    ax.plot_wireframe(X, Y, Z, rcount=7, ccount=7, color=C_SH,
                      linewidth=LW_HAIR, zorder=3)

    # The coupling gap F11 -> M11 (grey, geometry -- same convention as the sibling).
    ax.plot(*zip(F11, M11), color="#9a9a9a", lw=LW_MAIN, ls=(0, (2, 2)), zorder=5)

    for pt in (M00, M10, M01, M11):
        ax.scatter(*pt, s=42, color=C_M, depthshade=False, zorder=6)
    ax.scatter(*F11, s=30, facecolor="white", edgecolor="#9a9a9a",
               linewidths=LW_MAIN, depthshade=False, zorder=6)

    # A query point sitting ON the sheet, with its vertical drop to the flat facet:
    # that blue segment IS the coupling height f_i f_j * d_ij at this (f_i, f_j).
    fi, fj = 0.60, 0.66
    G = fi * u + fj * w                 # in-plane order-1 foot (on the flat facet)
    P = G + (fi * fj) * twist           # true P(f), on the curved sheet
    # Order-1 step: base -> G, staying in the flat facet (same convention as the
    # sibling figure). Then the blue coupling height G -> P lifts onto the sheet.
    ax.quiver(base[0], base[1], base[2],
              G[0] - base[0], G[1] - base[1], G[2] - base[2],
              color=C_O1, lw=LW_MAIN, arrow_length_ratio=0.10, zorder=7)
    ax.plot(*zip(G, P), color=C_Q, lw=LW_MAIN, ls=(0, (2, 2)), zorder=7)
    ax.scatter(*G, s=44, facecolor="white", edgecolor="#111111",
               linewidths=LW_MAIN, depthshade=False, zorder=8)
    ax.scatter(*P, s=72, color=C_Q, depthshade=False, zorder=9)

    # Corner masters that already sit at the drawing's edges keep in-scene labels; the
    # descriptive labels that would otherwise land on the sheet are pushed into the
    # margins with leader lines further below (once the projection is fixed).
    ax.text(base[0] - 0.05, base[1], base[2] - 0.16, "base", color=C_M,
            fontsize=FS_LABEL, ha="right")
    ax.text(M10[0] + 0.06, M10[1], M10[2], "master $i$", color=C_M, fontsize=FS_LABEL)
    ax.text(M01[0] - 0.05, M01[1], M01[2], "master $j$", color=C_M,
            fontsize=FS_LABEL, ha="right")
    ax.text(M11[0], M11[1], M11[2] + 0.10, "master $i{+}j$\n(off the plane)",
            color=C_M, fontsize=FS_LABEL, ha="center")
    ax.text(F11[0] + 0.05, F11[1], F11[2] - 0.05, "$i{+}j$ if additive\n(on the plane)",
            color="#9a9a9a", fontsize=FS_LABEL, ha="left", va="top")

    ax.text2D(0.5, 0.955,
              "Knot-lattice cell \u2014 the reconstruction is a curved bilinear sheet,\n"
              "flat only when the coupling is zero",
              transform=ax.transAxes, ha="center", fontsize=FS_TITLE, color="#222222")
    ax.text2D(0.02, 0.11, "flat facet =\norder-1 (no coupling)",
              transform=ax.transAxes, fontsize=FS_SMALL, color="#5f6f9c")
    ax.text2D(0.5, 0.03,
              r"$P(f)=\mathrm{base}+f_i\Delta_i+f_j\Delta_j+f_i f_j\Delta_{ij}$"
              r"  (bilinear in $f_i,f_j$)",
              transform=ax.transAxes, ha="center", fontsize=FS_LABEL, color="#111111")

    pts = np.array([M00, M10, M01, F11, M11, P])
    mn, mx = pts.min(0) - 0.25, pts.max(0) + 0.25
    ax.set_xlim(mn[0], mx[0]); ax.set_ylim(mn[1], mx[1]); ax.set_zlim(mn[2], mx[2])
    ax.set_box_aspect((mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]))

    # Labels that would sit on the sheet: place them in the margins (axes fraction)
    # and draw a thin leader back to the projected 3D anchor. Done after the limits
    # and box aspect are set so the projection matrix is final.
    from mpl_toolkits.mplot3d import proj3d
    def leader(anchor, text, xy_frac, color, fs, ha="left"):
        x2, y2, _ = proj3d.proj_transform(anchor[0], anchor[1], anchor[2],
                                          ax.get_proj())
        ax.annotate(text, xy=(x2, y2), xycoords="data",
                    xytext=xy_frac, textcoords="axes fraction",
                    color=color, fontsize=fs, ha=ha, va="center", zorder=10,
                    arrowprops=dict(arrowstyle="-", color=color,
                                    lw=LW_HAIR, alpha=0.8,
                                    shrinkA=2, shrinkB=2))
    leader(P, r"$P(f)$ on the sheet", (0.24, 0.70), C_Q, FS_LABEL, ha="left")
    leader((G + P) / 2, "coupling height\n$f_i f_j\\,\\Delta_{ij}$",
           (0.72, 0.36), C_Q, FS_SMALL, ha="left")
    leader(base + (G - base) * 0.5, "order-1 step\n(in the plane)",
           (0.38, 0.22), C_O1, FS_SMALL, ha="center")

    save(fig, outdir, "fig_bilinear_sheet", pad_inches=0.04)
    plt.close(fig)


def fig_order2_select(plt, outdir):
    """Order-2 pair selection: probe pairs only among the K strongest active axes.

    Active axes are ranked by their order-1 main-effect magnitude |delta_i| (the
    bars, downward). Coupling is probed only among the top K=4 (the highlighted
    region), giving at most C(4,2)=6 candidate pairs (the arcs, upward) instead of
    all C(N,2). Candidate pairs below the noise floor or that fail to pull the cell
    centre within tolerance are pruned (faint, dashed); the survivors are kept.
    """
    import numpy as np
    from itertools import combinations
    from matplotlib.patches import Arc

    fig, ax = plt.subplots(figsize=(7.6, 4.7))
    ax.axis("off")

    # Example active axes, sorted by order-1 main-effect magnitude (descending).
    axes = ["wght", "opsz", "wdth", "GRAD", "slnt", "XTRA", "YOPQ"]
    mag = [1.00, 0.83, 0.60, 0.39, 0.22, 0.13, 0.07]
    n, K = len(axes), 4
    bscale = 1.45

    # Greyscale scheme. Paired (top-K) bars are outlined in dark grey; the not-paired
    # axes past the cutoff are drawn as faint, dashed, struck-through outlines to read
    # as "cut from coupling". The tonal/linestyle gap alone carries the distinction.
    C_TOPE = "#333333"   # top-K bar outline (kept for pairing)
    C_TOPF = "#f2f2f2"   # top-K bar light fill
    C_CUT = "#c4c4c4"    # not-paired (cut) bars + labels
    C_KEEP, C_PRUNE = "#111111", "#bcbcbc"   # arcs: survivor / pruned

    arc_h = 0.6   # arc apex = span * arc_h / 2

    # Faint highlight band under the top-K axes + the K cutoff line.
    ax.add_patch(plt.Rectangle((-0.5, -bscale - 0.55), K, bscale + 0.55,
                               facecolor="#f4f4f4", edgecolor="none", zorder=0))
    ax.plot([K - 0.5, K - 0.5], [-bscale - 0.55, 1.05], color="#9a9a9a",
            lw=LW_HAIR, ls=(0, (4, 3)), zorder=1)
    # A small "cut" mark (scissors-style X) sitting on the cutoff at the baseline.
    cx = K - 0.5
    ax.plot([cx - 0.11, cx + 0.11], [0.12, -0.12], color="#8a8a8a", lw=LW_MAIN,
            zorder=5)
    ax.plot([cx - 0.11, cx + 0.11], [-0.12, 0.12], color="#8a8a8a", lw=LW_MAIN,
            zorder=5)
    ax.text(cx, 1.10, "cut", ha="center", va="bottom", fontsize=FS_SMALL,
            color="#666666")

    # Order-1 main-effect bars (downward) + axis labels.
    for i, (a, m) in enumerate(zip(axes, mag)):
        top = i < K
        h = m * bscale
        if top:
            ax.add_patch(plt.Rectangle((i - 0.22, -h), 0.44, h, facecolor=C_TOPF,
                                       edgecolor=C_TOPE, lw=LW_MAIN, zorder=3))
        else:
            # not paired: faint dashed outline + a diagonal strike = "cut"
            ax.add_patch(plt.Rectangle((i - 0.22, -h), 0.44, h, facecolor="none",
                                       edgecolor=C_CUT, lw=LW_HAIR,
                                       ls=(0, (3, 2)), zorder=3))
            ax.plot([i - 0.22, i + 0.22], [-h, 0.0], color=C_CUT, lw=LW_HAIR,
                    zorder=3)
        ax.plot(i, 0, "o", ms=4.5, color=(C_TOPE if top else C_CUT), zorder=4)
        ax.text(i, -h - 0.10, a, ha="center", va="top", fontsize=FS_SMALL,
                color=("#111111" if top else "#a2a2a2"))
    ax.annotate("", xy=(-0.85, -bscale), xytext=(-0.85, -0.02),
                arrowprops=dict(arrowstyle="->", color="#555555", lw=LW_MAIN))
    ax.text(-1.02, -bscale / 2, r"$|\Delta_i|$  (order-1)", rotation=90,
            ha="center", va="center", fontsize=FS_LABEL, color="#555555")

    # Group headers, kept clear of the bars and arcs.
    ax.text((K - 1) / 2.0, -bscale - 0.66,
            r"top $K=4$ strongest (largest $|\Delta_i|$)", ha="center", va="top",
            fontsize=FS_LABEL, color="#333333")
    ax.text(K + (n - K - 1) / 2.0, -0.95, "not paired\n(cut from coupling)",
            ha="center", va="top", fontsize=FS_LABEL, color="#9a9a9a")

    # Order-2 candidate pairs among the top-K, as arcs (upward). Mark the two
    # strongest as kept, the rest as pruned, to show the noise-floor / tol gate.
    kept = {(0, 1), (0, 2)}
    for (i, j) in combinations(range(K), 2):
        span = j - i
        keep = (i, j) in kept
        col = C_KEEP if keep else C_PRUNE
        ax.add_patch(Arc(((i + j) / 2.0, 0.0), width=span, height=span * arc_h,
                         theta1=0, theta2=180, edgecolor=col, lw=LW_MAIN,
                         ls=("-" if keep else (0, (3, 3))), zorder=2))
    ax.text((K - 1) / 2.0, (K - 1) * arc_h / 2 + 0.12,
            r"$C(K,2)\leq 6$ candidate pairs", ha="center", va="bottom",
            fontsize=FS_LABEL, color="#333333")

    # Legend (kept vs pruned).
    ax.plot([], [], color=C_KEEP, lw=LW_MAIN, label="kept (within tol)")
    ax.plot([], [], color=C_PRUNE, lw=LW_MAIN, ls=(0, (3, 3)),
            label="pruned (sub-noise / no gain)")
    ax.legend(loc="lower right", fontsize=FS_SMALL, frameon=False,
              bbox_to_anchor=(1.0, 0.80))

    ax.set_xlim(-1.35, n - 0.3)
    ax.set_ylim(-bscale - 0.95, 1.55)
    ax.set_title("Order-2 pair selection: probe coupling only among the "
                 "K=4 strongest active axes", fontsize=FS_TITLE, color="#222222", pad=12)
    save(fig, outdir, "fig_order2_select", pad_inches=0.04)
    plt.close(fig)


def _fig_cull_abstract(plt, outdir):
    """Fallback diagram (no font available): three abstract quadratics."""
    import numpy as np
    fig, ax = plt.subplots(figsize=(7.2, 4.6))
    ax.set_aspect("equal"); ax.axis("off")

    C_KEPT = "#111111"
    C_CULLED = "#888888"
    C_ANNOT = "#555555"

    for gx in range(0, 8):
        ax.plot([gx, gx], [0, 5], color="#ddd", lw=LW_HAIR, zorder=0)
    for gy in range(0, 6):
        ax.plot([0, 7], [gy, gy], color="#ddd", lw=LW_HAIR, zorder=0)

    yb0, yb1, K = 2.0, 3.0, 3.0
    ax.add_patch(plt.Rectangle((0, yb0), 7, yb1 - yb0, color="#e8e8e8", alpha=0.9, zorder=1))
    ax.text(7.05, (yb0 + yb1) / 2, "fragment row\n$[y_{b0}, y_{b1}]$", va="center",
            fontsize=FS_LABEL, color=C_ANNOT)
    ax.plot([K, K], [0, 5], color="#999999", lw=LW_MAIN, ls="--", zorder=2)
    ax.text(K + 0.05, 4.7, "pixel right edge K", color=C_ANNOT, fontsize=FS_LABEL)

    def quad(P0, P1, P2):
        t = np.linspace(0, 1, 60)
        x = (1 - t)**2 * P0[0] + 2 * (1 - t) * t * P1[0] + t**2 * P2[0]
        y = (1 - t)**2 * P0[1] + 2 * (1 - t) * t * P1[1] + t**2 * P2[1]
        return x, y

    def draw_curve(P0, P1, P2, color, culled, label):
        x, y = quad(P0, P1, P2)
        ax.plot(x, y, color=color, lw=LW_MAIN, zorder=4)
        xs = [P0[0], P1[0], P2[0]]; ys = [P0[1], P1[1], P2[1]]
        bb = plt.Rectangle((min(xs), min(ys)), max(xs) - min(xs), max(ys) - min(ys),
                           fill=False, lw=LW_HAIR, ls=":", edgecolor=color, zorder=3)
        ax.add_patch(bb)
        for P in (P0, P1, P2):
            ax.plot(P[0], P[1], "s", ms=5, color=color, zorder=5)
        tag = "CULLED (skip root solve)" if culled else "kept (root solve + integral)"
        ax.text((min(xs) + max(xs)) / 2, max(ys) + 0.12, label + "\n" + tag,
                ha="center", fontsize=FS_SMALL, color=color)

    draw_curve((1.2, 1.4), (2.3, 3.4), (3.4, 1.6), C_KEPT, False, "A")
    draw_curve((0.6, 3.6), (1.3, 4.7), (2.0, 3.7), C_CULLED, True, "B (bbox above row)")
    draw_curve((4.2, 1.6), (5.0, 3.2), (5.8, 1.7), C_CULLED, True, "C (min x ≥ K)")

    ax.set_xlim(-0.2, 8.6); ax.set_ylim(-0.2, 5.6)
    ax.set_title("Per-fragment convex-hull cull (exact; replaces Slug's band table)",
                 fontsize=FS_TITLE, color="#222222")
    save(fig, outdir, "fig_convex_hull_cull")
    plt.close(fig)


def fig_convex_hull_cull(plt, outdir, fontpath="fonts/RobotoFlex.ttf"):
    """Per-fragment convex-hull cull, drawn on a real glyph's quadratic Beziers.

    A horizontal fragment casts a +x ray along its pixel row. Each curve is kept
    only if its control-point box (a cheap convex-hull proxy) meets that row; the
    rest are skipped before any root solving. Drawn over an actual 'a' outline so
    the cull reads typographically. Falls back to an abstract diagram if fontTools
    or the font is unavailable.
    """
    import numpy as np
    try:
        segs, _ = glyph_segments(fontpath, "a", dict(wght=700, wdth=100, opsz=40))
        if not segs:
            raise ValueError("no segments")
    except Exception as ex:   # noqa: BLE001
        print(f"fig_convex_hull_cull: glyph extraction failed ({ex}); abstract diagram")
        return _fig_cull_abstract(plt, outdir)

    C_KEPT, C_CULL, C_ANNOT, C_HL = "#111111", "#c2c2c2", "#555555", "#2563eb"

    fig, ax = plt.subplots(figsize=(7.8, 5.2))
    ax.set_aspect("equal"); ax.axis("off")

    # Fit the glyph (font units) into a pixel-grid rectangle, equal aspect.
    pts = [p for s in segs for p in s[1:]]
    bx0, by0 = min(p[0] for p in pts), min(p[1] for p in pts)
    bx1, by1 = max(p[0] for p in pts), max(p[1] for p in pts)
    # Fit into a grid whose first drawn cell is column/row 1, so the glyph seats
    # snugly with no empty outer column/row of boxes. A slightly finer grid (more
    # cells) leaves clear room between the fragment pixel and the first kept sample.
    tx0, ty0, tx1, ty1 = 3.0, 1.0, 9.0, 7.0
    sc = min((tx1 - tx0) / (bx1 - bx0), (ty1 - ty0) / (by1 - by0))
    ox = tx0 + ((tx1 - tx0) - sc * (bx1 - bx0)) / 2 - sc * bx0
    oy = ty0 + ((ty1 - ty0) - sc * (by1 - by0)) / 2 - sc * by0
    def T(p):
        return (ox + sc * p[0], oy + sc * p[1])

    gx0, gy0 = T((bx0, by0)); gx1, gy1 = T((bx1, by1))
    gxmax = int(np.ceil(gx1))
    gymax = int(np.ceil(gy1))

    # Pixel grid (starts at 1,1 -- first column/row of boxes trimmed). Drawn ABOVE
    # the row band (below) so the light-blue band never hides the grid lines.
    for gx in range(1, gxmax + 1):
        ax.plot([gx, gx], [1, gymax], color="#e3e3e3", lw=LW_HAIR, zorder=1)
    for gy in range(1, gymax + 1):
        ax.plot([1, gxmax], [gy, gy], color="#e3e3e3", lw=LW_HAIR, zorder=1)

    # Fragment row band (one pixel tall) low through the bowl, so the row cleanly
    # crosses the near-vertical walls/stem (kept) while the arch above and the bowl
    # bottom below sit clearly off the row (culled).
    yb0 = int(round(gy0 + 0.34 * (gy1 - gy0)))
    yb1 = yb0 + 1
    ax.add_patch(plt.Rectangle((1, yb0), gxmax - 1, 1, color="#eaf0fb", zorder=0))

    def sample(kind, P):
        if kind == "l":
            return [P[0][0], P[1][0]], [P[0][1], P[1][1]]
        t = np.linspace(0, 1, 24)
        x = (1 - t)**2 * P[0][0] + 2 * (1 - t) * t * P[1][0] + t**2 * P[2][0]
        y = (1 - t)**2 * P[0][1] + 2 * (1 - t) * t * P[1][1] + t**2 * P[2][1]
        return x, y

    tsegs = []
    for s in segs:
        kind = s[0]; P = [T(p) for p in s[1:]]
        xs = [p[0] for p in P]; ys = [p[1] for p in P]
        bb = (min(xs), min(ys), max(xs), max(ys))
        kept = not (bb[3] < yb0 or bb[1] > yb1)   # control-box meets the row band
        tsegs.append((kind, P, bb, kept))

    # Culled curves first (under), then kept on top.
    for kind, P, bb, kept in tsegs:
        if not kept:
            x, y = sample(kind, P); ax.plot(x, y, color=C_CULL, lw=LW_MAIN, zorder=3)
    for kind, P, bb, kept in tsegs:
        if kept:
            x, y = sample(kind, P); ax.plot(x, y, color=C_KEPT, lw=LW_MAIN, zorder=4)

    def highlight(P, bb, color, tag, label_xy, va):
        x0, y0, x1, y1 = bb
        ax.add_patch(plt.Rectangle((x0, y0), x1 - x0, y1 - y0, fill=False, lw=LW_MAIN,
                                   ls=(0, (2, 2)), edgecolor=color, zorder=5))
        ax.plot([P[0][0], P[1][0], P[2][0]], [P[0][1], P[1][1], P[2][1]],
                color=color, lw=LW_HAIR, ls=":", alpha=0.8, zorder=5)
        ax.plot(P[1][0], P[1][1], "o", ms=6, mfc="white", mec=color, mew=LW_MAIN, zorder=6)
        for k in (0, 2):
            ax.plot(P[k][0], P[k][1], "s", ms=6, color=color, zorder=6)
        lx, ly = label_xy
        ax.text(lx, ly, tag, ha="center", va=va, fontsize=FS_SMALL, color=color)

    kept_q = [(P, bb) for kind, P, bb, kept in tsegs if kept and kind == "q"]
    cull_q = [(P, bb) for kind, P, bb, kept in tsegs if not kept and kind == "q"]
    if kept_q:
        # the kept quad that spans the band most (clearest "crosses the row"); the
        # label sits in the bottom margin with an arrow up to the box, keeping the
        # top of the figure tight.
        P, bb = max(kept_q, key=lambda z: z[1][3] - z[1][1])
        bx = (bb[0] + bb[2]) / 2
        ax.annotate("", xy=(bx, bb[1]), xytext=(bx, 0.72),
                    arrowprops=dict(arrowstyle="->", color=C_HL, lw=LW_MAIN, alpha=0.85),
                    zorder=5)
        highlight(P, bb, C_HL, "kept: control box meets\nthe row \u2192 root-solve",
                  (bx, 0.52), "top")
    if cull_q:
        # a quad from the arch, clearly above the band.
        P, bb = max([z for z in cull_q if z[1][1] > yb1] or cull_q, key=lambda z: z[1][3])
        highlight(P, bb, "#8a8a8a", "culled: box off the row\n\u2192 skipped",
                  ((bb[0] + bb[2]) / 2, bb[3] + 0.16), "bottom")

    # The fragment and its +x ray along the row.
    frag = max(1, int(np.floor(gx0)) - 2)
    ax.add_patch(plt.Rectangle((frag, yb0), 1, 1, fill=False, lw=LW_MAIN,
                               edgecolor=C_HL, zorder=7))
    ax.text(frag - 0.12, yb0 + 0.5, "fragment", ha="right", va="center",
            fontsize=FS_LABEL, color=C_HL)
    ymid = (yb0 + yb1) / 2.0
    ax.annotate("", xy=(gxmax - 0.15, ymid), xytext=(frag + 1, ymid),
                arrowprops=dict(arrowstyle="->", color=C_HL, lw=LW_MAIN), zorder=7)
    ax.text(gxmax - 0.2, ymid + 0.16, "+x ray", ha="right", va="bottom",
            fontsize=FS_SMALL, color=C_HL)
    ax.text(gxmax + 0.12, ymid, "fragment\nrow band", va="center",
            fontsize=FS_LABEL, color=C_ANNOT)

    ax.set_xlim(-1.1, gxmax + 1.9); ax.set_ylim(-0.15, gymax + 1.05)
    ax.set_title("Per-fragment convex-hull cull on a glyph outline "
                 "(exact; replaces Slug's band table)",
                 fontsize=FS_TITLE, color="#222222", pad=16)
    save(fig, outdir, "fig_convex_hull_cull")
    plt.close(fig)


def fig_quality(plt, outdir, binpath):
    """Render our analytic coverage vs FreeType AA from morph_probe --quality dump.

    File format (see research/morph_probe.cpp dumpQuality): int32 w, int32 h, then
    w*h float32 (our exact-curve coverage), then w*h float32 (FreeType AA).
    """
    import struct
    import numpy as np
    if not os.path.exists(binpath):
        print(f"skip fig_quality: {binpath} not found "
              f"(run: morph_probe --quality fonts/RobotoFlex.ttf a 160 {binpath})")
        return
    with open(binpath, "rb") as fh:
        w, h = struct.unpack("<ii", fh.read(8))
        n = w * h
        ours = np.frombuffer(fh.read(4 * n), dtype="<f4").reshape(h, w)
        ft = np.frombuffer(fh.read(4 * n), dtype="<f4").reshape(h, w)
    diff = np.abs(ours.astype(np.float64) - ft.astype(np.float64))
    maxd, meand = float(diff.max()), float(diff.mean())

    fig, ax = plt.subplots(1, 3, figsize=(12, 4.4))
    ax[0].imshow(ours, cmap="gray_r", vmin=0, vmax=1, interpolation="nearest")
    ax[0].set_title("Our analytic coverage\n(exact-area, on GPU)", fontsize=FS_LABEL)
    ax[1].imshow(ft, cmap="gray_r", vmin=0, vmax=1, interpolation="nearest")
    ax[1].set_title("FreeType AA raster\n(authoritative reference)", fontsize=FS_LABEL)
    im = ax[2].imshow(diff, cmap="inferno", vmin=0, vmax=max(maxd, 1e-3),
                      interpolation="nearest")
    ax[2].set_title(f"|difference|\nmax {maxd:.3f}  ·  mean {meand:.5f}", fontsize=FS_LABEL)
    for a in ax:
        a.set_xticks([]); a.set_yticks([])
    fig.colorbar(im, ax=ax[2], fraction=0.046, pad=0.04)
    fig.suptitle("Coverage quality vs FreeType (same outline, non-zero winding)",
                 fontsize=FS_TITLE)
    fig.tight_layout(rect=(0, 0, 1, 0.95))
    save(fig, outdir, "fig_quality")
    plt.close(fig)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--outdir", default="paper/figures")
    ap.add_argument("--font", default="fonts/RobotoFlex.ttf",
                    help="variable font for the glyph-based cull figure")
    ap.add_argument("--quality-bin", default="paper/figures/quality.bin",
                    help="coverage dump from morph_probe --quality (optional)")
    args = ap.parse_args()
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        sys.exit("matplotlib is required: pip install matplotlib")

    # Light, classy defaults that sit well next to the paper's Latin Modern body
    # text: serif labels, Computer-Modern math, and the unified LW_HAIR/LW_MAIN
    # stroke scheme (anchored to the paper's ~0.8 pt rules). Individual figures use
    # only the two named weights on top of these defaults.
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

    fig_pipeline(plt, args.outdir)
    fig_bilinear_sheet(plt, args.outdir)
    fig_order2_select(plt, args.outdir)
    fig_convex_hull_cull(plt, args.outdir, args.font)
    fig_quality(plt, args.outdir, args.quality_bin)
    print("done.")


if __name__ == "__main__":
    main()
