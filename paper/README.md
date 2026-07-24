# Paper build

The manuscript is written in Markdown (`paper.md`) and built to PDF with
[pandoc](https://pandoc.org) + a LaTeX engine, following the
[markdown-for-manuscripts](https://danieljhocking.wordpress.com/2014/12/09/writing-scientific-papers-using-markdown/)
workflow. Citations live in `references.bib`; the citation style is `ieee.csl`.

## Prerequisites

Install **pandoc** and **tectonic** (recommended PDF engine) on your `PATH`:

| Platform | Install |
| -------- | ------- |
| **Linux (Debian/Ubuntu)** | `sudo apt install pandoc` then install [tectonic](https://tectonic-typesetting.github.io) (or `cargo install tectonic`) |
| **macOS** | `brew install pandoc tectonic` |
| **Windows** | `winget install JohnMacFarlane.Pandoc` and `winget install tectonic-typesetting.tectonic` (or [releases](https://github.com/tectonic-typesetting/tectonic/releases)) |

Tectonic is self-contained: the first PDF build may download LaTeX packages (network required).

PDF builds pipe standalone LaTeX from pandoc into `tectonic` (rather than `pandoc --pdf-engine=tectonic`), which avoids a fragile temp-directory interaction on WSL/Linux. Intermediate files land in `paper/_build/` (git-ignored).

To use a full TeX distribution instead of tectonic:

```bash
make -C paper PDF_ENGINE=xelatex
```

## Build

```bash
# Linux / macOS / WSL / MSYS2
make -C paper                   # -> paper/paper.pdf
make -C paper docx
make -C paper html
```

```powershell
# Windows (PowerShell)
pwsh paper/build.ps1            # -> paper/paper.pdf
pwsh paper/build.ps1 -Format docx
pwsh paper/build.ps1 -Format html
```

Image paths in `paper.md` are **repo-root relative** (e.g.
`paper/figures/hero.png`) because pandoc/tectonic run from the repository root.

Regenerate raster figures before building the PDF:

```bash
make -C paper figures    # -> paper/figures/*.png (+ hero.svg)
make -C paper            # -> paper/paper.pdf
```

`make_figures.py` needs matplotlib (+ numpy for the quality figure).
`make_hero.py` writes `hero.svg` and rasterizes `hero.png` via **rsvg-convert**
(WSL: `sudo apt install librsvg2-bin`), **cairosvg** (`pip install cairosvg`),
or inkscape.
The README hero GIF: `python research/tools/make_readme_gif.py`.
Hinting crossover numbers in the Limitations section come from
`research/morph_probe --hint-sweep fonts/RobotoFlex.ttf`.

## Distribution

**Committed artifact:** `paper/paper.pdf` is tracked in git so readers can open the
paper without installing pandoc/tectonic. Rebuild after manuscript or figure changes,
then commit the updated PDF with the source edits.

**Future — GitHub Pages:** host a browser-readable version (HTML preferred over inline
PDF for navigation and mobile). Planned approach:

1. `make -C paper html` → standalone `paper/paper.html` (`--embed-resources`).
2. Copy or symlink to `docs/index.html` (or deploy via a `gh-pages` branch / GitHub
   Action on push to `main`).
3. Enable **Settings → Pages → Deploy from branch** (`main` / `/docs`) or workflow
   `peaceiris/actions-gh-pages`.

Until that is wired up, the PDF link in the repo README is the canonical reader entry
point.
