---
title: |
  Re-rasterization-free Variable-Font Morphing\
  via a Knot-Lattice Multilinear Blend
author:
  - Bruno Herfst (ENESS)
date: 2026
abstract: |
  OpenType *variable fonts* describe a continuous family of outlines parameterised by
  design axes such as weight, width and optical size. On conventional stacks, moving an
  axis re-instances every glyph on the CPU and rebuilds the GPU glyph atlas *every frame
  the axis changes*, so dragging a single slider re-runs the entire glyph pipeline and
  invalidates the cache. We show that, within any region of normalized axis space that
  contains no variation *knot*, the resolved outline is a **multilinear** function of the
  axes, and that sampling the outline at the corners of a knot-free *cell* therefore
  reproduces the variation inside that cell without re-implementing the `gvar`/`CFF2`
  delta math. A linear-in-axis-count corner sampling (rather than the exponential
  $2^N$ lattice), per-glyph axis pruning, self-selecting order-2 coupling terms, and
  FreeType-authoritative adaptive refinement together make an axis change a handful of
  multiply-adds per glyph. Outline reconstruction stays within a fraction of a pixel of
  FreeType instancing; on the same unhinted outline, analytic coverage matches FreeType's
  grayscale anti-aliased raster to under 0.1 % mean per-pixel error at display sizes.
  A GPU reconstruction layer stores the base and deltas in a static per-glyph buffer.
  An axis change or a zoom then becomes a pure uniform update, feeding an exact-area
  coverage shader (a public-domain Slug port with a rebuild-free per-fragment convex-hull
  cull). On 13-axis Roboto Flex a single-axis drag costs ~0.23 µs/glyph (~3x faster than
  re-instancing) with the glyph atlas left valid throughout. The method composes on top of
  any analytic-coverage rasteriser rather than competing with it.
keywords: [variable fonts, GPU text rendering, analytic coverage, OpenType variations, real-time rendering]
header-includes: |
  \usepackage{microtype}
  \widowpenalty=10000
  \clubpenalty=10000
  \usepackage{float}
  \floatplacement{figure}{tbp}
  \renewcommand{\topfraction}{0.9}
  \renewcommand{\bottomfraction}{0.85}
  \renewcommand{\textfraction}{0.1}
  \renewcommand{\floatpagefraction}{0.8}
---

# Introduction

OpenType **variable fonts** [@opentype_var] describe a continuous family of outlines
parameterised by design axes (weight, width, optical size, grade, slant, and font-specific
parametric axes). On most rendering stacks, changing an axis means re-instancing the font
on the CPU --- `FT_Set_Var_Design_Coordinates` $\rightarrow$ `FT_Load_Glyph`
$\rightarrow$ re-extract the outline $\rightarrow$ re-tessellate / re-rasterize ---
*for every glyph, every frame the axis moves* [@freetype]. Dragging an axis slider
therefore re-runs the entire glyph pipeline each frame and invalidates any glyph cache,
producing an interaction hitch and wasted work that grows with text length.

**We want axis morphing to cost about as much as moving a textured quad**: a uniform (or a
handful of multiply-adds) per glyph, with **no per-frame re-rasterization**. This paper
makes that possible for **outline** morphing and shows the result composes with standard
analytic coverage at display sizes.

**Scope.** We target **interactive axis animation** of Latin text at roughly display sizes
(${\gtrsim}28$ px/em on the unhinted analytic path, or a FreeType **grayscale** hinted
bitmap fallback below that cutoff). Benchmarks use isolated glyphs and short strings, not
full-page CJK layout. We do not evaluate OpenType shaping (kerning, ligatures, bidi) under
live axis motion, subpixel/LCD rendering, or atlas sizing for large scripts --- those are
orthogonal deployment concerns (Limitations).

**Contribution.** We do not claim a new variation model --- we claim a **runtime cache** that
exploits piecewise multilinearity without per-frame re-instancing. We evaluate the OpenType
variation *incrementally from cached master samples* instead of re-instancing each frame.
Inside a knot-free cell the outline is multilinear in the normalized axes (Section 3), so a
small set of corner samples reconstructs it exactly. We contribute:

(1) $O(N)$ main-effect sampling with per-glyph axis pruning, so a 13-axis font typically
has only **2--3 active axes per glyph**;

(2) self-selecting order-2 coupling terms --- a pure win on confined-coupling fonts, a
no-op elsewhere;

(3) FreeType-authoritative adaptive refinement that bounds the residual without parsing
`gvar`/`CFF2`; and

