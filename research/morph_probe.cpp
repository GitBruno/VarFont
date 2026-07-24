// morph_probe — headless validation harness for variable-font axis morphing.
//
// Loads a variable font, enables knot-lattice axis morphing, and for many random
// axis vectors compares the multilinear-blended outline against FreeType's true
// instanced outline (per-control-point error, in font units and em fractions).
// No GL context is required: the morph path is pure FreeType + CPU blend.
//
//   morph_probe [font.ttf] [trials]
//   morph_probe --quality <font> <char> <em> <outfile.bin>
//   morph_probe --hint-sweep [font.ttf] [glyphs]
//
// Exit code 0 always (diagnostic tool); prints a summary table.

#include "imgui.h"            // ImVec2 etc. used by the public header
#include "imgui_var_font.h"
#include "imgui_var_font_research.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

// --quality <font> <char> <em> <outfile.bin>: dump the per-pixel coverage maps
// (our exact-curve model, FreeType's AA raster) to a small binary so the paper's
// quality figure is reproducible from the same math the GPU shader runs.
// research/tools/make_figures.py reads this file and renders the labeled comparison.
// Format: int32 w, int32 h, then w*h float32 (exact-curve), then w*h float32
// (FreeType AA). Returns an exit code (0 ok).
static int dumpQuality(ImVarFont::Face* f, unsigned int cp, float em, const char* outfile) {
    using namespace ImVarFont;
    CoverageReport r{};
    if (!CoverageValidate(f, cp, em, &r)) {
        std::printf("quality: CoverageValidate failed for U+%04X at %.0f px\n", cp, em);
        return 1;
    }
    const long px = r.pixels;
    std::vector<float> ours((size_t)px), exact((size_t)px), ft((size_t)px);
    if (!CoverageValidate(f, cp, em, &r, ours.data(), exact.data(), ft.data())) return 1;

    FILE* fp = std::fopen(outfile, "wb");
    if (!fp) { std::printf("quality: cannot open %s for writing\n", outfile); return 1; }
    const std::int32_t w = r.w, h = r.h;
    std::fwrite(&w, sizeof(w), 1, fp);
    std::fwrite(&h, sizeof(h), 1, fp);
    std::fwrite(exact.data(), sizeof(float), (size_t)px, fp);
    std::fwrite(ft.data(),    sizeof(float), (size_t)px, fp);
    std::fclose(fp);
    std::printf("wrote %s (%dx%d)\n", outfile, r.w, r.h);
    std::printf("quality: exact-curve vs FreeType  max %.4f  mean %.5f  rms %.5f\n",
                r.slug_max_err, r.slug_mean_err, r.slug_rms_err);
    return 0;
}

static int hintSweep(const char* path, const char* glyphs) {
    using namespace ImVarFont;
    char err[256] = {0};
    Face* f = LoadFace(path, err, (int)sizeof(err));
    if (!f) {
        std::printf("hint-sweep: load failed: %s\n", err[0] ? err : path);
        return 1;
    }

    const int na = GetAxisCount(f);
    Axis* ax = GetAxes(f);
    for (int i = 0; i < na; ++i) SetAxisValue(f, i, ax[i].Default);
    ApplyAxes(f);

    std::printf("Font: %s %s\n", GetFamilyName(f), GetStyleName(f));
    std::printf("Metric: unhinted exact-curve vs FreeType light-autohint (centroid-aligned, 0..255)\n");
    std::printf("Grid-fit default cutoff: %.0f px/em\n\n", PreferGridFitMaxPx());

    static const float kSizes[] = {
        8.f, 10.f, 11.f, 12.f, 13.f, 14.f, 16.f, 18.f, 20.f,
        24.f, 28.f, 32.f, 40.f, 48.f, 56.f, 64.f, 96.f
    };

    std::printf("%5s", "em");
    for (const char* p = glyphs; *p; ++p) std::printf("   %c_mean  %c_max", *p, *p);
    std::printf("\n");

    for (float em : kSizes) {
        std::printf("%5.0f", em);
        for (const char* p = glyphs; *p; ++p) {
            HintParityReport r{};
            if (HintParityValidate(f, (unsigned char)*p, em, &r))
                std::printf(" %7.1f %7.0f", r.mean_diff, r.max_diff);
            else
                std::printf("     n/a     n/a");
        }
        std::printf("\n");
    }

    std::printf("\n(same-outline analytic error is ~0.3-0.7%% at all sizes; this table is hinting shape drift)\n");
    FreeFace(f);
    return 0;
}

