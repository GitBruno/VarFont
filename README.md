# VarFont

![preview](paper/figures/readme_hero.gif)

Dragging a variable-font axis usually re-instances every glyph and rebuilds the
atlas. This repo shows how to avoid that: **knot-lattice morphing** turns an
axis change into a cheap blend (and a GPU uniform update), with analytic
coverage that stays close to FreeType.

What you get here is the **proof stack** — the paper, numbers, and harnesses that
back the claim. To drop the technique into an app, use
[**ImVarFont**](https://github.com/GitBruno/ImVarFont).

| Path | Purpose |
|------|---------|
| [`paper/`](paper/) | Manuscript → [`paper.pdf`](paper/paper.pdf), figures, citations |
| [`lib/imvarfont/`](lib/imvarfont/) | Engine sources for harness builds |
| [`research/`](research/) | `morph_probe`, `bench`, figure tools |
| [`docs/`](docs/) | Implementation notes and benchmarks |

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

---

## License

MIT — see [LICENSE](LICENSE). Bundled fonts keep their own licenses.