(4) a GPU reconstruction layer that turns an axis change or a zoom into a uniform update
feeding an exact-area coverage shader.

The reference implementation is **VarFont** (FreeType + OpenGL morph engine and
`varfont_gl` coverage renderer) with **ImVarFont**, a thin Dear ImGui demo front-end
[@imvarfont].

# Related work

**Analytic GPU coverage.** Loop and Blinn [@loopblinn2005] render resolution-independent
curves on the GPU; signed-area / trapezoidal coverage as in font-rs [@levien2020fontrs]
and Pathfinder [@walton2017pathfinder] gives conflation-free anti-aliasing. We use that
class of fill; it is not our contribution. (US 7,564,459 expired March 2026.)

**In-shader Bézier evaluation.** Dobbie [@dobbie2016gputext] and Lengyel's Slug
[@lengyel2017slug; @lengyel_slug] evaluate outlines per fragment. Our fill **ports** the
public-domain Slug pixel shader [@lengyel_slug; @lengyel2026slugpd]. We omit Slug's
offline pipeline and band tables; each fragment convex-hull-culls non-local curves before
the root solve so GPU data stays valid across a morph (Section 4.3). Slug has no runtime
variation path: a variable font must be exported to a static instance offline.

**Variable-font interpolation.** The OpenType `gvar`/`CFF2` model is standard
[@opentype_var]. Piecewise multilinearity in normalized axis space is implicit in the
spec; we make it explicit for caching. The exponential $2^N$ lattice is an implementation
choice, not a requirement. Prior GPU text work does not run that model per-frame without
re-instancing.

# Method

![Render pipeline. The OpenType variation is sampled into a base outline plus per-term
deltas once per cell (re)build --- $O(\text{axes})$ FreeType loads; every frame the GPU
reconstructs the live outline from those deltas using per-frame term weights, and
rasterizes it with a single exact-coverage pass.](paper/figures/fig_pipeline.png){width=100%}

## Topology stability and normalized blend space

Point indices, on/off-curve tags and contour structure of an `FT_Outline` are *invariant
across instances* --- variation moves points, it never adds or removes them. So outlines
extracted at different axis coordinates share segment structure and can be blended
control-point-by-control-point; we assert this per cell as a guard.

We perform the cell and fraction arithmetic in FreeType's **normalized blend coordinates**
(post-`avar`), obtained with `FT_Get_Var_Blend_Coordinates` and sampled with
`FT_Set_Var_Blend_Coordinates`. This absorbs the nonlinear `avar` segment remap into
FreeType at sample time, so the blend stays linear exactly where the region scalars are.

## Why a multilinear blend is exact in a knot-free cell

Within a region of normalized axis space that contains no variation *knot*, every
OpenType region scalar is linear in the axes, so the resolved outline is a **multilinear**
function of the axis vector $f \in [-1,1]^N$. The naïve form samples all $2^N$ corners of
the cell, which is exact but exponential in the axis count --- $2^{13}=8192$ samples for
Roboto Flex, which is intractable per glyph.

## $O(N)$ main-effect sampling with per-glyph axis pruning

