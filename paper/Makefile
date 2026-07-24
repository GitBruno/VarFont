# Build the paper with pandoc + a LaTeX engine.
# Run from the repo root: `make -C paper` (image paths are repo-root relative).
#
# Requires pandoc and tectonic (or another LaTeX engine) on PATH — see paper/README.md.
# PANDOC location is overridable:  make -C paper PANDOC=/path/to/pandoc
# PDF engine is overridable:       make -C paper PDF_ENGINE=xelatex

ROOT := ..
BUILD_DIR := paper/_build

PANDOC     ?= pandoc
PDF_ENGINE ?= tectonic

COMMON = paper/paper.md --citeproc \
         --bibliography=paper/references.bib --csl=paper/ieee.csl \
         --resource-path=.:paper:paper/figures \
         -V geometry:margin=1in -V fontsize=10pt \
         -V colorlinks=true -V linkcolor=RoyalBlue -V urlcolor=RoyalBlue \
         -V documentclass=article

.PHONY: all pdf docx html figures check-figures clean check-pandoc check-pdf-engine
all: pdf

PYTHON ?= python3

# Raster figures for the PDF (tectonic cannot use SVG). Needs fontTools + matplotlib;
# hero PNG also needs rsvg-convert, cairosvg, or inkscape.
figures:
	cd $(ROOT) && $(PYTHON) research/tools/make_figures.py
	cd $(ROOT) && $(PYTHON) research/tools/make_hero.py

check-figures:
	@missing=""; \
	for f in hero fig_pipeline fig_bilinear_sheet fig_order2_select \
	         fig_convex_hull_cull fig_quality bench_cull_ab; do \
	  test -f $(ROOT)/paper/figures/$$f.png || missing="$$missing $$f.png"; \
	done; \
	if [ -n "$$missing" ]; then \
	  echo "Missing paper/figures:$$missing"; \
	  echo "Run: make -C paper figures"; \
	  exit 1; \
	fi

check-pandoc:
	@command -v $(PANDOC) >/dev/null 2>&1 || { \
		echo "Error: '$(PANDOC)' not found. Install pandoc — see paper/README.md"; \
		exit 127; \
	}

check-pdf-engine: check-pandoc
	@command -v $(PDF_ENGINE) >/dev/null 2>&1 || { \
		echo "Error: '$(PDF_ENGINE)' not found. Install tectonic (or pass PDF_ENGINE=xelatex) — see paper/README.md"; \
		exit 127; \
	}

# pandoc --pdf-engine=tectonic can fail when it passes a temp outdir that tectonic
# refuses to create (common on WSL). Pipe standalone LaTeX to tectonic stdin instead;
# image paths stay repo-root relative because we run from the repo root.
pdf: check-pdf-engine check-figures
	@mkdir -p $(ROOT)/$(BUILD_DIR)
ifeq ($(PDF_ENGINE),tectonic)
	cd $(ROOT) && $(PANDOC) $(COMMON) -s -t latex | $(PDF_ENGINE) - --outdir $(BUILD_DIR)
	@mv $(ROOT)/$(BUILD_DIR)/texput.pdf $(ROOT)/paper/paper.pdf
else
	cd $(ROOT) && $(PANDOC) $(COMMON) --pdf-engine=$(PDF_ENGINE) -o paper/paper.pdf
endif
	@echo "wrote paper/paper.pdf"

docx: check-pandoc
	cd $(ROOT) && $(PANDOC) $(COMMON) -o paper/paper.docx
	@echo "wrote paper/paper.docx"

html: check-pandoc
	cd $(ROOT) && $(PANDOC) $(COMMON) --standalone --embed-resources -o paper/paper.html
	@echo "wrote paper/paper.html"

clean:
	rm -rf $(ROOT)/$(BUILD_DIR) paper/paper.pdf paper/paper.docx paper/paper.html
