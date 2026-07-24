# Rendering benchmarks

This document measures **per-frame rendering cost** — how long it takes to put
glyphs on screen — and separates it into the phases that matter for tuning. It
complements [`gpu_variation_morphing.md`](gpu_variation_morphing.md), which measures
the *reaction time* to a single axis change at the geometry layer; here we measure
the *rasterizer*.

The headline question this answers: **where does a morphing frame's time go, and is
it CPU-bound (blend / GL submit) or GPU-bound (fill / vsync)?**

## 1. Harness

The [ImVarFont](https://github.com/GitBruno/ImVarFont) example app exposes a live
per-phase profiler in the **Controls → Performance** panel, backed by
`ImVarFont::GetRenderProfile()`:

| HUD line | Meaning |
| --- | --- |
| `ms/frame (FPS)` | Wall-clock frame time (ImGui's smoothed timer). |
| `blend (CPU)` | CPU time in the morph outline blend — cell reuse/resample, FreeType corner loads on a rebuild, the ANOVA reconstruct. |
| `raster submit` | CPU time submitting glyph rasterization — GPU reconstruct pass + the exact-coverage draw, or a static cache-hit composite. |
| `GPU / other` | Frame remainder = `ms/frame − blend − raster`. Dominated by GPU fill, vsync wait, and the rest of the ImGui frame. |
| `glyphs` | Glyphs drawn through the fill path this frame. |
| `rebuilds` | Morph cells (re)sampled this frame. `0` = pure reuse (idle drag-free morph). |
| `us/glyph CPU` | `(blend + raster) / glyphs`, the per-glyph CPU cost. |

**Reading it:**
- `blend + raster ≈ ms/frame` → **CPU-bound**. Attack whichever of `blend` / `raster`
  is larger.
- `blend + raster ≪ ms/frame` (so `GPU/other` dominates) → **GPU-bound** (coverage
  fill) or **vsync-capped**. Zoom out (smaller cells) to confirm: if the frame time
  drops, it was fill.
- `rebuilds` spiking during a drag → the cell-reuse bracket is too tight (geometry
  re-sampling, not rendering, is the cost).

The timers are CPU-side only; GPU execution is asynchronous, which is exactly why a
low `blend+raster` with a high frame time isolates a GPU/vsync bottleneck.

### 1.1 Reproducible harness: the `bench` target

The HUD is for interactive inspection; the **citeable numbers come from the `bench`
target** (`research/bench.cpp`), a hidden-window GL app that drives a *fixed* scenario
matrix with no human in the loop, so results are reproducible across machines from
data rather than hand-recorded:

```bash
cmake --build build --target bench
./research/bench            # writes research/bench_results/<gpu>.{csv,md}
```

For each cell it runs `W` warmup + `M` measured frames of a scripted multi-axis sweep
over a fixed specimen and records, per frame: **wall ms** (full frame incl. swap,
`1000/wall` = uncapped FPS), **blend ms** and **raster ms** (from
`GetRenderProfile()`), **gpu ms** (a real `GL_TIME_ELAPSED` timer query, double-buffered
to avoid stalls — desktop GL only; on ES this column is 0), and the glyph/live-page
counts. It then writes a CSV with a metadata header (GPU, driver, GL version, font,
frame counts) plus aggregate stats (mean/median/p95/min/max, glyphs/s).

`research/tools/plot_bench.py` turns that CSV into the figures embedded in §4:

```bash
python research/tools/plot_bench.py research/bench_results/<gpu>.csv --outdir paper/figures
```

## 2. What's under test: the convex-hull cull

The exact-coverage fill (`kCurveFS`, a port of Lengyel's public-domain Slug pixel
shader) loops every curve in the cell per fragment. Slug accelerates this with a
precomputed per-glyph **band table**; we cannot use one on the morph path because a
band table is a function of curve positions and would need rebuilding every frame as
an axis moves the control points — defeating the GPU reconstruction (curves live only
in a GPU texture and are never touched by the CPU mid-morph).

Instead each fragment **convex-hull-culls** curves before the root solving: a
quadratic stays inside its control-point bbox, so a curve that cannot reach the
pixel's row `[yb0,yb1]`, or lies fully right of the pixel (`min x ≥ px+1`), adds zero
coverage and is skipped (4 root solves + sort + integral avoided). This is:

- **exact** — convex-hull bounds are conservative, the existing `ym ∈ band` test
  already rejected those sub-intervals, so output is bit-identical;
- **rebuild-free / morph-safe** — it reads the same curve texels the reconstruct pass
  writes, so it survives an axis morph with no CPU work;
- the **morph-friendly stand-in for Slug's bands** — per-pixel work collapses to the
  few locally-relevant curves, like a band, without a band table.

## 3. Test matrix

Font: bundled **Roboto Flex** (`fonts/RobotoFlex.ttf`, 13-axis parametric — the
paper's target case). The `bench` target sweeps the first three axes simultaneously
every frame (a worst-case multi-axis drag) over a fixed specimen, at three em sizes:

| config (`bench`) | Mode | Notes |
| --- | --- | --- |
| `static-cache` | Static (morph **off**) | Glyphs cached as coverage cells → composite quads. Baseline. |
| `morph-exact-gpu` | Morph, GPU reconstruction **on** | Reconstruct pass + exact coverage per glyph per frame. |
| `morph-exact-cpu` | Morph, GPU reconstruction **off** (CPU blend → exact coverage) | CPU blends the outline, uploads curves, exact coverage. |

Each morph config is measured at em ∈ {48, 96, 160} px **× cull {on, off}**. The cull
A/B no longer needs a recompile: `glr::SetCullEnabled(bool)` flips the `uCull` uniform
gate in `kCurveFS` at runtime, so the same build measures both (the cull is exact, so
output is bit-identical either way). Static text has no per-frame coverage work, so it
is measured cull-on only.

## 4. Results

> Captured by `bench` (120 measured + 30 warmup frames/cell, vsync off) on
> **Intel RaptorLake-S Mobile Graphics** (iGPU), GL `3.3.0 - Build 32.0.101.7082`,
> Roboto Flex, `2026-06-30`. Reproduce with `./research/bench` + `research/tools/plot_bench.py`;
> raw data in [`research/bench_results/`](../research/bench_results/). Numbers are mean over measured
> frames. This is a low-end integrated GPU — a discrete GPU will scale the GPU column
> down sharply; the *shape* of the results (and the cull's effect) is what generalizes.

### 4.1 Per-phase breakdown (worst-case 3-axis sweep, cull on)

| config | em | FPS | wall ms | blend ms | raster ms | gpu ms | glyphs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| static-cache | 48 | 7713 | 0.130 | 0.000 | 0.004 | 0.028 | 46 |
| static-cache | 96 | 11184 | 0.089 | 0.000 | 0.003 | 0.047 | 46 |
| static-cache | 160 | 9844 | 0.102 | 0.000 | 0.004 | 0.074 | 46 |
| morph-exact-gpu | 48 | 199 | 5.03 | 3.74 | 0.85 | 2.64 | 42 |
| morph-exact-gpu | 96 | 200 | 5.00 | 3.71 | 0.84 | 2.65 | 42 |
| morph-exact-gpu | 160 | 198 | 5.06 | 3.69 | 0.83 | 4.14 | 42 |
| morph-exact-cpu | 48 | 204 | 4.90 | 3.64 | 0.77 | 3.35 | 42 |
| morph-exact-cpu | 96 | 205 | 4.89 | 3.62 | 0.76 | 3.07 | 42 |
| morph-exact-cpu | 160 | 198 | 5.04 | 3.67 | 0.79 | 3.89 | 42 |

**Reading it.** Static cached text is ~0.1 ms/frame (7–11k FPS) — rasterized once, then
composited as quads; it is the cheapest by far and is *not* what the live coverage path
or the cull target. The morph configs are **CPU-bound on `blend`** here: this is a
deliberately brutal scenario (three Roboto Flex axes swept across their full range
*every frame*), so the morph cell's reuse bracket is exceeded constantly and `blend`
(~3.7 ms) is dominated by FreeType corner re-loads on cell rebuilds, not by rendering.
The GPU runs asynchronously (`gpu ms` overlaps the CPU blend), so wall ≈ blend + raster.
A realistic single-axis drag rebuilds cells far less often — see the geometry-layer
drag-sweep numbers in [`gpu_variation_morphing.md`](gpu_variation_morphing.md) (0.33
rebuilds per glyph render), where `blend` collapses and the renderer is GPU/fill-bound.

![GPU render time by configuration](../paper/figures/bench_gpu_by_config.png)
![Throughput by configuration](../paper/figures/bench_fps_by_config.png)

GPU reconstruction vs CPU blend land within noise on `blend` in this rebuild-dominated
case (both pay the same FreeType cell rebuilds); the GPU-recon path's advantage is that
it carries **no per-frame CPU outline work at all** once a cell is built — the CPU only
computes the cell bbox + advance, never the full blended outline (optimization in
`reconstructBboxAdv`). Its steady-state win therefore shows during cell *reuse*, exactly
where `blend` is otherwise pure overhead.

### 4.2 Convex-hull cull A/B (`morph-exact-gpu`)

The cull's value grows with cell size (bigger cells ⇒ more curves crossing each
fragment's row ⇒ more root-solves to skip):

| em | gpu ms cull **on** | gpu ms cull **off** | speedup | frame state cull off |
| --- | --- | --- | --- | --- |
| 48 | 2.64 | 3.33 | 1.3× | still CPU-bound (5.1 ms wall) |
| 96 | 2.65 | 6.47 | 2.4× | turning GPU-bound (6.4 ms wall, 156 FPS) |
| 160 | 4.14 | 14.40 | **3.5×** | GPU-bound (14.3 ms wall, 70 FPS) |

Without the cull, GPU coverage time scales steeply with em and becomes the frame
bottleneck at 160 px (FPS falls from ~198 to 70). With the cull, GPU time stays nearly
flat and the frame stays CPU-bound on the morph blend — i.e. the cull keeps the
*rendering* off the critical path across zoom, with no band table and no per-frame
rebuild. Because it is exact, this is a free win on the morph path.

![Convex-hull cull on vs off](../paper/figures/bench_cull_ab.png)

### 4.3 CPU cost split

At 160 px (cull on), the CPU per-frame cost is dominated by the morph `blend`
(cell rebuilds), with `raster` submit a small remainder; static text has neither:

![CPU cost split at 160 px](../paper/figures/bench_cpu_split.png)

## 5. Interpretation notes

- **Static text is not the target of the cull** — it is rasterized once and cached,
  so it composites as quads and already beats a per-frame coverage pipeline (Slug
  recomputes coverage every frame). Expect config A to be the cheapest by far.
- **The cull moves the live/morph path** (configs B and C), where the coverage shader
  runs every frame. That is the path whose FPS drops during interaction.
- If `GPU/other` dominates and zooming out recovers the frame, the next lever is
  reducing fill (cell sizing / supersample factor), not the cull.
- If `raster submit` dominates and is flat with zoom, the next lever is per-glyph GL
  submission overhead (state save/restore hoisted to frame scope, fewer FBO target
  switches).
- If `blend` dominates with `rebuilds > 0` only while dragging, the cell-reuse bracket
  is the cost, not rendering.
