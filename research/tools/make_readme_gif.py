#!/usr/bin/env python3
"""Animated README hero: morphing 'VarFont' text (infinite loop).

Preferred path (smooth morph + kerning via the real ImVarFont renderer):

    # In ImVarFont (with tests enabled):
    cmake -B build -DIMVARFONT_TESTS=ON && cmake --build build
    ./build/example/ImVarFontExample --test imvarfont/readme_hero

    # Stitch frames → GIF (VarFont repo root):
    python research/tools/make_readme_gif.py --from-frames ../ImVarFont/docs/figures/readme_hero_frames

Fallback (Pillow + fontTools, no kerning — choppier):

    python research/tools/make_readme_gif.py
    python -m pip install Pillow fonttools

Requires: Pillow.  Fallback also needs fontTools.
"""
import argparse
import glob
import io
import math
import os
import subprocess
import sys

_FONT_CACHE = {}
WHITE = (255, 255, 255)
BLACK = (0, 0, 0)


def _axis_ranges_fvar(fontpath):
    from fontTools.ttLib import TTFont
    f = TTFont(fontpath)
    axes = []
    for axis in f["fvar"].axes:
        tag = axis.axisTag.strip()
        axes.append((
            tag,
            float(axis.minValue),
            float(axis.defaultValue),
            float(axis.maxValue),
        ))
    f.close()
    return axes


def _axis_values(fi, n, wdef, wmin, wmax, ddef, dmin, dmax):
    # One full period; GIF loops frame n-1 → 0 (no ping-pong out-and-back).
    t = 2.0 * math.pi * fi / n
    wght = wdef + 0.34 * (wmax - wdef) * math.cos(t)
    wdth = ddef + 0.26 * (dmax - ddef) * math.sin(t + 0.55)
    return (
        max(wmin, min(wmax, wght)),
        max(dmin, min(dmax, wdth)),
    )


def _ink_bbox(im, threshold=248):
    g = im.convert("L")
    mask = g.point(lambda p: 255 if p < threshold else 0, mode="1")
    return mask.getbbox() or (0, 0, im.width, im.height)


def _flatten_bg(im, threshold=250):
    """Force near-white / light-grey chrome to pure white before cropping."""
    from PIL import Image
    g = im.convert("L")
    rgb = im.convert("RGB")
    out = Image.new("RGB", rgb.size, WHITE)
    px_g = g.load()
    px_in = rgb.load()
    px_out = out.load()
    w, h = rgb.size
    for y in range(h):
        for x in range(w):
            if px_g[x, y] < threshold:
                px_out[x, y] = px_in[x, y]
    return out


def _compose_frames(loose, pad):
    """Crop each frame to ink; paste every crop at the same (pad, pad)."""
    from PIL import Image

    crops = []
    for im in loose:
        clean = _flatten_bg(im)
        box = _ink_bbox(clean)
        crops.append(clean.crop(box))

    max_w = max(c.width for c in crops)
    max_h = max(c.height for c in crops)
    out_w = max_w + 2 * pad
    out_h = max_h + 2 * pad

    frames = []
    for c in crops:
        out = Image.new("RGB", (out_w, out_h), WHITE)
        out.paste(c, (pad, pad))
        frames.append(out)
    return frames


def _make_renderer(fontpath, axes, px_size):
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont
    from PIL import Image, ImageDraw, ImageFont

    defaults = {tag: default for tag, _, default, _ in axes}

    def render(text, wght, wdth):
        vals = dict(defaults)
        vals["wght"] = float(wght)
        vals["wdth"] = float(wdth)
        key = (round(wght * 8), round(wdth * 8), px_size)
        if key not in _FONT_CACHE:
            f = TTFont(fontpath)
            instantiateVariableFont(f, vals, inplace=True)
            bio = io.BytesIO()
            f.save(bio)
            f.close()
            bio.seek(0)
            _FONT_CACHE[key] = ImageFont.truetype(bio, px_size)

        font = _FONT_CACHE[key]
        probe = ImageDraw.Draw(Image.new("L", (1, 1)))
        bbox = probe.textbbox((0, 0), text, font=font)
        tw = max(bbox[2] - bbox[0], 1)
        th = max(bbox[3] - bbox[1], 1)
        img = Image.new("RGB", (tw, th), WHITE)
        ImageDraw.Draw(img).text((-bbox[0], -bbox[1]), text, font=font, fill=BLACK)
        return img

    render._backend = "fonttools+Pillow"
    return render


