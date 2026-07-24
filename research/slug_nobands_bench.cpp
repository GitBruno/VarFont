// slug_nobands_bench — CPU timing: banded SlugRender vs SlugRenderNoBands
//
// Models Eric's SlugPixelShader.hlsl (bands) vs SlugPixelShaderNoBands.hlsl.
// Relative ratios are what matter for the PR; GPU absolute times will differ.
//
//   slug_nobands_bench

#include "slug_cpu.h"

#include <chrono>
#include <cstdio>
#include <cmath>
#include <vector>

using namespace slug_cpu;
using Clock = std::chrono::high_resolution_clock;

static void fillGlyphCurves(CurveTexture& curves, int n) {
    curves.clear();
    // Closed frame (4 curves) + interior curves spread across the em square.
    curves.pushCurve(0, {0.08f, 0.08f}, {0.50f, 0.02f}, {0.92f, 0.08f});
    curves.pushCurve(0, {0.92f, 0.08f}, {0.98f, 0.50f}, {0.92f, 0.92f});
    curves.pushCurve(0, {0.92f, 0.92f}, {0.50f, 0.98f}, {0.08f, 0.92f});
    curves.pushCurve(0, {0.08f, 0.92f}, {0.02f, 0.50f}, {0.08f, 0.08f});
    for (int i = 4; i < n; ++i) {
        const float u = (float)(i - 4) / (float)(n - 4 + 1);
        const float v = std::fmod(u * 7.13f, 1.f);
        const float x0 = 0.15f + 0.70f * u;
        const float y0 = 0.15f + 0.70f * v;
        const float x1 = x0 + 0.08f * std::cos(u * 12.f);
        const float y1 = y0 + 0.08f * std::sin(v * 11.f);
        const float x2 = x0 + 0.12f * std::cos(v * 9.f);
        const float y2 = y0 + 0.12f * std::sin(u * 8.f);
        curves.pushCurve(0, {x0, y0}, {x1, y1}, {x2, y2});
    }
}

struct BenchResult {
    double ns_per_pixel = 0.;
    double avg_horiz_iters = 0.;
    double avg_vert_iters  = 0.;
};

static BenchResult benchBanded(const CurveTexture& curves, const GlyphBands& g,
                               float2 emsPerPixel, int gridN) {
    const float x0 = 0.05f, x1 = 0.95f, y0 = 0.05f, y1 = 0.95f;
    const float step = (x1 - x0) / (float)(gridN - 1);
    const int4 glyph = {g.glyphLoc.x, g.glyphLoc.y, g.bandMax.x, g.bandMax.y};

    // Warmup
    for (int j = 0; j < gridN; ++j) {
        for (int i = 0; i < gridN; ++i) {
            float2 rc = {x0 + step * (float)i, y0 + step * (float)j};
            (void)SlugRender(curves, g.bands, rc, emsPerPixel, g.bandTransform, glyph, nullptr);
        }
    }

    long long total_iters_h = 0, total_iters_v = 0;
    const auto t0 = Clock::now();
    for (int rep = 0; rep < 8; ++rep) {
        for (int j = 0; j < gridN; ++j) {
            for (int i = 0; i < gridN; ++i) {
                float2 rc = {x0 + step * (float)i, y0 + step * (float)j};
                SlugPerfStats st{};
                (void)SlugRender(curves, g.bands, rc, emsPerPixel, g.bandTransform, glyph, &st);
                total_iters_h += st.horiz_loop_iters;
                total_iters_v += st.vert_loop_iters;
            }
        }
    }
    const auto t1 = Clock::now();
    const int pixels = gridN * gridN * 8;
    BenchResult r{};
    r.ns_per_pixel = (double)std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()
                     / (double)pixels;
    r.avg_horiz_iters = (double)total_iters_h / (double)pixels;
    r.avg_vert_iters  = (double)total_iters_v / (double)pixels;
    return r;
}

static BenchResult benchNoBands(const CurveTexture& curves, int curveCount,
                                float2 emsPerPixel, int gridN, bool cull) {
    const float x0 = 0.05f, x1 = 0.95f, y0 = 0.05f, y1 = 0.95f;
    const float step = (x1 - x0) / (float)(gridN - 1);

    for (int j = 0; j < gridN; ++j) {
        for (int i = 0; i < gridN; ++i) {
            float2 rc = {x0 + step * (float)i, y0 + step * (float)j};
            (void)SlugRenderNoBands(curves, {0, 0}, curveCount, rc, emsPerPixel, 0, cull, nullptr);
        }
    }

    long long total_iters_h = 0, total_iters_v = 0;
    const auto t0 = Clock::now();
    for (int rep = 0; rep < 8; ++rep) {
        for (int j = 0; j < gridN; ++j) {
            for (int i = 0; i < gridN; ++i) {
                float2 rc = {x0 + step * (float)i, y0 + step * (float)j};
                SlugPerfStats st{};
                (void)SlugRenderNoBands(curves, {0, 0}, curveCount, rc, emsPerPixel, 0, cull, &st);
                total_iters_h += st.horiz_loop_iters;
                total_iters_v += st.vert_loop_iters;
            }
        }
    }
    const auto t1 = Clock::now();
    const int pixels = gridN * gridN * 8;
    BenchResult r{};
    r.ns_per_pixel = (double)std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()
                     / (double)pixels;
    r.avg_horiz_iters = (double)total_iters_h / (double)pixels;
    r.avg_vert_iters  = (double)total_iters_v / (double)pixels;
    return r;
}

int main() {
    const int gridN = 45;   // ~2025 sample points per pass
    const float2 ems = {1.f / 48.f, 1.f / 48.f};  // ~48 px/em

    static const int kCurveCounts[] = {8, 16, 32, 64, 96};
    static const int kBandCounts[]  = {4, 8, 16};

    std::printf("slug_nobands_bench (CPU port of Eric's dual-ray Slug shaders)\n");
    std::printf("grid %dx%d, emsPerPixel=(%.4f,%.4f), 8 repeats\n\n", gridN, gridN, ems.x, ems.y);
    std::printf("%5s %5s | %10s %10s %6s | %8s %8s %8s %6s\n",
                "curves", "bands", "ns/pix band", "ns/pix NB", "ratio",
                "iterH-B", "iterV-B", "iterH-NB", "iterV-NB");
    std::printf("%s\n", "----- ----- | ---------- ---------- ------ | "
                         "-------- -------- -------- ------");

    for (int n : kCurveCounts) {
        CurveTexture curves;
        fillGlyphCurves(curves, n);

        for (int bands : kBandCounts) {
            if (bands > n) continue;
            const GlyphBands g = buildBands(curves, {0, 0}, n, bands, bands);
            const BenchResult banded = benchBanded(curves, g, ems, gridN);
            const BenchResult nobands = benchNoBands(curves, n, ems, gridN, true);
            const double ratio = nobands.ns_per_pixel / banded.ns_per_pixel;

            std::printf("%5d %5d | %10.0f %10.0f %5.2fx | %8.2f %8.2f %8.2f %8.2f\n",
                        n, bands,
                        banded.ns_per_pixel, nobands.ns_per_pixel, ratio,
                        banded.avg_horiz_iters, banded.avg_vert_iters,
                        nobands.avg_horiz_iters, nobands.avg_vert_iters);
        }
    }

    std::printf("\nNB = SlugRenderNoBands + hull cull. ratio = NB / banded.\n");
    std::printf("iter* = mean curve loop iterations per pixel (H and V passes).\n");
    std::printf("Note: no-bands always iterates all curves per pass (cull skips root math only).\n");
    return 0;
}
