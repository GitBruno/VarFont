# Documentation

Research and implementation notes for the **VarFont** stack
(academic manuscript + harnesses — not the product engine).


## Repository map

| Location | What it is |
|----------|------------|
| [`paper/`](../paper/) | Typeset manuscript (`paper.md` → PDF) and [`figures/`](../paper/figures/) |
| [`lib/imvarfont/`](../lib/imvarfont/) | Vendored ImVarFont engine (`morph/` + `gl/`) |
| [`research/`](../research/) | Validation harness, benchmarks, figure scripts |
| **`docs/`** (here) | Companion markdown only |


## In this folder

- [`gpu_variation_morphing.md`](gpu_variation_morphing.md) — implementation notes (companion to the paper)
- [`benchmarks.md`](benchmarks.md) — rendering benchmark methodology and recorded results


## Quick links

- Live demo (GitHub Pages): [`web/`](../web/) → https://gitbruno.github.io/VarFont/
- Run validation: [`research/README.md`](../research/README.md)
- Build the paper: [`paper/README.md`](../paper/README.md)
- Product / Dear ImGui demo: [ImVarFont](https://github.com/GitBruno/ImVarFont)