For the bracket of the current cell we take $1+N$ samples: a **base** (all axes at the
cell's low corner) and, for each axis $i$, a main effect $\Delta_i$ (axis $i$ at the high
corner, the rest low, minus base). An axis whose $\Delta_i$ is below the noise floor
(${\approx}0.25$ font units, under FreeType's integer rounding) is marked *inert for this
glyph*: it is dropped from the reconstruction and given the full $[-1,1]$ extent so
changing it never forces a re-sample. This is what lets a 13-axis font present only
**2--3 active axes per glyph** for the many glyphs that respond chiefly to weight and width.

## Order-2 coupled-pair terms (adaptive, self-selecting)

When the order-1 fit misses the cell centre, the residual is cross-axis coupling. We
optionally capture it with pairwise second-difference terms. Geometrically, order-1 terms
span a flat facet through the base and single-axis masters; the $i{+}j$ master sits on a
bilinear sheet lifted by $\Delta_{ij}$ (Figure 3):

$$\Delta_{ij} = P(e_i+e_j) - P(e_i) - P(e_j) + \text{base}$$
$$P = \text{base} + \sum_i f_i\,\Delta_i + \sum_{(i,j)} f_i f_j\,\Delta_{ij}$$

![*Order-1 terms lie on a flat facet; cross-axis coupling lifts the outline onto a bilinear sheet.*](paper/figures/fig_bilinear_sheet.png){width=74%}

An *active* axis actually moves this glyph inside the cell. On a parametric font most of
the $N$ axes are inert for any given glyph and are skipped outright. To keep coupling
detection cheap we **rank active axes by order-1 magnitude $|\Delta_i|$ and probe pairs only
among the $K=4$ strongest** (Figure 4). Cross-axis coupling is dominated by the axes that
individually deform the glyph the most. This costs at most $\binom{K}{2}\le 6$ extra samples
rather than all $\binom{N}{2}$. A candidate pair below the noise floor is discarded.
Survivors are **kept only if they pull the all-axes cell-centre probe within tolerance**.
If the residual is knot-dominated instead (common on high-axis parametric fonts) the pairs
are dropped and we fall back to order-1 refinement with no accuracy cost. Order-2 therefore
never hurts: a pure win on confined-coupling fonts and a no-op elsewhere. The noise floor
(${\approx}0.25$ font units) and $K{=}4$ pair cap are pragmatic defaults; on Bahnschrift
order-2 roughly halves cell-build work, on Roboto Flex it is predominantly unused.

![*Pair selection among the $K=4$ strongest active axes (at most six candidate pairs).*](paper/figures/fig_order2_select.png){width=78%}

## Knot-free cells by adaptive refinement (FreeType as authority)

Order-1 reconstruction is exact for the additive part of the variation but ignores
higher-order coupling. Rather than parse `gvar`/`CFF2` region tuples, we bound the residual
empirically. Starting from the bracket containing the current coordinate, we reconstruct
the cell centre additively and compare to FreeType's instanced outline at that centre. If
the error exceeds tolerance we bisect the most nonlinear axis (anisotropic refinement) and
recurse. FreeType certifies each cell, so the accuracy bound holds regardless of axis count
or font internals.

## Incremental single-axis update

During a drag only one axis moves, so we keep the per-axis contributions and update the
reconstruction by the single changed term, $P \mathrel{+}= (f_i' - f_i)\,\Delta_i$ (plus
its pairs), rather than re-summing all axes. This decouples the per-glyph drag cost from
the axis count (Section 5).

# GPU reconstruction and exact coverage

## Design-unit delta buffer

The base outline and each correction term ($\Delta_i$, $\Delta_{ij}$) are stored, in design
units, in a static per-glyph GPU buffer (an `RGBA32F` texture). Because the data is in
design units it is independent of zoom and DPI: a scale change never touches it.

## Reconstruction as a uniform update

Each frame the shader reconstructs the live control points as
$P = \text{base} + \sum w_k\,\Delta_k$. The **term weights** $w_k$ are uniforms:
$w_i = f_i$ for axis terms and $w_{ij} = f_i f_j$ for pair terms (capped at
`kReconMaxTerms = 64`). An axis change or a zoom is therefore a handful of uniform writes.
There is no per-glyph CPU work and no per-frame upload.

## Exact-area coverage with a per-fragment convex-hull cull

The reconstructed outline feeds an exact-area coverage shader ported from Slug
[@lengyel2017slug; @lengyel2026slugpd]. Slug accelerates per-pixel work with a precomputed
band table. A band table would have to be rebuilt every frame as the morph moves control
points. Instead, each fragment convex-hull-culls curves whose control-hull bounding box
lies outside the fragment's row band or entirely to one side of the pixel. Curves that fail
the test skip the root solve (Figure 5). The test is **geometrically exact**: if the
control hull cannot meet the pixel's contributing region, the curve's coverage contribution
is identically zero --- the same criterion Slug's band table uses for static outlines. For
morphing outlines the hull cull is the rebuild-free substitute. The GPU data stays valid
across a morph.

![Per-fragment convex-hull cull on a real glyph outline. The shaded strip is the fragment's
row band, tested along the $+x$ ray. A curve is root-solved only when its control-hull
bounding box meets that band (the highlighted *kept* curve); a curve whose box lies off the
row --- or entirely to one side of the pixel --- is skipped before the root solve (the
*culled* curve). This is the exact, rebuild-free stand-in for Slug's precomputed band
table.](paper/figures/fig_convex_hull_cull.png){width=85%}

# Results

We validate with the headless harness `morph_probe`, which compares the blended outline
against FreeType ground truth over many random axis vectors and a representative glyph set,
and the GL benchmark `bench`, which drives a fixed scenario and records GPU timer-query
timings. All numbers are on an Intel RaptorLake-S integrated GPU, FreeType 2.14.3 (MSYS2
UCRT64 build). Headless validation (`morph_probe`, including `--hint-sweep`) was
cross-checked on WSL2 Ubuntu with FreeType 2.13.2 with matching results. FreeType is the
de-facto reference for OpenType Font Variations; we report outline accuracy as deviation
from its instanced outlines and measure performance against its re-instancing path
(`FT_Set_Var_Design_Coordinates` + extract).

## Accuracy

Over $10^4$ random axis vectors $\times$ 26 glyphs with zero topology skips, the blended
**outline** stays within a fraction of a pixel of FreeType instancing (Table 1). The
13-axis font matches the 2-axis accuracy because adaptive refinement bounds the residual
regardless of $N$.

Table: Per-control-point reconstruction error vs. FreeType ground truth.

| Font | Axes | Max error | Mean error | Corners / cell |
|------|-----:|-----------|------------|----------------|
| Bahnschrift | 2 | 6.2 u = 0.30 % em | 0.41 u = 0.02 % em | $O(N){\approx}3$ |
| Roboto Flex | 13 | 5.1 u = 0.25 % em | 0.81 u = 0.04 % em | $O(N){\approx}14$ (vs. $2^{13}$) |

## Cell-build cost

The order-2 pair terms roughly halve the FreeType work a cell crossing incurs on
confined-coupling fonts (Bahnschrift) and are a clean no-op when coupling is knot-dominated
(Roboto Flex), where the inactive-axis elision instead drops the 13-axis build from 127 to
98.8 FreeType loads per sample (-22 %) with the max error unchanged to the bit.

## Per-glyph cost of an axis update

Table: Per-glyph cost of an in-cell axis update for the glyph `a`.

| Path | Bahnschrift (2 ax) | Roboto Flex (13 ax) |
|------|-------------------:|--------------------:|
| Morph blend --- full (all active axes) | ~0.21 µs | ~0.52 µs |
| Morph blend --- single-axis drag (incremental) | ~0.17 µs | **~0.23 µs** |
| FreeType re-instance + extract | ~0.58 µs | ~0.71 µs |
| Speedup (full / drag) | 2.7x / 3.5x | 1.4x / **3.1x** |

The decisive number is the single-axis drag row: the 13-axis font costs ~0.23 µs/glyph,
*nearly the same as the 2-axis font* and ~3x faster than FreeType. Per-glyph drag cost is
effectively decoupled from the axis count. High-axis fonts no longer force a full
re-instance on every changed frame; an in-cell blend performs zero glyph loads during the
drag.

## Frame-time breakdown

Table 3 compares three `bench` configurations on Roboto Flex (160 px/em, cull on):
**static-cache** (pre-rasterized glyphs), **morph-exact-cpu** (CPU blend + exact coverage),
and **morph-exact-gpu** (GPU reconstruction from the delta buffer). All three keep the glyph
atlas valid --- none re-instances glyphs or re-uploads the atlas each frame. The stress test
sweeps all three axes every frame.

Table: Per-phase frame cost, 3-axis full-sweep stress test, cull on, 160 px/em. Roboto Flex, Intel RaptorLake-S iGPU.

| config | FPS | wall ms | CPU blend ms | CPU raster ms | GPU fill ms |
|--------|----:|--------:|-------------:|--------------:|------------:|
| static-cache | 9844 | 0.10 | 0.00 | 0.004 | 0.07 |
| morph-exact-cpu | 198 | 5.04 | 3.67 | 0.79 | 3.89 |
| morph-exact-gpu | 198 | 5.06 | 3.69 | 0.83 | 4.14 |

Both morph configs hold ${\approx}200$ FPS under this full-sweep stress test. GPU fill
(${\approx}4$ ms) overlaps the next frame. CPU blend (${\approx}3.7$ ms) dominates because
the test rebuilds the cell every frame; a single-axis drag rebuilds on only
${\approx}24\%$ of glyph renders, so blend cost collapses in normal use.

Per-fragment convex-hull culling (Section 4.3) keeps GPU fill nearly flat with em size
(Table 4, Figure 6):

Table: Convex-hull cull A/B on `morph-exact-gpu` across em sizes.

| em | cull on | cull off | speedup | frame (cull off) |
|---:|--------:|---------:|--------:|------------------|
| 48 | 2.64 | 3.33 | 1.3x | interactive (5.1 ms wall) |
| 96 | 2.65 | 6.47 | 2.4x | fill emerging (156 FPS) |
| 160 | 4.14 | 14.40 | 3.5x | fill-dominated (70 FPS) |

![GPU fill time for `morph-exact-gpu` with the convex-hull cull on (solid) and off
(dashed). Cull-off fill scales with em$^2$; cull-on stays nearly
flat.](paper/figures/bench_cull_ab.png){width=72%}

With cull on, fill stays between 2.6 and 4.1 ms across em sizes. At 160 px, cull off
reaches 14.4 ms --- a $3.5\times$ slowdown that is bit-identical to the culled result.

## Coverage quality vs. FreeType

The morphed outline is only useful if it rasterizes as cleanly as a re-instanced one. We
rasterize the same **unhinted** outline at the same cell size with our exact-area coverage
(mirrored on the CPU for the headless gate) and with FreeType's grayscale anti-aliased
raster. We take the per-pixel coverage difference (`morph_probe --quality`, both non-zero
winding). For Roboto Flex `a` at 320 px/em the mean per-pixel coverage error is **0.0008**
(0.08 %), RMS 0.0051. The max (0.079) sits in a one-pixel band on slanted/curved edges
(Figure 7). The two rasters are visually indistinguishable, with no conflation artifacts at
the counters.

![Our analytic coverage vs. FreeType's AA raster for the same outline, with the magnified
per-pixel difference; residual is confined to curved edges at the sub-8 %
level.](paper/figures/fig_quality.png){width=100%}

# Limitations

Crossing a knot, or refining a cell, still costs $O(N)$ FreeType samples; this is amortised
over the many frames a drag spends inside a cell but is paid on cell entry.

The analytic coverage path is *unhinted*. At display sizes this is appropriate. Below
the default grid-fit cutoff (**28 px/em**, tunable) unhinted text diverges visibly from
FreeType's light-autohinted raster: on Roboto Flex, centroid-aligned per-pixel coverage
diff is typically **mean 30--55** on a 0--255 scale at **8--20 px/em** (headless
`morph_probe --hint-sweep`), while the same-outline analytic coverage error stays under
**0.7\%** at all sizes --- the gap is hinting shape, not our rasteriser.

Recovering FreeType's autohinter as a per-axis coordinate remap failed: IUP is per-contour
by point order (`af_iup_interp`), not one global function of the coordinate, so a global
remap squares off bowls such as **G** and **e**. Hinted *outlines* cannot be corner-blended
like variation deltas; hinted *bitmaps* can still be snapshotted per instance.

Below the cutoff we use FreeType's *light* autohinter
(`FT_LOAD_FORCE_AUTOHINT | FT_LOAD_TARGET_LIGHT`) for **grayscale** coverage only.
Subpixel/LCD rendering is out of scope. Snapshots are cached by glyph, em, and instance;
under a live morph they are re-taken each frame into a transient page --- cheap at small
ppem, not as free as a uniform update. Above the cutoff the analytic GPU morph path is
unchanged.

**Layout and large scripts.** Shaping (kerning, ligatures, bidi) under live axes is not
evaluated; benchmarks use short Latin strings. CJK and large scripts raise atlas memory and
cold cell-build cost with distinct glyphs touched; per-glyph morph cost is unchanged.

We claim no raster-throughput advantage over static outline renderers; our metric is the
cost of supplying the **morphed outline** under animation. GPU reconstruction caps terms at
64 (a GLSL uniform-array bound, not a hardware limit). The native pair model stays well
under that; knot hats and display-axis triples in the web demo land around 40–60.

# Conclusion

Treating the OpenType variation as multilinear inside a knot-free cell turns per-frame
re-instancing into a cached, incremental **outline** blend within a fraction of a pixel of
FreeType. With GPU reconstruction, an axis change or zoom is a uniform update on the
unhinted analytic path. High-axis fonts become as cheap to animate as two-axis fonts for
each glyph's active axes. The technique composes with a Slug- or font-rs-class rasteriser
rather than competing with it. Source and artifacts are in this repository; the Dear ImGui
demo is [ImVarFont](https://github.com/GitBruno/ImVarFont) [@imvarfont].

# Acknowledgments

We thank Eric Lengyel for Slug [@lengyel2017slug; @lengyel_slug] and the 2026 public-domain
patent dedication [@lengyel2026slugpd]; Raph Levien for signed-area coverage
[@levien2020fontrs]; and the FreeType project [@freetype]. Roboto Flex [@robotoflex] is used
under the SIL Open Font License 1.1. AI-based coding and writing tools assisted
implementation, review, and drafting; all results were verified by the authors, who take
full responsibility for the content. Those tools were supplied and funded by ENESS
[@eness].

# References
