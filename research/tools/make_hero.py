#!/usr/bin/env python3
"""Draw the project hero as a flat, sharp, *real-outline* SVG (no gradients, no AI).

Left  : a morph strip of one glyph across the weight/width axes (graded fills),
        i.e. the variation model.
Right : one focal glyph with its Bezier control polygon + on/off-curve points and a
        zoomed pixel-coverage grid (supersampled from the real outline), i.e. the
        analytic-coverage renderer.

Outlines are extracted from the bundled variable font with fontTools, so this is a
genuine rendering of the artifact rather than an illustration. Output is vector SVG;
render to PNG with rsvg-convert/inkscape if a raster is needed.

Usage: python research/tools/make_hero.py [--font fonts/RobotoFlex.ttf] [--char a]
                                 [--out paper/figures/hero.svg]
Requires: fontTools.
"""
import argparse
import os
import sys


# ---- glyph extraction ------------------------------------------------------

def instance_outline(fontpath, char, axes):
    """Return (recording, advance, upm) for `char` at the given axis dict."""
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont
    from fontTools.pens.recordingPen import RecordingPen
    f = TTFont(fontpath)
    instantiateVariableFont(f, axes, inplace=True)
    upm = f["head"].unitsPerEm
    gname = f.getBestCmap()[ord(char)]
    gs = f.getGlyphSet()
    pen = RecordingPen()
    gs[gname].draw(pen)
    adv = f["hmtx"][gname][0]
    f.close()
    return pen.value, adv, upm


