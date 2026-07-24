#include "slug_cpu.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

namespace slug_cpu {

namespace {

constexpr int kLogBandTextureWidth = 12;
constexpr float kBandEpsilon = 1.f / 1024.f;

int2 CalcBandLoc(int2 glyphLoc, std::uint32_t offset) {
    int2 bandLoc = {glyphLoc.x + (int)offset, glyphLoc.y};
    bandLoc.y += bandLoc.x >> kLogBandTextureWidth;
    bandLoc.x &= (1 << kLogBandTextureWidth) - 1;
    return bandLoc;
}

struct CurveEntry {
    int index;
    float2 p1, p2, p3;
    float maxX, maxY;
    float minY, maxYHull;
    float minX, maxXHull;
};

CurveEntry readCurve(const CurveTexture& tex, int2 curveBase, int i) {
    const int2 loc = {curveBase.x + 2 * i, curveBase.y};
    const float4 t0 = tex.load(loc.x, loc.y);
    const float4 t1 = tex.load(loc.x + 1, loc.y);
    CurveEntry e{};
    e.index = i;
    e.p1 = {t0.x, t0.y};
    e.p2 = {t0.z, t0.w};
    e.p3 = {t1.x, t1.y};
    e.maxX = maxf(maxf(e.p1.x, e.p2.x), e.p3.x);
    e.maxY = maxf(maxf(e.p1.y, e.p2.y), e.p3.y);
    e.minY = minf(minf(e.p1.y, e.p2.y), e.p3.y);
    e.maxYHull = e.maxY;
    e.minX = minf(minf(e.p1.x, e.p2.x), e.p3.x);
    e.maxXHull = e.maxX;
    return e;
}

int2 curveLoc(int2 curveBase, int curveIndex) {
    return {curveBase.x + 2 * curveIndex, curveBase.y};
}

} // namespace

std::uint32_t CalcRootCode(float y1, float y2, float y3) {
    const std::uint32_t i1 = asuint(y1) >> 31U;
    const std::uint32_t i2 = asuint(y2) >> 30U;
    const std::uint32_t i3 = asuint(y3) >> 29U;
    std::uint32_t shift = (i2 & 2U) | (i1 & ~2U);
    shift = (i3 & 4U) | (shift & ~4U);
    return ((0x2E74U >> shift) & 0x0101U);
}

float2 SolveHorizPoly(float4 p12, float2 p3) {
    const float2 a = {p12.x - p12.z * 2.f + p3.x, p12.y - p12.w * 2.f + p3.y};
    const float2 b = {p12.x - p12.z, p12.y - p12.w};
    const float ra = 1.f / a.y;
    const float rb = 0.5f / b.y;
    const float d = std::sqrt(maxf(b.y * b.y - a.y * p12.y, 0.f));
    float t1 = (b.y - d) * ra;
    float t2 = (b.y + d) * ra;
    if (std::fabs(a.y) < 1.f / 65536.f) t1 = t2 = p12.y * rb;
    return {(a.x * t1 - b.x * 2.f) * t1 + p12.x, (a.x * t2 - b.x * 2.f) * t2 + p12.x};
}

float2 SolveVertPoly(float4 p12, float2 p3) {
    const float2 a = {p12.x - p12.z * 2.f + p3.x, p12.y - p12.w * 2.f + p3.y};
    const float2 b = {p12.x - p12.z, p12.y - p12.w};
    const float ra = 1.f / a.x;
    const float rb = 0.5f / b.x;
    const float d = std::sqrt(maxf(b.x * b.x - a.x * p12.x, 0.f));
    float t1 = (b.x - d) * ra;
    float t2 = (b.x + d) * ra;
    if (std::fabs(a.x) < 1.f / 65536.f) t1 = t2 = p12.x * rb;
    return {(a.y * t1 - b.y * 2.f) * t1 + p12.y, (a.y * t2 - b.y * 2.f) * t2 + p12.y};
}

float CalcCoverage(float xcov, float ycov, float xwgt, float ywgt, int flags) {
    float coverage = maxf(std::fabs(xcov * xwgt + ycov * ywgt) / maxf(xwgt + ywgt, 1.f / 65536.f),
                          minf(std::fabs(xcov), std::fabs(ycov)));
    if ((flags & 0x1000) == 0)
        coverage = saturate(coverage);
    else
        coverage = 1.f - std::fabs(1.f - frac(coverage * 0.5f) * 2.f);
    return coverage;
}

bool SlugCullHoriz(float4 p12, float2 p3, float halfPixelY, float pixelsPerEmX) {
    const float minY = minf(minf(p12.y, p12.w), p3.y);
    const float maxY = maxf(maxf(p12.y, p12.w), p3.y);
    if (maxY < -halfPixelY || minY > halfPixelY) return true;
    if (maxf(maxf(p12.x, p12.z), p3.x) * pixelsPerEmX < -0.5f) return true;
    return false;
}

bool SlugCullVert(float4 p12, float2 p3, float halfPixelX, float pixelsPerEmY) {
    const float minX = minf(minf(p12.x, p12.z), p3.x);
    const float maxX = maxf(maxf(p12.x, p12.z), p3.x);
    if (maxX < -halfPixelX || minX > halfPixelX) return true;
    if (maxf(maxf(p12.y, p12.w), p3.y) * pixelsPerEmY < -0.5f) return true;
    return false;
}

float SlugRender(const CurveTexture& curveData, const BandTexture& bandData,
                 float2 renderCoord, float2 emsPerPixel,
                 float4 bandTransform, int4 glyphData,
                 SlugPerfStats* stats) {
    const float2 pixelsPerEm = {1.f / emsPerPixel.x, 1.f / emsPerPixel.y};

    int2 bandMax = {glyphData.z, glyphData.w & 0xFF};
    int2 bandIndex = {
        (int)maxf(0.f, minf((float)bandMax.x, renderCoord.x * bandTransform.x + bandTransform.z)),
        (int)maxf(0.f, minf((float)bandMax.y, renderCoord.y * bandTransform.y + bandTransform.w))};

    const int2 glyphLoc = {glyphData.x, glyphData.y};

    float xcov = 0.f, xwgt = 0.f;

    const uint2 hbandData = bandData.load(glyphLoc.x + bandIndex.y, glyphLoc.y);
    const int2 hbandLoc = CalcBandLoc(glyphLoc, hbandData.y);

    for (int curveIndex = 0; curveIndex < (int)hbandData.x; ++curveIndex) {
        if (stats) ++stats->horiz_loop_iters;
        const uint2 loc = bandData.load(hbandLoc.x + curveIndex, hbandLoc.y);
        const int2 curveLoc = {(int)loc.x, (int)loc.y};
        float4 p12 = curveData.load(curveLoc.x, curveLoc.y);
        p12.x -= renderCoord.x; p12.y -= renderCoord.y;
        p12.z -= renderCoord.x; p12.w -= renderCoord.y;
        float4 p3t = curveData.load(curveLoc.x + 1, curveLoc.y);
        float2 p3 = {p3t.x, p3t.y};
        p3.x -= renderCoord.x; p3.y -= renderCoord.y;

        if (maxf(maxf(p12.x, p12.z), p3.x) * pixelsPerEm.x < -0.5f) break;

        const std::uint32_t code = CalcRootCode(p12.y, p12.w, p3.y);
        if (code != 0U) {
            float2 r = SolveHorizPoly(p12, p3);
            r.x *= pixelsPerEm.x; r.y *= pixelsPerEm.x;
            if ((code & 1U) != 0U) {
                xcov += saturate(r.x + 0.5f);
                xwgt = maxf(xwgt, saturate(1.f - std::fabs(r.x) * 2.f));
            }
            if (code > 1U) {
                xcov -= saturate(r.y + 0.5f);
                xwgt = maxf(xwgt, saturate(1.f - std::fabs(r.y) * 2.f));
            }
        }
    }

    float ycov = 0.f, ywgt = 0.f;

    const uint2 vbandData = bandData.load(glyphLoc.x + bandMax.y + 1 + bandIndex.x, glyphLoc.y);
    const int2 vbandLoc = CalcBandLoc(glyphLoc, vbandData.y);

    for (int curveIndex = 0; curveIndex < (int)vbandData.x; ++curveIndex) {
        if (stats) ++stats->vert_loop_iters;
        const uint2 loc = bandData.load(vbandLoc.x + curveIndex, vbandLoc.y);
        const int2 cLoc = {(int)loc.x, (int)loc.y};
        float4 p12 = curveData.load(cLoc.x, cLoc.y);
        p12.x -= renderCoord.x; p12.y -= renderCoord.y;
        p12.z -= renderCoord.x; p12.w -= renderCoord.y;
        float4 p3t = curveData.load(cLoc.x + 1, cLoc.y);
        float2 p3 = {p3t.x, p3t.y};
        p3.x -= renderCoord.x; p3.y -= renderCoord.y;

        if (maxf(maxf(p12.y, p12.w), p3.y) * pixelsPerEm.y < -0.5f) break;

        const std::uint32_t code = CalcRootCode(p12.x, p12.z, p3.x);
        if (code != 0U) {
            float2 r = SolveVertPoly(p12, p3);
            r.x *= pixelsPerEm.y; r.y *= pixelsPerEm.y;
            if ((code & 1U) != 0U) {
                ycov -= saturate(r.x + 0.5f);
                ywgt = maxf(ywgt, saturate(1.f - std::fabs(r.x) * 2.f));
            }
            if (code > 1U) {
                ycov += saturate(r.y + 0.5f);
                ywgt = maxf(ywgt, saturate(1.f - std::fabs(r.y) * 2.f));
            }
        }
    }

    return CalcCoverage(xcov, ycov, xwgt, ywgt, glyphData.w);
}

float SlugRenderNoBands(const CurveTexture& curveData, int2 curveBase, int curveCount,
                        float2 renderCoord, float2 emsPerPixel, int flags, bool cull,
                        SlugPerfStats* stats) {
    const float2 pixelsPerEm = {1.f / emsPerPixel.x, 1.f / emsPerPixel.y};
    const float halfPixelY = 0.5f * emsPerPixel.y;
    const float halfPixelX = 0.5f * emsPerPixel.x;

    float xcov = 0.f, xwgt = 0.f;

    for (int curveIndex = 0; curveIndex < curveCount; ++curveIndex) {
        if (stats) ++stats->horiz_loop_iters;
        const int2 cLoc = curveLoc(curveBase, curveIndex);
        float4 p12 = curveData.load(cLoc.x, cLoc.y);
        p12.x -= renderCoord.x; p12.y -= renderCoord.y;
        p12.z -= renderCoord.x; p12.w -= renderCoord.y;
        float4 p3t = curveData.load(cLoc.x + 1, cLoc.y);
        float2 p3 = {p3t.x, p3t.y};
        p3.x -= renderCoord.x; p3.y -= renderCoord.y;

        if (cull && SlugCullHoriz(p12, p3, halfPixelY, pixelsPerEm.x)) continue;

        const std::uint32_t code = CalcRootCode(p12.y, p12.w, p3.y);
        if (code != 0U) {
            float2 r = SolveHorizPoly(p12, p3);
            r.x *= pixelsPerEm.x; r.y *= pixelsPerEm.x;
            if ((code & 1U) != 0U) {
                xcov += saturate(r.x + 0.5f);
                xwgt = maxf(xwgt, saturate(1.f - std::fabs(r.x) * 2.f));
            }
            if (code > 1U) {
                xcov -= saturate(r.y + 0.5f);
                xwgt = maxf(xwgt, saturate(1.f - std::fabs(r.y) * 2.f));
            }
        }
    }

    float ycov = 0.f, ywgt = 0.f;

    for (int curveIndex = 0; curveIndex < curveCount; ++curveIndex) {
        if (stats) ++stats->vert_loop_iters;
        const int2 cLoc = curveLoc(curveBase, curveIndex);
        float4 p12 = curveData.load(cLoc.x, cLoc.y);
        p12.x -= renderCoord.x; p12.y -= renderCoord.y;
        p12.z -= renderCoord.x; p12.w -= renderCoord.y;
        float4 p3t = curveData.load(cLoc.x + 1, cLoc.y);
        float2 p3 = {p3t.x, p3t.y};
        p3.x -= renderCoord.x; p3.y -= renderCoord.y;

        if (cull && SlugCullVert(p12, p3, halfPixelX, pixelsPerEm.y)) continue;

        const std::uint32_t code = CalcRootCode(p12.x, p12.z, p3.x);
        if (code != 0U) {
            float2 r = SolveVertPoly(p12, p3);
            r.x *= pixelsPerEm.y; r.y *= pixelsPerEm.y;
            if ((code & 1U) != 0U) {
                ycov -= saturate(r.x + 0.5f);
                ywgt = maxf(ywgt, saturate(1.f - std::fabs(r.x) * 2.f));
            }
            if (code > 1U) {
                ycov += saturate(r.y + 0.5f);
                ywgt = maxf(ywgt, saturate(1.f - std::fabs(r.y) * 2.f));
            }
        }
    }

    return CalcCoverage(xcov, ycov, xwgt, ywgt, flags);
}

GlyphBands buildBands(const CurveTexture& curves, int2 curveBase, int curveCount,
                      int numHBands, int numVBands,
                      float y0, float y1, float x0, float x1) {
    GlyphBands g{};
    g.curveBase = curveBase;
    g.curveCount = curveCount;
    g.glyphLoc = {0, 0};
    g.bandMax = {numVBands - 1, numHBands - 1};
    g.bandTransform = {(float)numVBands / (x1 - x0), (float)numHBands / (y1 - y0),
                       -x0 * (float)numVBands / (x1 - x0), -y0 * (float)numHBands / (y1 - y0)};

    std::vector<CurveEntry> all;
    all.reserve((size_t)curveCount);
    for (int i = 0; i < curveCount; ++i)
        all.push_back(readCurve(curves, curveBase, i));

    BandTexture bands{4096};
    int listX = 64;

    auto bandYRange = [&](int bi) {
        const float t0 = y0 + (y1 - y0) * (float)bi / (float)numHBands;
        const float t1 = y0 + (y1 - y0) * (float)(bi + 1) / (float)numHBands;
        return std::pair<float, float>{t0 - kBandEpsilon, t1 + kBandEpsilon};
    };
    auto bandXRange = [&](int bi) {
        const float t0 = x0 + (x1 - x0) * (float)bi / (float)numVBands;
        const float t1 = x0 + (x1 - x0) * (float)(bi + 1) / (float)numVBands;
        return std::pair<float, float>{t0 - kBandEpsilon, t1 + kBandEpsilon};
    };

    for (int bi = 0; bi < numHBands; ++bi) {
        const auto [by0, by1] = bandYRange(bi);
        std::vector<CurveEntry> inBand;
        for (const auto& c : all) {
            if (c.maxYHull >= by0 && c.minY <= by1)
                inBand.push_back(c);
        }
        std::sort(inBand.begin(), inBand.end(),
                  [](const CurveEntry& a, const CurveEntry& b) { return a.maxX > b.maxX; });

        const std::uint32_t offset = (std::uint32_t)listX;
        const int2 hbandLoc = CalcBandLoc(g.glyphLoc, offset);
        for (size_t i = 0; i < inBand.size(); ++i) {
            const int2 loc = curveLoc(curveBase, inBand[i].index);
            bands.store(hbandLoc.x + (int)i, hbandLoc.y, {(std::uint32_t)loc.x, (std::uint32_t)loc.y});
        }
        bands.store(g.glyphLoc.x + bi, g.glyphLoc.y,
                    {(std::uint32_t)inBand.size(), offset});
        listX += (int)inBand.size() + 1;
    }

    const int vHeaderBase = g.glyphLoc.x + numHBands;
    for (int bi = 0; bi < numVBands; ++bi) {
        const auto [bx0, bx1] = bandXRange(bi);
        std::vector<CurveEntry> inBand;
        for (const auto& c : all) {
            if (c.maxXHull >= bx0 && c.minX <= bx1)
                inBand.push_back(c);
        }
        std::sort(inBand.begin(), inBand.end(),
                  [](const CurveEntry& a, const CurveEntry& b) { return a.maxY > b.maxY; });

        const std::uint32_t offset = (std::uint32_t)listX;
        const int2 vbandLoc = CalcBandLoc(g.glyphLoc, offset);
        for (size_t i = 0; i < inBand.size(); ++i) {
            const int2 loc = curveLoc(curveBase, inBand[i].index);
            bands.store(vbandLoc.x + (int)i, vbandLoc.y, {(std::uint32_t)loc.x, (std::uint32_t)loc.y});
        }
        bands.store(vHeaderBase + bi, g.glyphLoc.y,
                    {(std::uint32_t)inBand.size(), offset});
        listX += (int)inBand.size() + 1;
    }

    g.bands = std::move(bands);
    return g;
}

} // namespace slug_cpu
