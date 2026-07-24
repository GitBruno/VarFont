# Research harness

Validation, benchmarking, and figure-generation tools that support the paper
and reproducibility. These are **not** part of the lean [ImVarFont](https://github.com/GitBruno/ImVarFont)
product — they live in this **VarFont** repository with a vendored engine snapshot.

## Tools

| Target | Purpose |
|---|---|
| `morph_probe` | Headless morph-blend validation vs FreeType ground truth (`research/imgui_var_font_research.*`) |
| `slug_nobands_probe` | CPU parity: Slug dual-ray no-bands + hull cull vs banded reference (for Slug PR) |
| `slug_nobands_bench` | CPU timing: banded `SlugRender` vs `SlugRenderNoBands` (curve/band sweep) |
| `bench` | Deterministic GPU rendering benchmark; writes CSV to `bench_results/` |
| `gridfit_capture` | GL hinting crossover capture (used by `research/tools/hint_crossover_*.sh`) |

Build from the repo root:

```bash
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target morph_probe slug_nobands_probe bench gridfit_capture
```

Binaries land in `research/` (CMake `RUNTIME_OUTPUT_DIRECTORY`). On Windows the
executable is `morph_probe.exe`; on Linux/WSL it is `morph_probe`.

### WSL2 (native Linux)

`morph_probe` is fully headless and runs on WSL2 with Ubuntu's system FreeType
(2.13.x) and dev packages (`libfreetype-dev`, `libglfw3-dev`, etc.):

```bash
cd /mnt/d/repos/VarFont
cmake -B build-wsl -DCMAKE_BUILD_TYPE=Release
cmake --build build-wsl --target morph_probe
./research/morph_probe --hint-sweep fonts/RobotoFlex.ttf a
```

`bench` and `gridfit_capture` need WSLg (or X11) for OpenGL; `morph_probe` does not.

From WSL you can also call the MSYS2 Windows binary (FreeType 2.14.x):

```bash
/mnt/c/msys64/usr/bin/env.exe MSYSTEM=UCRT64 MSYSTEM_PREFIX=/ucrt64 /bin/bash -lc \
  'source /etc/profile; cd /d/repos/VarFont && ./research/morph_probe.exe --hint-sweep fonts/RobotoFlex.ttf a'
```

## Typical workflows

**Validate morph accuracy**

```bash
./research/morph_probe fonts/RobotoFlex.ttf 400
```

**Hinting crossover sweep** (unhinted analytic vs FreeType light-autohint; headless)

```bash
./research/morph_probe --hint-sweep fonts/RobotoFlex.ttf aegmHO
```

The GL-based cross-check (same metric, visual panels) is `gridfit_capture` or
`research/tools/hint_crossover_sweep.sh`.

**Run the rendering benchmark**

```bash
./research/bench fonts/RobotoFlex.ttf
# -> research/bench_results/<gpu>.{csv,md}
python research/tools/plot_bench.py research/bench_results/<gpu>.csv --outdir paper/figures
```

**Regenerate paper figures**

```bash
python research/tools/make_figures.py
python research/tools/make_hero.py
# coverage quality figure also needs:
./research/morph_probe --quality fonts/RobotoFlex.ttf a 320 paper/figures/quality.bin
python research/tools/make_figures.py --quality-bin paper/figures/quality.bin
```

**Build the paper PDF**

```bash
make -C paper    # Linux / macOS
```

See [`paper/README.md`](../paper/README.md) for pandoc/tectonic details.

## Other contents

- [`research/tools/`](../research/tools/) — `make_figures.py`, `make_hero.py`, `plot_bench.py`
- [`bench_results/`](bench_results/) — recorded benchmark CSV/markdown (citeable data)
- [`SlugPixelShader.hlsl`](SlugPixelShader.hlsl) — reference Slug pixel shader (not compiled; ported in `lib/imvarfont/gl/imvarfont_gl.cpp`)

## Related docs

- [`docs/benchmarks.md`](../docs/benchmarks.md) — benchmark interpretation
- [`docs/gpu_variation_morphing.md`](../docs/gpu_variation_morphing.md) — implementation notes
- [`paper/paper.md`](../paper/paper.md) — formal write-up
