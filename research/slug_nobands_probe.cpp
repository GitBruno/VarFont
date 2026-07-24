// slug_nobands_probe — CPU parity tests for SlugPixelShaderNoBands.hlsl
//
//   slug_nobands_probe              run all tests
//   slug_nobands_probe --cull       cull on vs off only
//   slug_nobands_probe --bands      banded vs no-bands only
//
// Exit 0 if all tests pass, 1 otherwise. No GL / FreeType required.

#include "slug_cpu.h"

#include <cstdio>
#include <cmath>
#include <cstring>

using namespace slug_cpu;

static int g_failures = 0;

static void expect(const char* name, bool ok, const char* detail = "") {
    if (ok)
        std::printf("  PASS  %s\n", name);
    else {
        std::printf("  FAIL  %s%s%s\n", name, detail[0] ? " — " : "", detail);
        ++g_failures;
    }
}

static void compareGrid(const char* name,
                        const CurveTexture& curves,
                        const BandTexture* bands,
                        const GlyphBands* glyph,
                        int curveCount,
                        float2 emsPerPixel,
                        bool useBandsAsRef) {
    const float x0 = 0.05f, x1 = 0.95f, y0 = 0.05f, y1 = 0.95f;
    const float step = 0.02f;
    float maxDiff = 0.f;
    int samples = 0;
    int mismatches = 0;

    for (float y = y0; y <= y1 + 1e-6f; y += step) {
        for (float x = x0; x <= x1 + 1e-6f; x += step) {
            const float2 rc = {x, y};
            const float nobands = SlugRenderNoBands(curves, {0, 0}, curveCount, rc, emsPerPixel, 0, true);
            float ref = 0.f;
            if (useBandsAsRef && bands && glyph) {
                ref = SlugRender(curves, *bands, rc, emsPerPixel, glyph->bandTransform,
                                 {glyph->glyphLoc.x, glyph->glyphLoc.y, glyph->bandMax.x, glyph->bandMax.y});
            } else {
                ref = SlugRenderNoBands(curves, {0, 0}, curveCount, rc, emsPerPixel, 0, false);
            }
            const float d = std::fabs(nobands - ref);
            maxDiff = maxf(maxDiff, d);
            if (d > 1e-5f) ++mismatches;
            ++samples;
        }
    }

    char buf[128];
    std::snprintf(buf, sizeof(buf), "max diff %.2e over %d samples (%d mismatches)", maxDiff, samples, mismatches);
    expect(name, mismatches == 0, buf);
}

static void testCullIdentity() {
    std::printf("cull on vs off\n");
    CurveTexture curves;
    curves.pushCurve(0, {0.2f, 0.2f}, {0.5f, 0.8f}, {0.8f, 0.2f});
    curves.pushCurve(0, {0.8f, 0.2f}, {0.5f, 0.5f}, {0.2f, 0.8f});
    curves.pushCurve(0, {0.2f, 0.8f}, {0.35f, 0.9f}, {0.5f, 0.75f});
    const float2 ems = {1.f / 48.f, 1.f / 48.f};
    compareGrid("3-curve fixture", curves, nullptr, nullptr, 3, ems, false);
}

static void testBandParity(int numCurves, int numHBands, int numVBands) {
    CurveTexture curves;
    // Simple closed-ish contour pieces in unit em square
    curves.pushCurve(0, {0.1f, 0.1f}, {0.5f, 0.05f}, {0.9f, 0.1f});
    curves.pushCurve(0, {0.9f, 0.1f}, {0.95f, 0.5f}, {0.9f, 0.9f});
    curves.pushCurve(0, {0.9f, 0.9f}, {0.5f, 0.95f}, {0.1f, 0.9f});
    curves.pushCurve(0, {0.1f, 0.9f}, {0.05f, 0.5f}, {0.1f, 0.1f});
    curves.pushCurve(0, {0.3f, 0.35f}, {0.5f, 0.55f}, {0.7f, 0.35f});

    const int n = numCurves > 0 ? numCurves : 5;
    const GlyphBands g = buildBands(curves, {0, 0}, n, numHBands, numVBands);
    const float2 ems = {1.f / 64.f, 1.f / 64.f};

    char label[64];
    std::snprintf(label, sizeof(label), "%d curves, %dx%d bands", n, numHBands, numVBands);
    compareGrid(label, curves, &g.bands, &g, n, ems, true);
}

static void testBandParitySuite() {
    std::printf("banded SlugRender vs SlugRenderNoBands\n");
    testBandParity(1, 2, 2);
    testBandParity(3, 4, 4);
    testBandParity(5, 8, 8);
}

int main(int argc, char** argv) {
    bool runCull = true, runBands = true;
    if (argc > 1) {
        runCull = runBands = false;
        for (int i = 1; i < argc; ++i) {
            if (std::strcmp(argv[i], "--cull") == 0) runCull = true;
            if (std::strcmp(argv[i], "--bands") == 0) runBands = true;
        }
    }

    std::printf("slug_nobands_probe\n\n");
    if (runCull) {
        testCullIdentity();
        std::printf("\n");
    }
    if (runBands) {
        testBandParitySuite();
        std::printf("\n");
    }

    if (g_failures == 0)
        std::printf("ALL PASS\n");
    else
        std::printf("%d FAILED\n", g_failures);

    return g_failures == 0 ? 0 : 1;
}