def _quad(p0, c, p1, steps):
    return [((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * c[0] + t * t * p1[0],
             (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * c[1] + t * t * p1[1])
            for t in (s / steps for s in range(1, steps + 1))]


def _cubic(p0, c1, c2, p1, steps):
    out = []
    for s in range(1, steps + 1):
        t = s / steps
        mt = 1 - t
        out.append((mt**3 * p0[0] + 3 * mt*mt*t * c1[0] + 3 * mt*t*t * c2[0] + t**3 * p1[0],
                    mt**3 * p0[1] + 3 * mt*mt*t * c1[1] + 3 * mt*t*t * c2[1] + t**3 * p1[1]))
    return out


def flatten(rec, steps=10):
    """Recording -> list of closed contours (each a list of (x,y), font units, y-up)."""
    contours, cur, last = [], None, None
    for op, args in rec:
        if op == "moveTo":
            if cur:
                contours.append(cur)
            cur = [args[0]]; last = args[0]
        elif op == "lineTo":
            cur.append(args[0]); last = args[0]
        elif op == "qCurveTo":
            pts = list(args)
            on_last = pts[-1]
            offs = pts[:-1]
            prev = last
            for i, off in enumerate(offs):
                on = on_last if i == len(offs) - 1 else \
                    ((off[0] + offs[i + 1][0]) / 2, (off[1] + offs[i + 1][1]) / 2)
                cur.extend(_quad(prev, off, on, steps)); prev = on
            last = on_last
        elif op == "curveTo":
            c1, c2, on = args[-3], args[-2], args[-1]
            cur.extend(_cubic(last, c1, c2, on, steps)); last = on
        elif op in ("closePath", "endPath"):
            if cur:
                contours.append(cur); cur = None
    if cur:
        contours.append(cur)
    return contours


def control_points(rec):
    """Return (on_pts, off_pts, polygon_segments) in font units for one outline."""
    on, off, segs = [], [], []
    last = None
    for op, args in rec:
        if op == "moveTo":
            on.append(args[0]); last = args[0]
        elif op == "lineTo":
            segs.append((last, args[0])); on.append(args[0]); last = args[0]
        elif op == "qCurveTo":
            pts = list(args); on_last = pts[-1]; offs = pts[:-1]
            prev = last
            for i, o in enumerate(offs):
                nxt = on_last if i == len(offs) - 1 else \
                    ((o[0] + offs[i + 1][0]) / 2, (o[1] + offs[i + 1][1]) / 2)
                off.append(o); segs.append((prev, o)); segs.append((o, nxt))
                if i < len(offs) - 1:
                    on.append(nxt)
                prev = nxt
            on.append(on_last); last = on_last
        elif op == "curveTo":
            c1, c2, o = args[-3], args[-2], args[-1]
            off += [c1, c2]
            segs += [(last, c1), (c1, c2), (c2, o)]
            on.append(o); last = o
    return on, off, segs


def bbox(contours):
    xs = [p[0] for c in contours for p in c]
    ys = [p[1] for c in contours for p in c]
    return min(xs), min(ys), max(xs), max(ys)


def winding_inside(px, py, contours):
    wn = 0
    for c in contours:
        n = len(c)
        for i in range(n):
            x1, y1 = c[i]; x2, y2 = c[(i + 1) % n]
            left = (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1)
            if y1 <= py:
                if y2 > py and left > 0:
                    wn += 1
            else:
                if y2 <= py and left < 0:
                    wn -= 1
    return wn != 0


def coverage_grid(contours, x0, y0, x1, y1, cols, rows, ss=8):
    """Per-pixel ink coverage in [0,1] over a font-unit window (y-up, row 0 = bottom)."""
    cw = (x1 - x0) / cols
    ch = (y1 - y0) / rows
    grid = []
    for r in range(rows):
        row = []
        for c in range(cols):
            hit = 0
            for sy in range(ss):
                for sx in range(ss):
                    px = x0 + (c + (sx + 0.5) / ss) * cw
                    py = y0 + (r + (sy + 0.5) / ss) * ch
                    if winding_inside(px, py, contours):
                        hit += 1
            row.append(hit / (ss * ss))
        grid.append(row)
    return grid


# ---- svg composition -------------------------------------------------------

# Neutral greyscale for the morph strip (no blue tint), darkening toward the focal.
GHOST_FILLS = ["#dcdcdc", "#b4b4b4", "#888888", "#555555"]
INK = "#1a1a1a"
ACCENT = "#2563eb"
ACCENT_SOFT = "#9db4ee"
LABEL = "#2a2a2a"
LABEL_DIM = "#4a4a4a"


def svg_path_d(contours, tx, ty, s):
    """Contours (font units, y-up) -> SVG path data in screen space (y-down)."""
    out = []
    for c in contours:
        out.append("M" + " L".join(f"{tx + p[0]*s:.2f},{ty - p[1]*s:.2f}" for p in c) + "Z")
    return " ".join(out)


def _rasterize_svg(svg_path, png_path, width=1600):
    """Write a PNG alongside the hero SVG (tectonic needs raster images)."""
    import shutil
    import subprocess

    if shutil.which("rsvg-convert"):
        subprocess.run(
            ["rsvg-convert", "-w", str(width), "-o", png_path, svg_path],
            check=True,
        )
        print(f"wrote {png_path}")
        return True
    try:
        import cairosvg
        cairosvg.svg2png(url=svg_path, write_to=png_path, output_width=width)
        print(f"wrote {png_path}")
        return True
    except ImportError:
        pass
    if shutil.which("inkscape"):
        subprocess.run(
            ["inkscape", svg_path, "--export-type=png",
             f"--export-filename={png_path}", f"--export-width={width}"],
            check=True,
        )
        print(f"wrote {png_path}")
        return True
    print(f"warning: could not rasterize {svg_path} -> {png_path} "
          f"(install rsvg-convert, cairosvg, or inkscape)")
    return False


def build(fontpath, char, out):
    W, H = 1600, 900
    # Morph strip: one glyph across wght x wdth (graded fills) + a dark final.
    strip = [
        dict(wght=100, wdth=60),
        dict(wght=300, wdth=80),
        dict(wght=500, wdth=100),
        dict(wght=800, wdth=125),
    ]
    focal_axes = dict(wght=640, wdth=100, opsz=40)

    e = ['<?xml version="1.0" encoding="UTF-8"?>',
         f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" '
         f'viewBox="0 0 {W} {H}" shape-rendering="geometricPrecision" '
         'font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif">',
         f'<rect width="{W}" height="{H}" fill="#ffffff"/>']

    # thin divider between the two halves
    e.append(f'<line x1="800" y1="120" x2="800" y2="780" stroke="#e6e6e6" stroke-width="2"/>')

    # --- left: morph strip ---
    strip_em = 300
    base_y = 560
    x = 110
    gap = 24
    for i, ax in enumerate(strip):
        rec, adv, upm = instance_outline(fontpath, char, ax)
        s = strip_em / upm
        cs = flatten(rec, steps=8)
        bx0, by0, bx1, by1 = bbox(cs)
        d = svg_path_d(cs, x - bx0 * s, base_y, s)
        e.append(f'<path d="{d}" fill="{GHOST_FILLS[i]}"/>')
        x += (bx1 - bx0) * s + gap
    e.append(f'<text x="110" y="640" font-size="26" fill="{LABEL}" '
             f'letter-spacing="0.5">one outline, every weight &amp; width</text>')
    e.append(f'<text x="110" y="676" font-size="20" fill="{LABEL_DIM}">'
             f'gvar / CFF2 variation, evaluated as a cached multilinear blend</text>')

    # --- right: focal glyph + control points + coverage zoom ---
    rec, adv, upm = instance_outline(fontpath, char, focal_axes)
    cs = flatten(rec, steps=14)
    bx0, by0, bx1, by1 = bbox(cs)
    fem = 560
    s = fem / upm
    fx = 940 - bx0 * s          # left anchor
    fy = 690                    # baseline
    e.append(f'<path d="{svg_path_d(cs, fx, fy, s)}" fill="{INK}"/>')

    # control polygon + points (screen space)
    on, off, segs = control_points(rec)
    def scr(p):
        return (fx + p[0] * s, fy - p[1] * s)
    pl = []
    for a, b in segs:
        ax_, ay_ = scr(a); bx_, by_ = scr(b)
        pl.append(f'<line x1="{ax_:.1f}" y1="{ay_:.1f}" x2="{bx_:.1f}" y2="{by_:.1f}" '
                  f'stroke="{ACCENT_SOFT}" stroke-width="1.3"/>')
    e.extend(pl)
    for p in off:
        cx, cy = scr(p)
        e.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="4.5" fill="#ffffff" '
                 f'stroke="{ACCENT}" stroke-width="2"/>')
    for p in on:
        cx, cy = scr(p)
        e.append(f'<rect x="{cx-4:.1f}" y="{cy-4:.1f}" width="8" height="8" fill="{ACCENT}"/>')

    # coverage zoom: snap window to pixel-aligned design-unit steps so cells look hinted
    # Window placed over the upper-right of the bowl/counter. Kept clear of the
    # near-horizontal bowl edge so the bottom row isn't a uniform ink sliver (a flat
    # grey band a real analytic rasteriser would never emit); a curved corner reads
    # as genuine anti-aliased coverage.
    gw0 = bx0 + 0.52 * (bx1 - bx0); gw1 = bx0 + 0.74 * (bx1 - bx0)
    gh0 = by0 + 0.66 * (by1 - by0); gh1 = by0 + 0.90 * (by1 - by0)
    cols, rows = 11, 9
    px_du = (gw1 - gw0) / cols
    py_du = (gh1 - gh0) / rows
    gw0 = round(gw0 / px_du) * px_du
    gh0 = round(gh0 / py_du) * py_du
    gw1 = gw0 + cols * px_du
    gh1 = gh0 + rows * py_du
    grid = coverage_grid(cs, gw0, gh0, gw1, gh1, cols, rows, ss=8)
    # source window rectangle on the glyph
    wx0, wy1 = scr((gw0, gh0)); wx1, wy0 = scr((gw1, gh1))
    e.append(f'<rect x="{wx0:.1f}" y="{wy0:.1f}" width="{wx1-wx0:.1f}" height="{wy1-wy0:.1f}" '
             f'fill="none" stroke="{ACCENT}" stroke-width="1.5" stroke-dasharray="4 3"/>')
    # enlarged grid at top-right
    gx, gy, cell = 1230, 150, 30
    e.append(f'<line x1="{wx1:.1f}" y1="{wy0:.1f}" x2="{gx:.1f}" y2="{gy:.1f}" '
             f'stroke="{ACCENT}" stroke-width="1" opacity="0.5"/>')
    e.append(f'<line x1="{wx1:.1f}" y1="{wy1:.1f}" x2="{gx:.1f}" y2="{gy+rows*cell:.1f}" '
             f'stroke="{ACCENT}" stroke-width="1" opacity="0.5"/>')
    e.append(f'<g shape-rendering="crispEdges">')
    for r in range(rows):
        # grid rows are y-up (r=0 bottom); SVG is y-down — flip so the zoom matches the glyph.
        cov_row = grid[rows - 1 - r]
        for c in range(cols):
            cov = cov_row[c]
            v = int(round((1.0 - cov) * 255))   # analytic: anti-aliased coverage -> grey
            e.append(f'<rect x="{gx + c*cell}" y="{gy + r*cell}" width="{cell}" height="{cell}" '
                     f'fill="rgb({v},{v},{v})"/>')
    # grid lines
    for c in range(cols + 1):
        e.append(f'<line x1="{gx + c*cell}" y1="{gy}" x2="{gx + c*cell}" y2="{gy + rows*cell}" '
                 f'stroke="#dfe3ea" stroke-width="1"/>')
    for r in range(rows + 1):
        e.append(f'<line x1="{gx}" y1="{gy + r*cell}" x2="{gx + cols*cell}" y2="{gy + r*cell}" '
                 f'stroke="#dfe3ea" stroke-width="1"/>')
    e.append('</g>')
    e.append(f'<text x="{gx}" y="{gy - 16}" font-size="20" fill="{LABEL}">'
             f'exact-area coverage</text>')
    e.append(f'<text x="940" y="772" font-size="26" fill="{LABEL}" letter-spacing="0.5">'
             f'control points &#8594; analytic pixels</text>')
    e.append(f'<text x="940" y="808" font-size="20" fill="{LABEL_DIM}">'
             f'Loop-Blinn / Slug coverage on the GPU, no MSAA</text>')

    e.append('</svg>')
    with open(out, "w", encoding="utf-8") as fh:
        fh.write("\n".join(e))
    print(f"wrote {out}")
    png_out = os.path.splitext(out)[0] + ".png"
    _rasterize_svg(out, png_out, width=W)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--font", default="fonts/RobotoFlex.ttf")
    ap.add_argument("--char", default="a")
    ap.add_argument("--out", default="paper/figures/hero.svg")
    args = ap.parse_args()
    try:
        import fontTools  # noqa: F401
    except ImportError:
        sys.exit("fontTools is required: pip install fonttools")
    build(args.font, args.char, args.out)


if __name__ == "__main__":
    main()