def _pingpong_indices(n):
    # Deprecated name kept for callers; now a single periodic cycle only.
    return list(range(n))


def _load_frame_dir(frames_dir):
    from PIL import Image

    paths = sorted(glob.glob(os.path.join(frames_dir, "*.png")))
    if not paths:
        sys.exit(f"no PNG frames in {frames_dir}")
    return [Image.open(p).convert("RGB") for p in paths]


def _save_gif(frames, out, duration):
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    frames[0].save(
        out,
        save_all=True,
        append_images=frames[1:],
        duration=duration,
        loop=0,
        optimize=True,
    )
    kb = os.path.getsize(out) // 1024
    print(f"wrote {out} ({len(frames)} frames @ {duration}ms, "
          f"{frames[0].size[0]}x{frames[0].size[1]}, {kb} KiB)")


def _run_capture(exe, cwd):
    cmd = [exe, "--test", "imvarfont/readme_hero"]
    print("running:", " ".join(cmd), f"(cwd={cwd or '.'})")
    subprocess.run(cmd, cwd=cwd, check=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--font", default="fonts/RobotoFlex.ttf")
    ap.add_argument("--text", default="VarFont")
    ap.add_argument("--out", default="paper/figures/readme_hero.gif")
    ap.add_argument("--frames", type=int, default=64,
                    help="frames per loop (one full cos/sin period)")
    ap.add_argument("--duration", type=int, default=35, help="ms per frame")
    ap.add_argument("--px", type=int, default=120, help="Pillow render size (px)")
    ap.add_argument("--pad", type=int, default=6, help="padding around ink")
    ap.add_argument("--from-frames", metavar="DIR",
                    help="stitch PNG sequence from ImVarFont readme_hero test")
    ap.add_argument("--capture-exe", metavar="EXE",
                    help="run ImVarFontExample --test imvarfont/readme_hero before stitch")
    ap.add_argument("--capture-cwd", metavar="DIR", default=None,
                    help="working directory for --capture-exe (ImVarFont repo root)")
    args = ap.parse_args()

    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        sys.exit("Pillow required: pip install Pillow")

    if args.capture_exe:
        _run_capture(args.capture_exe, args.capture_cwd)

    if args.from_frames:
        loose = _load_frame_dir(args.from_frames)
        frames = _compose_frames(loose, args.pad)
        _save_gif(frames, args.out, args.duration)
        print(f"backend=ImVarFont capture ({len(loose)} PNGs)")
        return

    if not os.path.isfile(args.font):
        sys.exit(f"font not found: {args.font}")

    try:
        from fontTools.ttLib import TTFont  # noqa: F401
    except ImportError:
        sys.exit("fonttools required for Pillow fallback: pip install fonttools")

    axes = _axis_ranges_fvar(args.font)
    tags = {t: (mn, def_, mx) for t, mn, def_, mx in axes}
    wmin, wdef, wmax = tags["wght"]
    dmin, ddef, dmax = tags["wdth"]

    render = _make_renderer(args.font, axes, args.px)
    n = args.frames
    loose = []
    for ai in _pingpong_indices(n):
        wght, wdth = _axis_values(ai, n, wdef, wmin, wmax, ddef, dmin, dmax)
        loose.append(render(args.text, wght, wdth))

    frames = _compose_frames(loose, args.pad)
    _save_gif(frames, args.out, args.duration)
    print(f"backend={render._backend}, {len(_FONT_CACHE)} font instances")


if __name__ == "__main__":
    main()
