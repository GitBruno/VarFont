// coverage_align.h — centroid-aligned coverage comparison for research tools.

#pragma once

#include <cmath>
#include <cstdint>
#include <vector>

namespace ImVarFont {
namespace research {

inline bool inkCentroid(const std::vector<uint8_t>& a, int w, int h, double& cx, double& cy) {
    double sx = 0.0, sy = 0.0, sw = 0.0;
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            const double v = a[(size_t)y * w + x];
            if (v <= 0.0) continue;
            sx += x * v; sy += y * v; sw += v;
        }
    if (sw <= 0.0) return false;
    cx = sx / sw; cy = sy / sw;
    return true;
}

// Centroid-aligned mean/max abs coverage diff on a 0..255 scale.
inline float alignedCoverageDiff(const std::vector<uint8_t>& a, const std::vector<uint8_t>& b,
                                 int w, int h, float& outMax) {
    outMax = 0.f;
    double acx, acy, bcx, bcy;
    if (!inkCentroid(a, w, h, acx, acy) || !inkCentroid(b, w, h, bcx, bcy))
        return 0.f;
    const int s0x = (int)std::lround(bcx - acx);
    const int s0y = (int)std::lround(bcy - acy);
    double best = -1.0, bestMax = 0.0;
    for (int ry = -1; ry <= 1; ++ry)
    for (int rx = -1; rx <= 1; ++rx) {
        const int sX = s0x + rx, sY = s0y + ry;
        double sum = 0.0, m = 0.0; long n = 0;
        for (int y = 0; y < h; ++y) {
            const int by = y + sY; if (by < 0 || by >= h) continue;
            for (int x = 0; x < w; ++x) {
                const int bx = x + sX; if (bx < 0 || bx >= w) continue;
                const int va = a[(size_t)y * w + x];
                const int vb = b[(size_t)by * w + bx];
                if (va <= 0 && vb <= 0) continue;
                const double d = std::fabs((double)va - (double)vb);
                sum += d; if (d > m) m = d; ++n;
            }
        }
        const double mean = (n > 0) ? sum / (double)n : 0.0;
        if (best < 0.0 || mean < best) { best = mean; bestMax = m; }
    }
    outMax = (float)bestMax;
    return (float)(best < 0.0 ? 0.0 : best);
}

} // namespace research
} // namespace ImVarFont
