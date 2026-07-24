// CPU port of Eric Lengyel's banded Slug dual-ray shader (SlugPixelShader.hlsl)
// and of ImVarFont's no-bands + hull-cull variant (SlugRenderNoBands), matching
// our optional SlugPixelShaderNoBands.hlsl PR file (dual-ray, not kCurveFS).

#pragma once

#include <cstdint>
#include <cstring>
#include <cmath>
#include <vector>

namespace slug_cpu {

struct float2 { float x = 0, y = 0; };
struct float4 { float x = 0, y = 0, z = 0, w = 0; };
struct int2 { int x = 0, y = 0; };
struct int4 { int x = 0, y = 0, z = 0, w = 0; };
struct uint2 { std::uint32_t x = 0, y = 0; };

inline float saturate(float v) { return v < 0.f ? 0.f : (v > 1.f ? 1.f : v); }
inline float frac(float v) { return v - std::floor(v); }
inline float maxf(float a, float b) { return a > b ? a : b; }
inline float minf(float a, float b) { return a < b ? a : b; }

inline std::uint32_t asuint(float f) {
    std::uint32_t u;
    std::memcpy(&u, &f, sizeof(u));
    return u;
}

// 2D curve texture: texels hold Vec4, addressed as (x, y).
class CurveTexture {
public:
    explicit CurveTexture(int width = 4096) : width_(width) {}

    void clear() { texels_.clear(); }

    int2 addCurve(float2 p1, float2 p2, float2 p3, int row = 0) {
        const int x0 = curveCount(row) * 2;
        ensure(x0 + 1, row);
        texels_[index(x0, row)] = {p1.x, p1.y, p2.x, p2.y};
        texels_[index(x0 + 1, row)] = {p3.x, p3.y, 0.f, 0.f};
        return {x0, row};
    }

    int curveCount(int row = 0) const {
        int n = 0;
        while (index(n * 2, row) < (int)texels_.size()) {
            if (texels_[index(n * 2, row)].x == 0.f && texels_[index(n * 2, row)].y == 0.f && n > 0)
                break;
            ++n;
        }
        // Count from stored curves: scan until empty slot after last add is unreliable;
        // track via rows_ instead.
        (void)row;
        return 0;
    }

    float4 load(int x, int y) const { return texels_.at(index(x, y)); }

    int width() const { return width_; }

    int curvesOnRow(int row) const {
        if (row < 0 || row >= (int)rowCounts_.size()) return 0;
        return rowCounts_[row];
    }

    int2 curveBase(int row = 0) const { return {0, row}; }

    void beginRow(int row) {
        if (row >= (int)rowCounts_.size()) rowCounts_.resize(row + 1, 0);
    }

    void pushCurve(int row, float2 p1, float2 p2, float2 p3) {
        beginRow(row);
        const int x0 = rowCounts_[row] * 2;
        ensure(x0 + 1, row);
        texels_[index(x0, row)] = {p1.x, p1.y, p2.x, p2.y};
        texels_[index(x0 + 1, row)] = {p3.x, p3.y, 0.f, 0.f};
        ++rowCounts_[row];
    }

private:
    int width_;
    std::vector<float4> texels_;
    std::vector<int> rowCounts_;

    int index(int x, int y) const { return y * width_ + x; }

    void ensure(int x, int y) {
        const int need = index(x, y) + 1;
        if ((int)texels_.size() < need) texels_.resize(need);
        if (y >= (int)rowCounts_.size()) rowCounts_.resize(y + 1, 0);
    }
};

// Band texture: each texel holds uint2 in .xy (stored as uint32 pairs).
class BandTexture {
public:
    explicit BandTexture(int width = 4096) : width_(width) {}

    void clear() { cells_.clear(); }

    uint2 load(int x, int y) const {
        const int i = y * width_ + x;
        if (i < 0 || i >= (int)cells_.size()) return {};
        return cells_[i];
    }

    void store(int x, int y, uint2 v) {
        const int i = index(x, y);
        cells_[i] = v;
    }

    int width() const { return width_; }

private:
    int width_;
    std::vector<uint2> cells_;

    int index(int x, int y) {
        const int i = y * width_ + x;
        if ((int)cells_.size() <= i) cells_.resize(i + 1);
        return i;
    }
};

struct GlyphBands {
    int2 glyphLoc{0, 0};
    int2 bandMax{0, 0};       // max vertical band index (z), max horizontal (w low byte)
    float4 bandTransform{};   // scale.xy, offset.zw
    int flags = 0;
    int curveCount = 0;
    int2 curveBase{0, 0};
    BandTexture bands;
};

// Build equal-thickness bands over [y0,y1] and [x0,x1] for curves on curveBase row.
GlyphBands buildBands(const CurveTexture& curves, int2 curveBase, int curveCount,
                      int numHBands, int numVBands,
                      float y0 = 0.f, float y1 = 1.f, float x0 = 0.f, float x1 = 1.f);

std::uint32_t CalcRootCode(float y1, float y2, float y3);
float2 SolveHorizPoly(float4 p12, float2 p3);
float2 SolveVertPoly(float4 p12, float2 p3);
float CalcCoverage(float xcov, float ycov, float xwgt, float ywgt, int flags);

bool SlugCullHoriz(float4 p12, float2 p3, float halfPixelY, float pixelsPerEmX);
bool SlugCullVert(float4 p12, float2 p3, float halfPixelX, float pixelsPerEmY);

// Loop-iteration counts (one increment per curve index visited in each pass).
struct SlugPerfStats {
    int horiz_loop_iters = 0;
    int vert_loop_iters  = 0;
};

float SlugRender(const CurveTexture& curveData, const BandTexture& bandData,
                 float2 renderCoord, float2 emsPerPixel,
                 float4 bandTransform, int4 glyphData,
                 SlugPerfStats* stats = nullptr);

float SlugRenderNoBands(const CurveTexture& curveData, int2 curveBase, int curveCount,
                        float2 renderCoord, float2 emsPerPixel, int flags, bool cull = true,
                        SlugPerfStats* stats = nullptr);

} // namespace slug_cpu