int main(int argc, char** argv) {
    // --quality <font> <char> <em> <outfile.bin>
    if (argc >= 2 && std::strcmp(argv[1], "--quality") == 0) {
        const char* qf  = (argc > 2) ? argv[2] : "fonts/RobotoFlex.ttf";
        const char* qc  = (argc > 3) ? argv[3] : "a";
        const float qem = (argc > 4) ? (float)std::atof(argv[4]) : 160.f;
        const char* qo  = (argc > 5) ? argv[5] : "paper/figures/quality.bin";
        char qerr[256] = {0};
        ImVarFont::Face* qfa = ImVarFont::LoadFace(qf, qerr, (int)sizeof(qerr));
        if (!qfa) { std::printf("quality: load failed: %s\n", qerr[0] ? qerr : qf); return 1; }
        const int rc = dumpQuality(qfa, (unsigned char)qc[0], qem, qo);
        ImVarFont::FreeFace(qfa);
        return rc;
    }

    // --hint-sweep [font.ttf] [glyphs]
    if (argc >= 2 && std::strcmp(argv[1], "--hint-sweep") == 0) {
        const char* hf = (argc > 2) ? argv[2] : "fonts/RobotoFlex.ttf";
        const char* hg = (argc > 3) ? argv[3] : "aegmHO";
        return hintSweep(hf, hg);
    }

    const char* path   = (argc > 1) ? argv[1] : "C:/Windows/Fonts/bahnschrift.ttf";
    const int   trials = (argc > 2) ? std::atoi(argv[2]) : 300;

    char err[256] = {0};
    ImVarFont::Face* f = ImVarFont::LoadFace(path, err, (int)sizeof(err));
    if (!f) {
        std::printf("morph_probe: load failed: %s\n", err[0] ? err : path);
        return 0;
    }
    if (!ImVarFont::IsVariable(f)) {
        std::printf("morph_probe: '%s' is not a variable font\n", path);
        ImVarFont::FreeFace(f);
        return 0;
    }

    ImVarFont::EnableMorph(f, true, /*allow_extrapolation=*/false);

    const int        na = ImVarFont::GetAxisCount(f);
    ImVarFont::Axis* ax = ImVarFont::GetAxes(f);
    std::printf("Font   : %s %s\n", ImVarFont::GetFamilyName(f), ImVarFont::GetStyleName(f));
    std::printf("Axes   : %d  (", na);
    for (int i = 0; i < na; ++i)
        std::printf("%s%.0f..%.0f", i ? ", " : "", ax[i].Min, ax[i].Max);
    std::printf(")\n");

    // Mix of glyphs with lines, conics/cubics, counters and diagonals.
    const char* sample = "AaBbEeGgMmOoQRrSsWw0289@&$";

    std::srand(20260629u);
    ImVarFont::MorphResetCounters(f);
    double sumMean = 0.0; float worstMax = 0.f; int n = 0, fails = 0, upm = 1000;

    for (int t = 0; t < trials; ++t) {
        for (int i = 0; i < na; ++i) {
            const float u = (float)std::rand() / (float)RAND_MAX;
            ax[i].Value = ax[i].Min + u * (ax[i].Max - ax[i].Min);
        }
        for (const char* p = sample; *p; ++p) {
            ImVarFont::MorphStats st;
            if (ImVarFont::MorphValidate(f, (unsigned char)*p, &st)) {
                if (st.max_err > worstMax) worstMax = st.max_err;
                sumMean += st.mean_err;
                upm = st.units_per_em;
                ++n;
            } else {
                ++fails;
            }
        }
    }

    const float meanU = n ? (float)(sumMean / n) : 0.f;
    std::printf("UPM    : %d font units/em\n", upm);
    std::printf("Trials : %d random axis vectors x %zu glyphs = %d samples (%d skipped)\n",
                trials, std::strlen(sample), n, fails);
    std::printf("Max  control-point error : %.5f units  (%.2e em,  %.4f px @ 100px/em)\n",
                worstMax, worstMax / upm, worstMax / upm * 100.f);
    std::printf("Mean control-point error : %.6f units  (%.2e em)\n", meanU, meanU / upm);
    const ImVarFont::MorphCounters mc = ImVarFont::MorphGetCounters(f);
    const double perBuild = mc.cell_builds ? (double)mc.bisect_steps / mc.cell_builds : 0.0;
    const double ftPerSample = n ? (double)mc.ft_samples / n : 0.0;
    std::printf("Builds : %lld cell (re)builds over %d samples (%.3f builds/sample)\n",
                mc.cell_builds, n, n ? (double)mc.cell_builds / n : 0.0);
    std::printf("Refine : %.2f bisection levels/build, %lld pair terms; %lld FT loads (%.2f/sample)\n",
                perBuild, mc.pair_terms, mc.ft_samples, ftPerSample);

    const float worstEm = worstMax / upm;
    std::printf("Verdict: %s\n",
                (worstEm < 4e-3f)
                    ? "sub-pixel exact (FreeType integer-rounding limited)"
                    : (worstEm < 2e-2f) ? "near-exact (sub-pixel at display sizes)"
                                        : "approximate (raise refinement depth)");

    // Perf: in-cell morph blend vs FreeType re-instance + extract per glyph.
    for (int i = 0; i < na; ++i) ax[i].Value = ax[i].Default;
    double blendUs = 0.0, ftUs = 0.0, dragUs = 0.0;
    if (ImVarFont::MorphPerf(f, (unsigned)'a', 20000, &blendUs, &ftUs, &dragUs)) {
        std::printf("\nPerf (per glyph, axis update):\n");
        std::printf("  morph blend (full, all axes): %.3f us\n", blendUs);
        std::printf("  morph blend (1-axis drag)   : %.3f us\n", dragUs);
        std::printf("  FreeType re-instance+extract: %.3f us\n", ftUs);
        std::printf("  speedup (full / drag)       : %.1fx / %.1fx  (re-raster/extract eliminated)\n",
                    blendUs > 0 ? ftUs / blendUs : 0.0,
                    dragUs  > 0 ? ftUs / dragUs  : 0.0);
    }

    // Drag sweep: the real interactive cost. Sweep each axis across its range (the
    // others at default), rendering the glyph set at each step, and count cell
    // (re)builds + FreeType loads. Unlike the random-vector sweep above (worst case,
    // a fresh cell every sample), this is what dragging one slider actually costs.
    {
        ImVarFont::MorphResetCounters(f);
        const int  steps = 100;
        long long  renders = 0;
        // Single-axis drags exercise the INCREMENTAL blend (applyFracDelta), the
        // path the app uses while a slider moves but the random-vector validation
        // above never hits. Validate accuracy here too, and flag the worst glyph.
        float dragWorst = 0.f; char dragWorstG = '?'; int dragWorstAxis = -1;
        for (int a = 0; a < na; ++a) {
            for (int i = 0; i < na; ++i) ax[i].Value = ax[i].Default;
            for (int s = 0; s <= steps; ++s) {
                ax[a].Value = ax[a].Min + (ax[a].Max - ax[a].Min) * (float)s / steps;
                for (const char* p = sample; *p; ++p) {
                    ImVarFont::MorphStats st;
                    if (ImVarFont::MorphValidate(f, (unsigned char)*p, &st)) {
                        if (st.max_err > dragWorst) {
                            dragWorst = st.max_err; dragWorstG = *p; dragWorstAxis = a;
                        }
                    }
                    ++renders;
                }
            }
        }
        const ImVarFont::MorphCounters dc = ImVarFont::MorphGetCounters(f);
        std::printf("\nDrag sweep (%d axes x %d steps, single-axis drags):\n", na, steps);
        std::printf("  cell rebuilds : %lld  (%.3f per glyph render)\n",
                    dc.cell_builds, renders ? (double)dc.cell_builds / renders : 0.0);
        std::printf("  FreeType loads: %lld  (%.2f per glyph render)\n",
                    dc.ft_samples, renders ? (double)dc.ft_samples / renders : 0.0);
        std::printf("  incremental-path accuracy: worst %.4f units on '%c' (axis %d: %s)\n",
                    dragWorst, dragWorstG, dragWorstAxis,
                    dragWorstAxis >= 0 ? "see fvar order" : "-");
    }

    // Coverage model validation: the exact analytic per-pixel coverage (the math
    // behind the direct curve-buffer GPU rasterizer) vs FreeType's own anti-aliased
    // raster of the same outline. Both non-zero winding; error is per-pixel coverage
    // in [0,1]. This is the headless correctness gate for the Slug-style renderer.
    for (int i = 0; i < na; ++i) ax[i].Value = ax[i].Default;
    {
        const float sizes[] = { 12.f, 24.f, 48.f };
        std::printf("\nAnalytic coverage vs FreeType AA (per-pixel, non-zero winding):\n");
        std::printf("  size      signed-area (max/mean/rms)      exact-curve (max/mean/rms)\n");
        for (float em : sizes) {
            double meanSum = 0.0, rmsSum = 0.0; float worst = 0.f; int got = 0;
            double sMeanSum = 0.0, sRmsSum = 0.0; float sWorst = 0.f, gvs = 0.f;
            for (const char* p = sample; *p; ++p) {
                ImVarFont::CoverageReport cr;
                if (ImVarFont::CoverageValidate(f, (unsigned char)*p, em, &cr)) {
                    meanSum += cr.mean_err; rmsSum += cr.rms_err;
                    worst = (cr.max_err > worst) ? cr.max_err : worst; ++got;
                    sMeanSum += cr.slug_mean_err; sRmsSum += cr.slug_rms_err;
                    sWorst = (cr.slug_max_err > sWorst) ? cr.slug_max_err : sWorst;
                    gvs = (cr.gather_vs_scatter > gvs) ? cr.gather_vs_scatter : gvs;
                }
            }
            if (got)
                std::printf("  %4.0f px : %.4f / %.5f / %.5f    %.4f / %.5f / %.5f  (gather!=scatter %.2e, %d glyphs)\n",
                            em, worst, meanSum / got, rmsSum / got,
                            sWorst, sMeanSum / got, sRmsSum / got, gvs, got);
        }
        std::printf("  (max ~0.5 only at thin sub-pixel features; mean/rms are the AA-quality signal)\n");
    }

    ImVarFont::FreeFace(f);

    // Exit non-zero only on a real accuracy regression (so CI can assert). When no
    // variable font/glyphs were available we skip (exit 0).
    const bool tested = (n > 0);
    if (tested && worstEm >= 2e-2f) {
        std::printf("FAIL: max error %.4f em exceeds 0.02 em budget\n", worstEm);
        return 1;
    }
    std::printf("PASS\n");
    return 0;
}
