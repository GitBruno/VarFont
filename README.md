# VarFont

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.21836771.svg)](https://zenodo.org/records/21836771)

**[Live demo](https://gitbruno.github.io/VarFont/)** — WebGL2 knot-lattice morph of Roboto Flex (axis drags → GPU uniforms).

![preview](paper/figures/readme_hero.gif)

> **~3× faster axis drags** — ~0.23 µs/glyph on 13-axis Roboto Flex vs ~0.71 µs for FreeType re-instancing ·

> **4× fewer re-rasterizations per drag** — 0.24 cell rebuilds per glyph render instead of a full re-instance every frame, with the glyph atlas left valid throughout ·

> **sub-pixel deviation from FreeType** — max outline error 0.25 % em, mean per-pixel coverage error 0.08 % — [numbers in the paper](paper/paper.pdf)

> [!WARNING]
> The technique does not perform grid-fitting (hinting), so it offers no speed advantage at small text sizes where hinted rendering is required.

Dragging a variable-font axis usually re-instances every glyph and rebuilds the
atlas. This repo shows how to avoid that: **knot-lattice morphing** turns an
axis change into a cheap blend (and a GPU uniform update), with analytic
coverage that stays close to FreeType.

What you get here is the **proof** — the academic manuscript, numbers, and
harnesses that back the claim. Runtime GPU atlas / Face / morph live in the
product library [**ImVarFont**](https://github.com/GitBruno/ImVarFont) (drop that
into an app).

| Path | Purpose |
|------|---------|
| [`paper/`](paper/) | Academic manuscript → [`paper.pdf`](paper/paper.pdf), figures, citations |
| [`lib/imvarfont/`](lib/imvarfont/) | Vendored engine snapshot |
| [`research/`](research/) | `morph_probe`, `bench`, figure tools |
| [`docs/`](docs/) | Implementation notes and benchmarks |
| [`web/`](web/) | GitHub Pages demo (WebGL2 morph + HarfBuzz.js) |

---

## Quick start

```bash
# Paper PDF (needs pandoc + tectonic — see paper/README.md)
make -C paper

# Validation / benches
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target morph_probe bench
```

Binaries land in `research/`. Workflows: [`research/README.md`](research/README.md).

> **Post-v1 engineering note:** After the Zenodo v1 preprint (`10.5281/zenodo.21836771`), `kReconMaxTerms` in the GPU reconstruction shader was raised from `32` to `64` to cover fonts with more knot-hat and display-axis triple terms before falling back to CPU reconstruction. The loop bound (`uTerms`) and delta-texture allocation (`1 + uTerms` rows) are unchanged, so v1 benchmarks and accuracy numbers are unaffected. `paper/` remains frozen to the published v1 manuscript.

---

## License

MIT — see [LICENSE](LICENSE). Bundled fonts keep their own licenses.
