# Re-rasterization-free variable-font morphing via a knot-lattice multilinear blend

> **Companion to the paper.** The formal write-up lives in
> [`paper/paper.md`](../paper/paper.md). This document is implementation notes,
> validation detail, and prior-art context for developers working in the codebase.

**Status:** defensive publication / prior-art disclosure. Method and reference
implementation are released under the repository's permissive license so the
technique stays free for anyone to use.

**Artifact:** this repository (**VarFont**). Reference implementation in
[`lib/imvarfont/morph/imgui_var_font.cpp`](../lib/imvarfont/morph/imgui_var_font.cpp) (`morphBlendGlyph` and helpers),
validation harness in [`research/morph_probe.cpp`](../research/morph_probe.cpp).

![Variable-font glyphs morphing across weight/width axes into one crisp,
analytically anti-aliased outline.](../paper/figures/hero.png)

---

## 1. Problem

OpenType **variable fonts** describe a continuous family of outlines parameterised
by design axes (weight, width, optical size, …). On most stacks, changing an axis
means re-instancing the font on the CPU — `FT_Set_Var_Design_Coordinates` →
`FT_Load_Glyph` → re-extract the outline → re-tessellate / re-rasterize — *for
every glyph, every frame the axis moves*. Dragging an axis slider therefore
re-runs the entire glyph pipeline each frame and invalidates any glyph cache,
producing an interaction hitch and wasted work that grows with text length.

We want axis morphing to cost about as much as moving a textured quad: a uniform
(or a handful of multiply-adds) per glyph, with **no per-frame re-rasterization**.

## 2. Prior art (cited, not claimed)

- **Analytic GPU coverage** — Loop & Blinn, *Resolution Independent Curve
  Rendering using Programmable Graphics Hardware* (2005); signed-area / trapezoidal
  coverage as in font-rs and Pathfinder. We render fills with analytic coverage;
  that is established work, not our contribution. (The Loop–Blinn US patent
  7,564,459 expired in 2026.)
- **In-shader Bézier evaluation** — Dobbie's GPU font rendering, Lengyel's slug
  algorithm. The exact-coverage fill ports Slug's pixel shader (dedicated to the
  public domain by Lengyel in 2026); in place of Slug's precomputed per-glyph band
  table — which would need rebuilding every frame as a morph moves control points —
  each fragment convex-hull-culls non-local curves before the root solving, an
  exact, rebuild-free stand-in that keeps the GPU data valid across a morph.
- **Variable-font interpolation** — the OpenType `gvar`/`CFF2` variation model
  (delta sets, region tuples, `avar`) and master interpolation are standard. The
  observation that the variation is *piecewise-multilinear in normalized axis
  space* is implicit in the spec. We reproduce the *shipping* OpenType variation
  at runtime, so FreeType (the reference implementation of OpenType Font
  Variations) is our authoritative ground truth.

None of the above runs the variation model itself per-frame *without re-instancing*
across a dependency-free desktop-GL→Raspberry-Pi-GLES library. That combination is
what we disclose here.

## 3. Contribution

Evaluate the OpenType variation **incrementally from cached master samples**
instead of re-instancing each frame:

> Within a region of axis space that contains no variation *knot*, every OpenType
> region scalar is linear, so the resolved outline is a **multilinear** function of
> the axes. Sampling the outline at the corners of a knot-free *cell* and
> interpolating their control points reproduces the variation inside that cell —
> without re-implementing `gvar`/`CFF2` delta math, and re-sampling only when the
> axis vector leaves the cell.

The naïve form samples all 2^N corners, which is exact but exponential in the
axis count N and therefore impractical for high-axis **parametric** fonts (Roboto
Flex has 13 axes → 8192 corners). Our second, decisive contribution makes the
cost **linear in N** by exploiting the structure the OpenType variation model
actually has:

> The resolved outline is a *sum of region contributions*, and essentially no
> single delta-set couples all N axes simultaneously. In ANOVA terms the within-
> cell outline is dominated by **main effects** (each axis acting alone) plus a few
> low-order interactions, not a full N-way product. So we sample only the **base
> corner + N single-axis "main-effect" deltas** — `O(N)` samples — reconstruct
> additively (`P = base + Σ_i frac_i · Δ_i`), and let **adaptive cell refinement**
> drive any residual cross-axis coupling below tolerance (it shrinks ~quadratically
> per bisection level). Per glyph we further **prune inert axes** (most glyphs
> respond to only a handful of the font's axes), so each glyph pays only for the
> axes that actually move it.

A third contribution recovers exactness where the additive fit is weakest —
*confined* cross-axis coupling — without paying for full interactions:

> Where order-1 misses the cell center, the residual is bilinear coupling. We
> capture it with a few **order-2 interaction terms** Δ_ij (the mixed second
> difference `P(e_i+e_j) − P(e_i) − P(e_j) + base`), detected only among the few
> dominant active axes (`C(K,2)` probes, `K=4`) and **kept only when they pull the
> center within tolerance** — i.e. when coupling is essentially fully captured, so
> the cell can stay large and refinement-free. When coupling is *knot*-dominated
> (many masters, e.g. some high-axis parametric fonts) the test fails and we fall
> back to order-1 + refinement with no loss of accuracy. For confined-coupling
> fonts (the common low-axis case) this roughly **halves the FreeType work and the
> cell-crossing rate**.

The blended control points feed an analytic-coverage fill (here Loop-Blinn-style
quadratics) for resolution independence. The result: a dragged axis is a cached
control-point blend whose sampling/storage is `O(N)`, not `O(2^N)`; FreeType is
touched only on the rare cell crossing.

## 4. Method

![Render pipeline: the OpenType variation is sampled into base + per-term deltas
once per cell rebuild (O(axes) FreeType loads); every frame the GPU reconstructs
the outline from those deltas using per-frame term weights and rasterizes it with
a single exact-coverage pass.](../paper/figures/fig_pipeline.png)

### 4.1 Topology stability
Point indices, on/off-curve tags and contour structure of an `FT_Outline` are
**invariant across instances** (variation moves points, never adds/removes them).
So outlines extracted at different axis coordinates share segment structure and can
be blended control-point-by-control-point. We assert this per cell as a guard.

### 4.2 Working in normalized blend space (avar parity)
We do the cell/fraction math in FreeType's **normalized blend coordinates**
(post-`avar`), obtained with `FT_Get_Var_Blend_Coordinates`, and sample corners
with `FT_Set_Var_Blend_Coordinates`. This absorbs the nonlinear `avar` segment
remap into FreeType at sample time, so the blend stays linear exactly where the
region scalars are. (Sampling in *design* space instead leaves `avar` drift; see
§6.)

### 4.3 O(N) main-effect sampling with per-glyph axis pruning
For the bracket of the current cell we take `1 + N` samples:

- **base** — all axes at the cell's low corner;
- for each axis `i`, **`Δ_i`** — axis `i` at the cell's high corner, the rest at
  low, minus base (the axis's *main effect* over the bracket).

An axis whose `Δ_i` is below the noise floor (≈0.25 font units, under FreeType's
integer rounding) is marked **inert for this glyph**: it costs nothing, is dropped
from the reconstruction, and is given the full `[-1,1]` extent so changing it never
forces a re-sample. This is what lets a 13-axis font behave like a 2- or 3-axis
font for the many glyphs that only respond to weight/width.

### 4.4 Order-2 coupled-pair terms (adaptive, self-selecting)
When the order-1 fit misses the cell center, the residual is cross-axis coupling.
We optionally capture it with **pairwise interaction terms**

```
Δ_ij = P(e_i + e_j) − P(e_i) − P(e_j) + base          (mixed second difference)
P    = base + Σ_i frac_i·Δ_i + Σ_{(i,j)} frac_i·frac_j·Δ_ij
```

![Knot-lattice cell: the base plus per-axis main effects and coupled-pair
corrections reconstruct any query point P(f) on a curved bilinear sheet through
the four corner masters (flat only when coupling is zero).](../paper/figures/fig_bilinear_sheet.png)

To keep this cheap and safe:

- **Bounded detection.** Pairs are probed only among the `K=4` strongest active
  axes (`C(K,2) ≤ 6` extra samples), never all `C(N,2)` — coupling concentrates in
  the dominant axes.
- **Pruning.** A pair is discarded if its `Δ_ij` is below the noise floor.
- **Self-selecting keep test.** The pairs are kept **only if they pull the cell
  center within tolerance**. Then coupling is essentially fully captured, so the
  cell can stay large with little or no refinement. If the residual is instead
  *knot*-dominated (the center test still fails — common on high-axis parametric
  fonts), the pairs are dropped and we fall back to §4.5 order-1 refinement with
  **no accuracy cost**. Order-2 therefore never hurts: it is a pure win on
  confined-coupling fonts and a no-op elsewhere.

### 4.5 Knot-free / coupling-free cells by adaptive refinement (FreeType as authoritative)
Order-1 reconstruction is exact for the additive (main-effect) part of the
variation but ignores cross-axis coupling (bilinear and higher terms). Rather than
parse `gvar`/`CFF2` region tuples, we bound that residual empirically:

1. Start from the bracket `[-1,0]` or `[0,1]` (per axis) containing the current
   normalized coordinate; take the `O(N)` samples of §4.3.
2. Reconstruct the cell **center** additively and compare to FreeType's true
   instance there.
3. If the error exceeds a tolerance (~0.1 % em), **bisect the active axes** toward
   the current point and re-sample. A multilinear function restricted to a half-
   width cell has its cross terms cut ~4×, so the additive fit converges
   geometrically; a knot or strong coupling inside the cell is excluded within a
   few levels.

Because FreeType is the authoritative reference, this is **font-agnostic** (TrueType `gvar`, `CFF2`,
`avar`, interior masters all handled) and **cannot silently drift**: any residual
is bounded by the tolerance plus FreeType's integer-coordinate rounding.

**Inactive-axis re-sample elision.** Each refinement level re-samples the linear
cell, which naively costs `1 + N` FreeType loads (base + one per axis) — the
dominant cost on high-axis fonts, where it is paid at every level. But the set of
axes a glyph *responds to* is decided at the top-level bracket, and it only
shrinks under bisection: a multilinear response restricted to a half-width cell has
its per-axis delta cut proportionally, so an axis already below the activity floor
over the full bracket stays below it in every sub-cell, and §4.6 reconstruction
skips inactive axes outright. We therefore sample only the *known-active* axes'
deltas on each refinement re-sample, dropping the per-level cost to `1 + |active|`.
This is **exact** — it changes which FreeType loads are issued, not the
reconstruction — and on Roboto Flex (13 axes, ~9 active per glyph) it removes
**~22 %** of the cell-build loads with a *bit-for-bit identical* max error.

### 4.6 Per-frame blend (incremental, axis-count-independent)
Each frame, for the current normalized vector inside the cached cell, the outline
is the additive reconstruction `P = base + Σ_{i active} frac_i · Δ_i` (advance
blended likewise) — `O(active axes × control points)`, no `2^N` corner enumeration,
no FreeType calls on the in-cell fast path. Two further optimizations make the
*per-glyph* cost essentially independent of the axis count:

- **Hoisted coordinate resolve.** The normalized (post-`avar`) vector is the same
  for every glyph at a given axis setting, so it is resolved through FreeType
  **once per face per change** and cached, not re-queried per glyph. Only the first
  glyph after an axis move pays the FreeType round-trip.
- **Incremental single-axis update.** The live blend is kept in place; when the
  user drags one slider, only that axis's fraction changed, so we add
  `(frac_i − frac_iᵖʳᵉᵛ)·Δ_i` for that single axis (plus the change in each kept
  pair's bilinear weight `frac_i·frac_j·Δ_ij`) — `O(control points)`, independent
  of N. A large jump (most axes changed, e.g. the validation harness), a fresh
  cell, or a long incremental run fall back to a full reconstruct, which also
  resets floating-point drift.

The blended curves drive the live Loop-Blinn fill.

### 4.7 Extrapolation
Beyond the fvar range we keep the outer bracket and let the fraction exceed
`[0,1]`, i.e. a **linear continuation of the outer master delta** — a faithful
geometric extrapolation (distinct from a synthetic uniform stretch). No FreeType
ground truth exists there, so this is a defined design choice, not an approximation
of a reference.

### 4.8 GPU reconstruction (axis/zoom change = uniform update)
The per-frame blend of §4.6 can run entirely on the GPU, so an interactive axis
drag — or a zoom — costs **no per-glyph CPU outline work and no per-frame upload**:
the CPU only sets a handful of uniforms. When a cell is (re)built we upload it once
as a static *delta buffer* — a per-glyph `RGBA32F` texture, `2·curves` wide and
`1 + terms` tall, holding the **design-unit** base control points in row 0 and one
**correction term** delta per subsequent row (2 texels per quadratic; lines are
stored as degenerate quads with the control point at the midpoint, which keeps the
line→quad map linear so `quote(base+Δ) − quote(base)` is exact). Each frame a small
*reconstruct* pass renders a `2·curves × 1` texture whose every texel is

```
P = base + Σ_t weight_t · Δ_t ,   then  (cx, cy) = (originX + sx·Px, originY + sy·Py)
```

with the per-term `weight_t` and the cell affine `(sx, sy, originX, originY)` passed
as **uniforms**. The reconstructed curves feed the unchanged exact-curve coverage
shader (§5.1) — the reconstruct pass simply replaces the per-frame curve upload the
CPU path performed. Because the buffer is stored in design units and the device
transform is a uniform, **both an axis morph and a zoom are uniform-only**; the
buffer is re-uploaded only when the cell itself rebuilds (§4.5). This is GL 3.3 /
ES 3.0-clean: float textures + `texelFetch`, no SSBO or compute.

**Unified term weighting.** A *term* is one row of the delta buffer. The order-1
main effects (§4.3) and the order-2 coupled pairs (§4.4) are treated uniformly,
differing only in how their weight is formed from the cached fractions: an axis term
`i` has `weight = frac_i`; a pair term `(i,j)` has `weight = frac_i · frac_j`. The
GPU sum therefore reproduces the CPU reconstruction `base + Σ frac_i·Δ_i +
Σ frac_i·frac_j·Δ_ij` of §4.6 exactly (modulo float rounding), so the GPU path is
sub-pixel by the same §4.5 guarantee — there is no separate accuracy claim to make.

**Conservative cell sizing.** The cell is sized once, at build, to a bbox that
bounds the glyph over the *whole* axis bracket: every reachable control point lies
in `base.p + Σ_t [min(0,Δ_t), max(0,Δ_t)]` because every in-range weight is in
`[0,1]` (an axis fraction, or a product of two). Using control points (not the curve
hull) only over-estimates, so the cell never clips and — crucially — **never resizes
mid-drag**, which would otherwise force a re-pack and re-upload every frame. The
extra margin is transparent coverage and composites away.

**Term cap.** The uniform weight array and the buffer's row budget are capped at
`kReconMaxTerms = 32` correction terms per glyph (`MorphMaxTerms()`). This is far
above any real font: terms = active axes + kept pairs, and pairs are drawn from only
the strongest `kMorphOrder2TopK = 4` axes (≤ `C(4,2) = 6` pairs), so Roboto Flex's
~9 active axes per glyph give ~15 terms and even the `kMorphMaxAxes = 24` ceiling
plus 6 pairs is 30 < 32. The cap is purely a safety bound on the GLSL `uWeight[32]`
array (a `float[N]` uniform is trivial — GL guarantees ≥ 1024 uniform components — as
are `1+N` texture rows), so it can be raised freely if a font ever needs it.

**Fallbacks (correctness-first).** A glyph that is not GPU-eligible transparently
uses the CPU reconstruction of §4.6 + the same coverage shader, with no visible
difference: cubic outlines (CFF — the linear line→quad identity does not extend to
cubics under a fixed split), extrapolation cells (§4.7, where fractions leave
`[0,1]` and the conservative bbox no longer bounds the glyph), and the (unreachable
in practice) over-cap case. The path is opt-in and A/B-toggleable against the CPU
baseline.

## 5. Results

Validation harness `morph_probe` compares the blended outline against FreeType
ground truth (`FT_Set_Var_Design_Coordinates` + extract) over many random axis vectors and
a representative glyph set, reporting per-control-point error.

**Bahnschrift (2 axes: wght 300–700, wdth 75–100; UPM 2048, has interior masters):**

| Metric | Value |
| --- | --- |
| Max control-point error | **6.2 units = 0.30 % em** (≈0.30 px @ 100 px/em) |
| Mean control-point error | 0.41 units = 0.02 % em |
| Verdict | sub-pixel exact (FreeType integer-rounding limited) |

**Roboto Flex (13 axes: opsz, wght, wdth, GRAD, slnt + 8 parametric; UPM 2048) —
the case the 2^N lattice could not handle at all (8192 corners):**

| Metric | Value |
| --- | --- |
| Max control-point error | **5.1 units = 0.25 % em** (≈0.25 px @ 100 px/em) |
| Mean control-point error | 0.81 units = 0.04 % em |
| Samples / corners per cell | `O(N)` ≈ 14, vs `2^13 = 8192` for the full lattice |
| Verdict | sub-pixel exact (FreeType integer-rounding limited) |

Both runs morph 10⁴ random axis vectors × 26 glyphs with **zero** topology skips.
The high-axis font reaches the same sub-pixel accuracy as the 2-axis font, because
the FreeType-authoritative adaptive refinement (§4.5) guarantees the bound regardless of N.

**Cell-build cost (the FreeType work a cell crossing actually incurs):** the
order-2 pair terms (§4.4) roughly halve it on confined-coupling fonts and are a
clean no-op when coupling is knot-dominated.

| Metric (per glyph sample) | Bahnschrift | Roboto Flex |
| --- | --- | --- |
| order-1: bisection levels / build | 2.12 | 7.00 |
| order-1: FreeType loads / sample | 11.4 | ~127 |
| **+order-2: bisection levels / build** | **1.31** | 7.00 (pairs not kept) |
| **+order-2: FreeType loads / sample** | **5.4** | ~127 |
| **+inactive-axis elision: FreeType loads / sample** | 5.4 (no inert axes) | **98.8** |
| **+order-2: cell (re)builds / sample** | **0.48** (was 0.91) | 1.0 |

On Roboto Flex the inactive-axis elision (§4.5) is the lever: it drops the
13-axis cell-build cost from **127 → 98.8** FreeType loads/sample (−22 %) with the
max control-point error unchanged to the bit (5.118 units). Bahnschrift's two axes
are both active for every glyph it covers, so the elision is correctly a no-op
there.

On Bahnschrift order-2 captures the single bilinear (wght×wdth) interaction, so
most cells need no refinement: half the builds, half the FreeType loads, and (with
larger cells) fewer crossings during a drag — all while *improving* accuracy. On
Roboto Flex the keep-test (§4.4) finds the coupling is knot-dominated, keeps zero
pairs, and reproduces the order-1 numbers exactly: no regression, by construction.

**Per-glyph cost of an axis update (`a`, in-cell):**

| Path | Bahnschrift (2 ax) | Roboto Flex (13 ax) |
| --- | --- | --- |
| Morph blend — full (all active axes) | ~0.21 µs | ~0.52 µs |
| Morph blend — **single-axis drag** (incremental) | ~0.17 µs | **~0.23 µs** |
| FreeType re-instance + extract | ~0.58 µs | ~0.71 µs |
| Speedup (full / drag) | 2.7× / **3.5×** | 1.4× / **3.1×** |

The decisive number is the **single-axis drag** row — the actual interactive case.
With the incremental update the 13-axis font costs ~0.23 µs/glyph, *nearly the same
as the 2-axis font* and ~3× faster than FreeType: the per-glyph drag cost is
effectively **decoupled from the axis count**. The full-reconstruct row still grows
with N (it touches every active axis) but is only paid on a cell entry or a big
multi-axis jump. And both *invert the previous behaviour*: high-axis fonts went
from **unsupported** (forced full re-instance + atlas rebuild on every changed
frame) to a cached in-cell blend that performs **zero** glyph loads and leaves the
GPU glyph atlas valid while an axis is dragged.

**Real interactive cost — the drag sweep.** The accuracy table above samples *random*
axis vectors, which forces a fresh cell on essentially every sample (the worst case).
What a user actually does is drag *one* slider, so we add a sweep that moves each axis
smoothly across its range (the rest at default), renders the glyph set at every step,
and counts the FreeType work the cache actually incurs:

| Metric (per glyph render, single-axis drag) | Bahnschrift (2 ax) | Roboto Flex (13 ax) |
| --- | --- | --- |
| Cell (re)builds / render | 0.03 | 0.24 |
| FreeType loads / render | 0.42 | 22.8 |

Most renders during a drag are pure CPU blends (0 FreeType loads); a rebuild happens
only when the dragged axis leaves its cell. Even the 13-axis parametric font stays
interactive — at ~23 amortised FreeType loads per glyph render (down from ~30 before
the inactive-axis elision of §4.5), a 50-glyph line costs ~1 ms/frame *while actively
dragging* and is free otherwise, versus a full re-instance + atlas rebuild every frame
before this work.

### 5.1 Positioning vs. a Slug-class GPU text pipeline

Slug (Lengyel, JCGT 2017) is the reference for resolution-independent GPU text: it
computes analytic coverage from Bézier curves in a pixel shader. **It is not a
competitor to this work — it is the rasteriser our morphed outline would feed.** The
two live on different layers, and the comparison must be scoped precisely to avoid
overclaiming:

- **Rasterisation throughput** (outline → pixels). Slug is a decade-hardened,
  production coverage shader with robustness guarantees we do not match. We make **no
  speed claim** here; if anything Slug is the target for our render layer. Our fill
  now ports Slug's own pixel shader (public domain since 2026), replacing its
  precomputed band table with a per-fragment convex-hull cull so the per-pixel curve
  count stays local without a band rebuild — closing most of the per-pixel gap on the
  live path while keeping the morph-friendly property the band table would forfeit.
  (Static glyphs never pay this: they are rasterised once and cached as bitmaps.)

  ![Per-fragment convex-hull cull: a curve is skipped before root solving when its
  control-hull bounding box lies outside the fragment's row band, or entirely to the
  right of the pixel — an exact, rebuild-free stand-in for Slug's precomputed band
  table that stays valid as a morph moves the control points.](../paper/figures/fig_convex_hull_cull.png)
- **Reaction to a single axis change** (outline ready to draw after one axis moves).
  This is the layer this work optimises, and where the indication lives. Slug has **no
  runtime variation path**: a variable font must be exported to a *static instance*
  offline and reconverted to `.slug` (rebuilding its curve + band/acceleration
  textures), then re-uploaded to the GPU. So any Slug-class pipeline pays, per axis
  change and per glyph, **at least** a full outline instancing (FreeType-class) plus
  conversion plus a GPU texture re-upload.

That instancing floor is exactly the `FreeType re-instance + extract` row we measure
(~0.7 µs/glyph). Against it:

| Cost to react to one axis change, per glyph | This work | Slug-class pipeline |
| --- | --- | --- |
| Produce new outline geometry | **~0.23 µs** (incremental CPU blend) | ≥ ~0.7 µs (offline re-instance) |
| Rebuild GPU acceleration data | none (control points only) | curve + band textures rebuilt |
| GPU re-upload | none — buffers stay valid | both textures re-uploaded |
| Real-time axis animation | yes | **not supported at runtime** |

So the honest, defensible statement is **not** "faster than Slug" — it is: at the
geometry layer we are **~3× under the cheapest step any Slug-class pipeline must pay**,
and (more importantly) we **enable a workload Slug does not target at runtime** —
interactive variable-axis animation with the GPU data left valid. The 3× is a measured
*lower bound* on the gap (Slug's reconvert + re-upload are strictly on top); the Slug
column is inferred from its documented architecture, not a licensed head-to-head run.
A shared assumption corroborates the regime: Slug also ignores hinting and relies on
display-size grid alignment, exactly our unhinted analytic-coverage premise (§6).

Reproduce:

```
cmake --build build --target morph_probe
./research/morph_probe <variable-font.ttf> 400
```

### 5.2 Positioning vs. a raster-latency leader (fontdue)

fontdue (Lengyel-unrelated; mooman219) advertises *"the lowest end-to-end latency for
a font rasteriser."* By its own README it began as a fork of **font-rs** (Levien) —
the same signed-area coverage algorithm this library's GPU path uses (§ renderer). So
fontdue is not a rival raster algorithm to out-run; it is, with Slug, one of the
rasterisers our morphed outline would *feed*. Two facts scope the comparison:

- **fontdue has no variable-axis path.** Its entire surface is
  `rasterize(char, px)` / `rasterize_indexed(idx, px)` (+ subpixel variants); fonts
  are *immutable after creation* and no call accepts axis coordinates. To animate a
  weight/width/optical-size slider it must re-instance the outline (a FreeType-class
  `gvar`/`CFF2` apply) and rasterise from scratch — per glyph, per frame.
- **End-to-end latency decomposes as `produce-outline + rasterise`.** The rasterise
  term is shared (both descend from font-rs signed-area), so it cancels in any honest
  variable-font comparison; the *only* term that differs under animation is
  produce-outline.

| End-to-end latency, animated variable text (per glyph / axis change) | This work | fontdue-class CPU pipeline |
| --- | --- | --- |
| Produce outline after one axis moves | **~0.23 µs** (cached in-cell blend, 0 font loads) | full re-instance (~0.7 µs, FreeType-class) |
| Rasterise outline → coverage | shared (font-rs / Slug class) | shared (font-rs class) |
| Static (non-animated) text | n/a — fontdue's home turf | **excellent; no claim made against it** |

So, as with Slug, the defensible statement is **not** "faster than fontdue." For
*static* text fontdue is a tuned font-rs and we make no raster-throughput claim. For
*animated variable* text — the workload fontdue's API cannot express — end-to-end
latency is lower here by exactly the instancing floor fontdue must pay every frame and
we amortise to a cached blend. The contribution composes *on top of* a fontdue/Slug
rasteriser rather than competing with it: we make the rasteriser's **input** (the
morphed outline) available almost for free under animation.

### 5.4 Coverage quality vs FreeType

The morphed outline is only useful if the rasteriser draws it as cleanly as a
re-instanced one. We rasterise the same outline three ways at the same cell size —
our GPU exact-area coverage (the Slug-derived shader, mirrored on the CPU for the
headless gate), and FreeType's own anti-aliased raster as the authoritative reference — and take the
per-pixel coverage difference (`morph_probe --quality`, both non-zero winding).

![Our analytic coverage vs FreeType's AA raster for the same outline, with the
magnified per-pixel difference; residual is confined to curved edges at the
sub-8% level.](../paper/figures/fig_quality.png)

| Roboto Flex `a` @ 320 px/em | exact-curve vs FreeType AA |
| --- | --- |
| Mean per-pixel coverage error | **0.0008** (0.08 %) |
| RMS per-pixel coverage error | 0.0051 |
| Max per-pixel coverage error | 0.079 (isolated, on slanted/curved edges) |

The two rasters are visually indistinguishable; the difference image is empty in the
fills and counters and lights up only along a one-pixel band on diagonal/curved edges
where the two AA filters disagree by a fraction of a level — i.e. our exact-area
coverage matches FreeType's anti-aliasing to **well under 1 % mean coverage**, with no
conflation artifacts at the counters. (Regenerate with
`morph_probe --quality fonts/RobotoFlex.ttf a 320 paper/figures/quality.bin` then
`python research/tools/make_figures.py`.)

## 6. limits

- **Cell re-sampling at knot/coupling crossings.** Crossing a knot, or refining a
  strongly-coupled cell, triggers an `O(N)` re-sample (+ a few bisection probes).
  This is rare during a drag and amortised by the cache, but it is a latency spike
  at the crossing, not free. Strong cross-axis coupling shrinks the cell, so such
  fonts re-sample more often (still `O(N)` each time, never `2^N`).
- **Axis-count cost is now linear, not exponential.** Sampling and storage are
  `O(N)` (base + N main-effect deltas), with per-glyph pruning of inert axes, so
  high-axis parametric fonts (Roboto Flex, 13 axes) are in scope. The cap
  (`kMorphMaxAxes = 24`) is an array bound, not an exponential wall.
- **Order ≤ 2 reconstruction + refinement, not exact multilinear.** We capture the
  additive (main-effect) part exactly and the dominant *bilinear* coupling via
  detected order-2 pairs (§4.4); anything beyond (order-3+ coupling, knots) is
  bounded by refinement. Knot-dominated high-axis fonts therefore still cross cells
  more often (always `O(N)` per build, never `2^N`). A further extension would
  detect coupled triples or place cell boundaries at knots parsed from `avar`/`gvar`
  to cut that crossing rate.
- **Refinement is isotropic — anisotropic refinement was evaluated and rejected.**
  An obvious lever to cut the high-axis drag cost is to bisect only the axes
  "responsible" for the center error and leave smooth axes full-width, so a drag
  along a smooth axis never crosses a cell. We implemented this with a per-axis
  second-difference responsibility score (`D2_i = |P(i=lo)+P(i=hi)−2·P(center)|`).
  It cut Roboto Flex's drag rebuilds ~45 % but *regressed* max error
  (0.25 %→0.49 % em), because a single-axis second difference is **blind to bilinear
  coupling** — the second difference of an `i·j` term along `i` alone is zero, so a
  coupled-but-individually-linear axis scores ≈0, gets left wide, and its coupling
  resurfaces as off-center error. On coupling-dominated parametric fonts the
  refinement residual is precisely this cross-axis coupling, which only vanishes as
  the bracket shrinks in *both* coupled axes; isotropic refinement does exactly that
  and keeps the reconstruction sub-pixel everywhere in the cell, so we keep it. A
  coupling-aware boundary (mixed second difference, or knots parsed from `gvar`)
  remains the honest path to a lower crossing rate.
- **Detection overhead on knot-dominated fonts.** The order-2 keep-test costs a few
  (`≤ C(4,2)=6`) probe samples per build even when no pairs are ultimately kept
  (~5 % of a high-axis build); it pays for itself many times over on the common
  low-axis case.
- **Memory.** `N + 2` outlines + a few pair deltas per active glyph per cell (base,
  N main-effect deltas, the kept pairs, and the live incremental blend), versus
  `2^N` for the full lattice.
- **Incremental drift.** The single-axis fast path accumulates the live blend in
  place; floating-point error is bounded by forcing a full reconstruct on cell
  entry, on big multi-axis jumps, and every few hundred incremental steps.
- **Blend is CPU-side in this implementation.** The published idea also admits a
  GPU vertex/SSBO blend (axis change = uniform update); we chose CPU because the
  removed cost is the FreeType re-instance, and the blend itself is a few hundred
  multiply-adds per glyph. GPU blend is a straightforward extension.
- **Morph is unhinted vector.** Hinting is per-instance; morphed outlines are
  unhinted (fine at display sizes, the analytic-coverage regime).
- **`avar2` / future variation features** are only handled insofar as FreeType
  reflects them in the sampled corners; the authoritative reference keeps us correct but a feature
  that broke topology stability would force the fallback.

## 7. Relationship to the rest of the library

Strictly additive and gated behind the live Loop-Blinn path (`EnableMorph`); the
default signed-area coverage renderer and the CPU (ES2/WebGL1) fallback are
untouched. Spans desktop GL 3.3 and OpenGL ES 3.0 (Raspberry Pi).

## 8. Acknowledgments

This work sits *on top of* a rasterisation layer it does not claim to improve, and we
are indebted to the people who built that layer:

- **Eric Lengyel**, for the Slug algorithm (JCGT 2017) — the reference for
  resolution-independent GPU glyph coverage and the rasteriser our morphed outline is
  designed to feed. In 2026 he **permanently and irrevocably dedicated the Slug patent
  (US, granted 2019, otherwise in force to 2038) to the public domain**, removing the
  one legal obstacle to using a Slug-class analytic-coverage shader as the render layer
  for this morphing front end. That act of generosity directly enables the GPU
  direction of this paper, and we thank him for it.
- **Raph Levien**, for *font-rs* and the signed-area coverage formulation that both our
  GPU coverage path and fontdue descend from.
- **mooman219**, for *fontdue*, whose end-to-end-latency focus sharpened how we frame
  the variation layer: not a faster rasteriser, but a near-free supplier of the
  rasteriser's input under animation.
- **The FreeType project**, used here as the authoritative ground-truth reference that keeps the
  reconstruction font-agnostic and verifiably sub-pixel.
