// imgui_var_font_research.cpp — paper validation harness (not linked into production apps).

#include "imgui_var_font_research.h"
#include "imgui_var_font_detail.h"
#include "coverage_align.h"
#include "imvarfont_gl.h"
#include "imgui_internal.h"

#include <ft2build.h>
#include FT_FREETYPE_H
#include <freetype/ftmm.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace ImVarFont {

using research::alignedCoverageDiff;
bool MorphValidate(Face* face, unsigned int codepoint, MorphStats* out) {
    if (!face || !face->ftFace || !face->morphEnabled || face->axes.empty())
        return false;
    const FT_UInt gi = FT_Get_Char_Index(face->ftFace, (FT_ULong)codepoint);
    if (gi == 0) return false;

    float adv = 0.f;
    const GlyphCurves* blendedPtr = detail::morphBlendGlyph(face, gi, &adv);
    if (!blendedPtr)
        return false;
    const GlyphCurves& blended = *blendedPtr;

    // Ground truth: FreeType instanced at the exact (clamped) current values.
    std::vector<FT_Fixed> coords(face->axes.size());
    for (size_t i = 0; i < face->axes.size(); ++i)
        coords[i] = detail::valueToFixed(std::clamp(face->axes[i].Value,
                                            face->axes[i].Min, face->axes[i].Max));
    FT_Set_Var_Design_Coordinates(face->ftFace, (FT_UInt)coords.size(), coords.data());
    if (FT_Load_Glyph(face->ftFace, gi, FT_LOAD_NO_SCALE | FT_LOAD_NO_HINTING) != 0)
        return false;
    GlyphCurves truth;
    detail::extractCurves(&face->ftFace->glyph->outline, truth);

    if (truth.segs.size() != blended.segs.size())
        return false;
    double sum = 0.0; float mx = 0.f; int npts = 0;
    for (size_t s = 0; s < truth.segs.size(); ++s) {
        if (truth.segs[s].type != blended.segs[s].type)
            return false;
        const int np = (truth.segs[s].type == SegType::Line) ? 2
                     : (truth.segs[s].type == SegType::Quad) ? 3 : 4;
        for (int j = 0; j < np; ++j) {
            const float dx = truth.segs[s].p[j].x - blended.segs[s].p[j].x;
            const float dy = truth.segs[s].p[j].y - blended.segs[s].p[j].y;
            const float e  = std::sqrt(dx * dx + dy * dy);
            sum += e; mx = ImMax(mx, e); ++npts;
        }
    }
    if (out) {
        out->max_err      = mx;
        out->mean_err     = npts ? (float)(sum / npts) : 0.f;
        out->points       = npts;
        out->units_per_em = face->ftFace->units_per_EM
                            ? (int)face->ftFace->units_per_EM : 1000;
    }
    return true;
}

// ----------------------------------------------------------------------------
// Exact analytic coverage (CPU reference for the direct curve-buffer rasterizer)
//
// The signed-area coverage model: each contour edge contributes, to every pixel
// to its right, the signed (by edge direction) area of the edge clipped to that
// pixel â€” so the running horizontal winding integral a scanline filler needs is
// obtained "for free", and non-zero winding (holes cancel) falls out of the sum.
// Unlike the supersampled live path this is single-sample and EXACT: within a
// pixel's y-band the right-coverage is a clamped linear function of y, integrated
// in closed form (integClamp01). This is the same math the GLSL curve-buffer
// shader will run per pixel; validating it against FreeType here is the headless
// correctness gate before the GPU port.
// ----------------------------------------------------------------------------

// Average of clamp(u(t),0,1) for u linear from u0..u1 over t in [0,1]. Splits the
// interval at the (at most two) points where u crosses 0 and 1, then integrates
// the constant/linear pieces exactly.
static float integClamp01(float u0, float u1) {
    const float m = u1 - u0;
    float bp[2]; int nb = 0;
    if (std::fabs(m) > 1e-9f) {
        const float ta = -u0 / m;         // u = 0
        const float tb = (1.f - u0) / m;  // u = 1
        if (ta > 0.f && ta < 1.f) bp[nb++] = ta;
        if (tb > 0.f && tb < 1.f) bp[nb++] = tb;
        if (nb == 2 && bp[0] > bp[1]) std::swap(bp[0], bp[1]);
    }
    float pts[4]; int np = 0;
    pts[np++] = 0.f;
    for (int i = 0; i < nb; ++i) pts[np++] = bp[i];
    pts[np++] = 1.f;
    float acc = 0.f;
    for (int i = 0; i + 1 < np; ++i) {
        const float t0 = pts[i], t1 = pts[i + 1], dt = t1 - t0;
        if (dt <= 0.f) continue;
        const float gm = u0 + m * 0.5f * (t0 + t1);     // midpoint value of u
        if (gm <= 0.f)       continue;                  // clamped to 0
        else if (gm >= 1.f)  acc += dt;                 // clamped to 1
        else                 acc += u0 * dt + m * 0.5f * (t1 * t1 - t0 * t0);
    }
    return acc;
}

// Exact signed-area coverage of a flattened edge soup (cell pixel space, y-down)
// into a w*h coverage buffer in [0,1], top-down â€” matching detail::rasterOutlineCPU's
// bitmap layout for a direct comparison.
static void analyticCoverageCPU(const std::vector<float>& E, int w, int h,
                                std::vector<float>& cov) {
    cov.assign((size_t)w * h, 0.f);
    const int ne = (int)(E.size() / 4);
    for (int e = 0; e < ne; ++e) {
        const float ax = E[e * 4 + 0], ay = E[e * 4 + 1];
        const float bx = E[e * 4 + 2], by = E[e * 4 + 3];
        const float dy = by - ay;
        if (std::fabs(dy) < 1e-9f) continue;
        const float sgn  = (dy > 0.f) ? 1.f : -1.f;
        const float ymin = ImMin(ay, by), ymax = ImMax(ay, by);
        const int   py0  = ImMax(0, (int)std::floor(ymin));
        const int   py1  = ImMin(h - 1, (int)std::ceil(ymax) - 1);
        for (int py = py0; py <= py1; ++py) {
            const float ylo = ImMax((float)py,        ymin);
            const float yhi = ImMin((float)py + 1.f,  ymax);
            const float ov  = yhi - ylo;
            if (ov <= 0.f) continue;
            const float t0 = (ylo - ay) / dy, t1 = (yhi - ay) / dy;
            const float x0 = ax + (bx - ax) * t0;       // edge x at band bottom
            const float x1 = ax + (bx - ax) * t1;       // edge x at band top
            const float xlo = ImMin(x0, x1), xhi = ImMax(x0, x1);
            // Pixels fully to the right of the edge get the whole signed band.
            const int pxFull = ImMax(0, (int)std::ceil(xhi));
            for (int px = pxFull; px < w; ++px)
                cov[(size_t)py * w + px] += sgn * ov;
            // Straddled pixels get the exact clamped-linear partial integral.
            const int pxa = ImMax(0, (int)std::floor(xlo) - 1);
            const int pxb = ImMin(w - 1, pxFull - 1);
            for (int px = pxa; px <= pxb; ++px) {
                const float u0 = (float)(px + 1) - x0;
                const float u1 = (float)(px + 1) - x1;
                cov[(size_t)py * w + px] += sgn * ov * integClamp01(u0, u1);
            }
        }
    }
    for (float& c : cov) c = ImMin(1.f, std::fabs(c));
}

// ----------------------------------------------------------------------------
// Slug analytic-coverage CPU mirror
//
// A bit-faithful CPU port of the GLSL Slug coverage shader (kSlugFS): per pixel,
// loop the glyph's quadratics, cast a horizontal and a vertical ray, accumulate
// signed dual-ray coverage and combine. Used purely to validate the shader math
// headlessly (no GPU). Curves arrive in cell pixel space y-DOWN (the same P[]
// layout fillGlyphAnalytic builds); we flip to the y-up frame the shader sees so
// this predicts the GPU result. A line is a degenerate quad (control = midpoint).
// ----------------------------------------------------------------------------
struct SlugCurveCPU { float p1x, p1y, p2x, p2y, p3x, p3y; };

static inline uint32_t slugFloatBits(float f) {
    uint32_t u; std::memcpy(&u, &f, sizeof(u)); return u;
}
static inline uint32_t slugRootCodeCPU(float y1, float y2, float y3) {
    uint32_t i1 = slugFloatBits(y1) >> 31u;
    uint32_t i2 = slugFloatBits(y2) >> 30u;
    uint32_t i3 = slugFloatBits(y3) >> 29u;
    uint32_t shift = (i2 & 2u) | (i1 & ~2u);
    shift = (i3 & 4u) | (shift & ~4u);
    return (0x2E74u >> shift) & 0x0101u;
}
// Solve where the relative curve crosses the axis 'k' (0 = y, horizontal ray;
// 1 = x, vertical ray) and return the OTHER coordinate at the two roots.
static inline void slugSolveCPU(int axis, float p1x, float p1y, float p2x, float p2y,
                                float p3x, float p3y, float& o1, float& o2) {
    // Along-ray ('s') is the axis we solve to zero; cross ('c') is what we return.
    const float p1s = axis ? p1x : p1y, p2s = axis ? p2x : p2y, p3s = axis ? p3x : p3y;
    const float p1c = axis ? p1y : p1x, p2c = axis ? p2y : p2x, p3c = axis ? p3y : p3x;
    const float as = p1s - 2.f * p2s + p3s, ac = p1c - 2.f * p2c + p3c;
    const float bs = p1s - p2s,             bc = p1c - p2c;
    const float ra = 1.f / as, rb = 0.5f / bs;
    const float d  = std::sqrt(ImMax(bs * bs - as * p1s, 0.f));
    float t1 = (bs - d) * ra, t2 = (bs + d) * ra;
    if (std::fabs(as) < 1.f / 65536.f) { t1 = p1s * rb; t2 = t1; }
    o1 = (ac * t1 - bc * 2.f) * t1 + p1c;
    o2 = (ac * t2 - bc * 2.f) * t2 + p1c;
}
static void slugCoverageCPU(const std::vector<SlugCurveCPU>& curvesIn, int w, int h,
                            std::vector<float>& cov) {
    cov.assign((size_t)w * h, 0.f);
    auto sat = [](float v) { return v < 0.f ? 0.f : (v > 1.f ? 1.f : v); };
    // Flip curves from cell y-down to the y-up frame the shader uses (exactly as
    // RenderGlyphSlug does: y' = h - y), so this mirrors the GPU result.
    std::vector<SlugCurveCPU> curves = curvesIn;
    for (SlugCurveCPU& c : curves) {
        c.p1y = (float)h - c.p1y; c.p2y = (float)h - c.p2y; c.p3y = (float)h - c.p3y;
    }
    for (int py = 0; py < h; ++py) {
        // Top-down output row py maps to the y-up sample coordinate h-(py+0.5).
        const float ry = (float)h - ((float)py + 0.5f);
        for (int px = 0; px < w; ++px) {
            const float rx = (float)px + 0.5f;
            float xcov = 0.f, xwgt = 0.f, ycov = 0.f, ywgt = 0.f;
            for (const SlugCurveCPU& c : curves) {
                const float p1x = c.p1x - rx, p1y = c.p1y - ry;
                const float p2x = c.p2x - rx, p2y = c.p2y - ry;
                const float p3x = c.p3x - rx, p3y = c.p3y - ry;
                uint32_t hc = slugRootCodeCPU(p1y, p2y, p3y);
                if (hc != 0u) {
                    float r1, r2; slugSolveCPU(0, p1x, p1y, p2x, p2y, p3x, p3y, r1, r2);
                    if (hc & 1u) { xcov += sat(r1 + 0.5f); xwgt = ImMax(xwgt, sat(1.f - std::fabs(r1) * 2.f)); }
                    if (hc > 1u) { xcov -= sat(r2 + 0.5f); xwgt = ImMax(xwgt, sat(1.f - std::fabs(r2) * 2.f)); }
                }
                uint32_t vc = slugRootCodeCPU(p1x, p2x, p3x);
                if (vc != 0u) {
                    float r1, r2; slugSolveCPU(1, p1x, p1y, p2x, p2y, p3x, p3y, r1, r2);
                    if (vc & 1u) { ycov -= sat(r1 + 0.5f); ywgt = ImMax(ywgt, sat(1.f - std::fabs(r1) * 2.f)); }
                    if (vc > 1u) { ycov += sat(r2 + 0.5f); ywgt = ImMax(ywgt, sat(1.f - std::fabs(r2) * 2.f)); }
                }
            }
            const float c = ImMax(std::fabs(xcov * xwgt + ycov * ywgt) / ImMax(xwgt + ywgt, 1.f / 65536.f),
                                  ImMin(std::fabs(xcov), std::fabs(ycov)));
            cov[(size_t)py * w + px] = sat(c);
        }
    }
}

// ----------------------------------------------------------------------------
// Exact analytic area coverage directly from quadratics (no flattening)
//
// The continuous form of analyticCoverageCPU's signed-area model: a curve
// contributes to pixel column px the integral over its parameter t of
//   clamp((px+1) - x(t), 0, 1) * y'(t) dt
// across the t-range where y(t) lies in the pixel's row band [py, py+1]. The
// sign of y'(t) carries the winding (no separate sign needed), and the clamp is
// the exact horizontal pixel coverage. Splitting each curve at its x- and
// y-extrema makes both coordinates monotonic per piece, so the band range and
// the clamp breakpoints are simple quadratic solves and each sub-integral is a
// closed-form polynomial. This is exact (not a 1-sample approximation like Slug)
// and is the CPU spec for the flattening-free GLSL curve-coverage shader.
// ----------------------------------------------------------------------------
static void exactCurveCoverageCPU(const std::vector<SlugCurveCPU>& curves, int w, int h,
                                  std::vector<double>& cov) {
    cov.assign((size_t)w * h, 0.0);
    auto clamp01 = [](double v) { return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v); };
    for (const SlugCurveCPU& c : curves) {
        // q(t) = a t^2 + b t + e   (e = c at t=0); cell pixel space, y-down.
        const double ax = (double)c.p1x - 2.0 * c.p2x + c.p3x;
        const double bx = 2.0 * ((double)c.p2x - c.p1x);
        const double ex = c.p1x;
        const double ay = (double)c.p1y - 2.0 * c.p2y + c.p3y;
        const double by = 2.0 * ((double)c.p2y - c.p1y);
        const double ey = c.p1y;
        auto qx = [&](double t) { return (ax * t + bx) * t + ex; };
        auto qy = [&](double t) { return (ay * t + by) * t + ey; };

        // Split [0,1] at the x- and y-extrema so qx and qy are monotonic per piece.
        double knot[4]; int nk = 0; knot[nk++] = 0.0; knot[nk++] = 1.0;
        if (std::fabs(ax) > 1e-12) { double te = -bx / (2.0 * ax); if (te > 0.0 && te < 1.0) knot[nk++] = te; }
        if (std::fabs(ay) > 1e-12) { double te = -by / (2.0 * ay); if (te > 0.0 && te < 1.0) knot[nk++] = te; }
        std::sort(knot, knot + nk);

        for (int k = 0; k + 1 < nk; ++k) {
            const double ts = knot[k], te = knot[k + 1];
            if (te - ts < 1e-12) continue;
            const double ya = qy(ts), yb = qy(te);          // qy monotonic on [ts,te]
            const double ymin = ImMin(ya, yb), ymax = ImMax(ya, yb);
            const int    py0 = ImMax(0, (int)std::floor(ymin));
            const int    py1 = ImMin(h - 1, (int)std::ceil(ymax) - 1);

            // Invert qy on this monotonic piece: solve qy(t)=V for t in [ts,te].
            auto solveTy = [&](double V, double fallback) -> double {
                if (std::fabs(ay) < 1e-12) {                // linear in t
                    if (std::fabs(by) < 1e-15) return fallback;
                    double t = (V - ey) / by;
                    return ImClamp(t, ImMin(ts, te), ImMax(ts, te));
                }
                const double disc = by * by - 4.0 * ay * (ey - V);
                if (disc < 0.0) return fallback;
                const double sd = std::sqrt(disc);
                const double r1 = (-by - sd) / (2.0 * ay), r2 = (-by + sd) / (2.0 * ay);
                // pick the root inside [ts,te]
                if (r1 >= ts - 1e-9 && r1 <= te + 1e-9) return ImClamp(r1, ts, te);
                if (r2 >= ts - 1e-9 && r2 <= te + 1e-9) return ImClamp(r2, ts, te);
                return fallback;
            };

            for (int py = py0; py <= py1; ++py) {
                const double yb0 = (double)py, yb1 = (double)py + 1.0;
                // t-range within [ts,te] where qy in [yb0,yb1].
                double tA = solveTy(ImMax(yb0, ymin), ts);
                double tB = solveTy(ImMin(yb1, ymax), te);
                double t0 = ImMin(tA, tB), t1 = ImMax(tA, tB);
                if (t1 - t0 < 1e-12) continue;

                const double netdy = qy(t1) - qy(t0);       // signed Î”y over the band
                const double xa = qx(t0), xb = qx(t1);       // qx monotonic here
                const double xlo = ImMin(xa, xb), xhi = ImMax(xa, xb);

                // Pixels fully right of the curve piece get the whole signed band.
                const int pxFull = ImClamp((int)std::ceil(xhi), 0, w);
                for (int px = pxFull; px < w; ++px)
                    cov[(size_t)py * w + px] += netdy;

                // Straddled pixels: exact clamp integral, split at qx=px and qx=px+1.
                const int pxa = ImMax(0, (int)std::floor(xlo) - 1);
                const int pxb = ImMin(w - 1, pxFull - 1);
                for (int px = pxa; px <= pxb; ++px) {
                    const double K = (double)px + 1.0;
                    // breakpoints where qx(t) = px and qx(t) = px+1 within (t0,t1).
                    double bp[6]; int nb = 0; bp[nb++] = t0; bp[nb++] = t1;
                    auto addBp = [&](double V) {
                        if (std::fabs(ax) < 1e-12) {
                            if (std::fabs(bx) < 1e-15) return;
                            double t = (V - ex) / bx;
                            if (t > t0 && t < t1) bp[nb++] = t;
                        } else {
                            const double disc = bx * bx - 4.0 * ax * (ex - V);
                            if (disc < 0.0) return;
                            const double sd = std::sqrt(disc);
                            for (double t : { (-bx - sd) / (2.0 * ax), (-bx + sd) / (2.0 * ax) })
                                if (t > t0 && t < t1) bp[nb++] = t;
                        }
                    };
                    addBp((double)px); addBp(K);
                    std::sort(bp, bp + nb);
                    double acc = 0.0;
                    for (int s = 0; s + 1 < nb; ++s) {
                        const double a = bp[s], b = bp[s + 1];
                        if (b - a < 1e-13) continue;
                        const double mid = 0.5 * (a + b);
                        const double cl = clamp01(K - qx(mid));
                        if (cl <= 0.0) continue;
                        if (cl >= 1.0) { acc += qy(b) - qy(a); continue; }
                        // âˆ« (K - qx(t)) qy'(t) dt with qy'(t) = 2 ay t + by.
                        const double A2 = -ax, A1 = -bx, A0 = K - ex, B1 = 2.0 * ay, B0 = by;
                        const double c3 = A2 * B1;
                        const double c2 = A2 * B0 + A1 * B1;
                        const double c1 = A1 * B0 + A0 * B1;
                        const double c0 = A0 * B0;
                        auto F = [&](double t) {
                            return ((c3 * 0.25 * t + c2 / 3.0) * t + c1 * 0.5) * t * t + c0 * t;
                        };
                        acc += F(b) - F(a);
                    }
                    cov[(size_t)py * w + px] += acc;
                }
            }
        }
    }
    for (double& v : cov) v = ImMin(1.0, std::fabs(v));
}

// Gather form of the exact-curve coverage, written exactly as the GLSL fragment
// shader runs it: per pixel, loop all curves and sum each curve's band-clipped
// clamp integral. The contribution of one curve to pixel (px,py) is
//   integral over t in (0,1) where qy(t) in [py,py+1] of clamp((px+1)-qx,0,1)*qy'
// computed by collecting the t breakpoints {qy=py, qy=py+1, qx=px, qx=px+1},
// sorting, and integrating the fixed regime on each sub-interval in closed form
// (the regime can only change at those breakpoints). Validating this CPU mirror
// against FreeType proves the shader's algorithm before the GLSL transcription.
static inline void curveRoots01(float a, float b, float c, float& r0, float& r1) {
    r0 = -1.f; r1 = -1.f;
    if (std::fabs(a) < 1e-7f) {
        if (std::fabs(b) > 1e-12f) { float t = -c / b; if (t > 0.f && t < 1.f) r0 = t; }
        return;
    }
    const float disc = b * b - 4.f * a * c;
    if (disc < 0.f) return;
    const float sd = std::sqrt(disc);
    // Stable form: avoid (-b +/- sd) cancellation for near-linear quadratics.
    const float q  = -0.5f * (b + (b >= 0.f ? sd : -sd));
    float t0 = (std::fabs(q) > 1e-20f) ? q / a : -b / (2.f * a);
    float t1 = (std::fabs(q) > 1e-20f) ? c / q : t0;
    if (t0 > 0.f && t0 < 1.f) r0 = t0;
    if (t1 > 0.f && t1 < 1.f) r1 = t1;
}
static void curveCoverGatherCPU(const std::vector<SlugCurveCPU>& curves, int w, int h,
                                std::vector<float>& cov) {
    cov.assign((size_t)w * h, 0.f);
    for (int py = 0; py < h; ++py) {
        const float yb0 = (float)py, yb1 = (float)py + 1.f;
        for (int px = 0; px < w; ++px) {
            const float K = (float)px + 1.f;
            float acc = 0.f;
            for (const SlugCurveCPU& cu : curves) {
                const float Ax = (float)cu.p1x - 2.f * cu.p2x + cu.p3x;
                const float Bx = 2.f * ((float)cu.p2x - cu.p1x);
                const float Cx = cu.p1x;
                const float Ay = (float)cu.p1y - 2.f * cu.p2y + cu.p3y;
                const float By = 2.f * ((float)cu.p2y - cu.p1y);
                const float Cy = cu.p1y;
                float bp[10]; int n = 0; bp[n++] = 0.f; bp[n++] = 1.f;
                float ra, rb;
                curveRoots01(Ay, By, Cy - yb0, ra, rb); if (ra >= 0.f) bp[n++] = ra; if (rb >= 0.f) bp[n++] = rb;
                curveRoots01(Ay, By, Cy - yb1, ra, rb); if (ra >= 0.f) bp[n++] = ra; if (rb >= 0.f) bp[n++] = rb;
                curveRoots01(Ax, Bx, Cx - (float)px, ra, rb); if (ra >= 0.f) bp[n++] = ra; if (rb >= 0.f) bp[n++] = rb;
                curveRoots01(Ax, Bx, Cx - K, ra, rb); if (ra >= 0.f) bp[n++] = ra; if (rb >= 0.f) bp[n++] = rb;
                for (int ii = 1; ii < n; ++ii) {           // insertion sort
                    float key = bp[ii]; int jj = ii - 1;
                    for (; jj >= 0 && bp[jj] > key; --jj) bp[jj + 1] = bp[jj];
                    bp[jj + 1] = key;
                }
                for (int s = 0; s + 1 < n; ++s) {
                    const float a = bp[s], b = bp[s + 1];
                    if (b - a < 1e-7f) continue;
                    const float tm = 0.5f * (a + b);
                    const float ym = (Ay * tm + By) * tm + Cy;
                    if (ym <= yb0 || ym >= yb1) continue;
                    const float xm = (Ax * tm + Bx) * tm + Cx;
                    const float cl = K - xm;
                    if (cl <= 0.f) continue;
                    if (cl >= 1.f) {
                        acc += ((Ay * b + By) * b + Cy) - ((Ay * a + By) * a + Cy);
                    } else {
                        const float a2 = -Ax, a1 = -Bx, a0 = K - Cx, b1 = 2.f * Ay, b0 = By;
                        const float c3 = a2 * b1, c2 = a2 * b0 + a1 * b1;
                        const float c1 = a1 * b0 + a0 * b1, c0 = a0 * b0;
                        auto F = [&](float t) { return (((c3 * 0.25f) * t + c2 / 3.f) * t + c1 * 0.5f) * t * t + c0 * t; };
                        acc += F(b) - F(a);
                    }
                }
            }
            cov[(size_t)py * w + px] = ImMin(1.f, std::fabs(acc));
        }
    }
}

bool CoverageValidate(Face* face, unsigned int codepoint, float em_px,
                      CoverageReport* out,
                      float* cov_signed, float* cov_exact, float* cov_freetype) {
    if (!face || !face->ftFace || em_px <= 0.f) return false;
    const FT_UInt gi = FT_Get_Char_Index(face->ftFace, (FT_ULong)codepoint);
    if (gi == 0) return false;

    // Instance at the current (clamped) axis values, when variable.
    if (!face->axes.empty()) {
        std::vector<FT_Fixed> coords(face->axes.size());
        for (size_t i = 0; i < face->axes.size(); ++i)
            coords[i] = detail::valueToFixed(std::clamp(face->axes[i].Value,
                                                face->axes[i].Min, face->axes[i].Max));
        FT_Set_Var_Design_Coordinates(face->ftFace, (FT_UInt)coords.size(), coords.data());
    }
    if (FT_Load_Glyph(face->ftFace, gi, FT_LOAD_NO_SCALE | FT_LOAD_NO_HINTING) != 0)
        return false;
    const FT_Outline* ol = &face->ftFace->glyph->outline;

    GlyphCurves gc;
    detail::extractCurves(ol, gc);
    if (gc.empty()) return false;
    const float bx0 = gc.bboxMin.x, by0 = gc.bboxMin.y;
    const float bx1 = gc.bboxMax.x, by1 = gc.bboxMax.y;
    if (bx1 <= bx0 || by1 <= by0) return false;

    const int   upm = face->ftFace->units_per_EM ? (int)face->ftFace->units_per_EM : 1000;
    const float sx  = em_px / (float)upm, sy = sx;
    const int   pad = 2;
    const int   w   = (int)std::ceil((bx1 - bx0) * sx) + 2 * pad;
    const int   h   = (int)std::ceil((by1 - by0) * sy) + 2 * pad;
    if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return false;

    // Same flattened edge soup the GPU coverage path consumes (cell space, y-down).
    std::vector<float> E;
    E.reserve(gc.segs.size() * 4);
    const float tolSq = 0.02f * 0.02f;   // fine flattening: curve error << pixel
    for (const GlyphSeg& s : gc.segs) {
        ImVec2 P[4];
        const int n = (s.type == SegType::Line) ? 2 : (s.type == SegType::Quad) ? 3 : 4;
        for (int i = 0; i < n; ++i) {
            P[i].x = (float)pad + (s.p[i].x - bx0) * sx;
            P[i].y = (float)pad + (by1 - s.p[i].y) * sy;
        }
        if (s.type == SegType::Line)      detail::pushEdge(E, P[0], P[1]);
        else if (s.type == SegType::Quad) detail::flatQuad(E, P[0], P[1], P[2], tolSq, 0);
        else                              detail::flatCubic(E, P[0], P[1], P[2], P[3], tolSq, 0);
    }
    if (E.empty()) return false;

    std::vector<float> cov;
    analyticCoverageCPU(E, w, h, cov);

    // Slug curve soup: lines and quadratics in the same cell space (y-down), a
    // line becomes a degenerate quad with its control point at the midpoint.
    std::vector<SlugCurveCPU> SC;
    SC.reserve(gc.segs.size());
    for (const GlyphSeg& s : gc.segs) {
        ImVec2 P[4];
        const int n = (s.type == SegType::Line) ? 2 : (s.type == SegType::Quad) ? 3 : 4;
        for (int i = 0; i < n; ++i) {
            P[i].x = (float)pad + (s.p[i].x - bx0) * sx;
            P[i].y = (float)pad + (by1 - s.p[i].y) * sy;
        }
        if (s.type == SegType::Line) {
            SC.push_back({ P[0].x, P[0].y, 0.5f * (P[0].x + P[1].x), 0.5f * (P[0].y + P[1].y), P[1].x, P[1].y });
        } else if (s.type == SegType::Quad) {
            SC.push_back({ P[0].x, P[0].y, P[1].x, P[1].y, P[2].x, P[2].y });
        } else {
            // Subdivide the cubic into two quadratics (matches cubicToQuads depth 0
            // closely enough for the coverage check; TrueType fonts have none).
            const ImVec2 c0 = ImVec2(P[0].x + 0.75f * (P[1].x - P[0].x), P[0].y + 0.75f * (P[1].y - P[0].y));
            const ImVec2 c1 = ImVec2(P[3].x + 0.75f * (P[2].x - P[3].x), P[3].y + 0.75f * (P[2].y - P[3].y));
            const ImVec2 m  = ImVec2(0.5f * (c0.x + c1.x), 0.5f * (c0.y + c1.y));
            SC.push_back({ P[0].x, P[0].y, c0.x, c0.y, m.x, m.y });
            SC.push_back({ m.x, m.y, c1.x, c1.y, P[3].x, P[3].y });
        }
    }
    // Scatter and gather forms must agree; the gather form is what the shader runs.
    std::vector<double> scatterCov;
    exactCurveCoverageCPU(SC, w, h, scatterCov);
    std::vector<float> exactCov;
    curveCoverGatherCPU(SC, w, h, exactCov);
    float gatherVsScatter = 0.f;
    for (size_t i = 0; i < exactCov.size(); ++i)
        gatherVsScatter = ImMax(gatherVsScatter, std::fabs(exactCov[i] - (float)scatterCov[i]));

    std::vector<unsigned char> a8;
    if (!detail::rasterOutlineCPU(face->library, ol, w, h, sx, sy, bx0, by1, pad, a8))
        return false;

    double sum = 0.0, sumSq = 0.0; float mx = 0.f;
    double ssum = 0.0, ssumSq = 0.0; float smx = 0.f;
    const long pixels = (long)w * h;
    for (long i = 0; i < pixels; ++i) {
        const float ft   = (float)a8[(size_t)i] / 255.f;
        const float e    = std::fabs(cov[(size_t)i] - ft);
        sum += e; sumSq += (double)e * e; mx = ImMax(mx, e);
        const float se   = std::fabs(exactCov[(size_t)i] - ft);
        ssum += se; ssumSq += (double)se * se; smx = ImMax(smx, se);
    }
    if (out) {
        out->max_err  = mx;
        out->mean_err = pixels ? (float)(sum / pixels) : 0.f;
        out->rms_err  = pixels ? std::sqrt(sumSq / pixels) : 0.0;
        out->w = w; out->h = h; out->pixels = pixels;
        out->slug_max_err  = smx;
        out->slug_mean_err = pixels ? (float)(ssum / pixels) : 0.f;
        out->slug_rms_err  = pixels ? std::sqrt(ssumSq / pixels) : 0.0;
        out->gather_vs_scatter = gatherVsScatter;
    }
    // Optional per-pixel maps for a visual quality figure (caller pre-sizes w*h).
    if (cov_signed)   for (long i = 0; i < pixels; ++i) cov_signed[i]   = cov[(size_t)i];
    if (cov_exact)    for (long i = 0; i < pixels; ++i) cov_exact[i]    = exactCov[(size_t)i];
    if (cov_freetype) for (long i = 0; i < pixels; ++i) cov_freetype[i] = (float)a8[(size_t)i] / 255.f;
    return true;
}

namespace {

static bool blitHintedGlyph(Face* face, unsigned int codepoint, float em_px,
                            int canvasW, int canvasH, int penX, int baseY,
                            std::vector<uint8_t>& out) {
    if (!face || !face->ftFace || em_px <= 0.f) return false;
    out.assign((size_t)canvasW * canvasH, 0);
    const FT_UInt gi = FT_Get_Char_Index(face->ftFace, (FT_ULong)codepoint);
    if (gi == 0) return false;

    detail::setFaceVarToCurrent(face);
    const FT_UInt ppem = (FT_UInt)std::max(1, (int)std::lround(em_px));
    if (FT_Set_Pixel_Sizes(face->ftFace, 0, ppem) != 0) return false;
    if (FT_Load_Glyph(face->ftFace, gi,
                      FT_LOAD_FORCE_AUTOHINT | FT_LOAD_TARGET_LIGHT | FT_LOAD_RENDER) != 0)
        return false;

    const FT_GlyphSlot g = face->ftFace->glyph;
    const FT_Bitmap&   bm = g->bitmap;
    const int ox = penX + g->bitmap_left;
    const int oy = baseY - g->bitmap_top;
    for (unsigned r = 0; r < bm.rows; ++r) {
        const int dy = oy + (int)r;
        if (dy < 0 || dy >= canvasH) continue;
        const unsigned char* srow = bm.buffer + (long)r * bm.pitch;
        uint8_t* drow = &out[(size_t)dy * canvasW];
        for (unsigned c = 0; c < bm.width; ++c) {
            const int dx = ox + (int)c;
            if (dx < 0 || dx >= canvasW) continue;
            const uint8_t v = srow[c];
            if (v > drow[dx]) drow[dx] = v;
        }
    }
    return true;
}

} // namespace

bool HintParityValidate(Face* face, unsigned int codepoint, float em_px,
                        HintParityReport* out) {
    if (!face || !face->ftFace || em_px <= 0.f) return false;

    CoverageReport cov{};
    if (!CoverageValidate(face, codepoint, em_px, &cov)) return false;
    std::vector<float> exact((size_t)cov.pixels);
    if (!CoverageValidate(face, codepoint, em_px, &cov, nullptr, exact.data(), nullptr))
        return false;

    const FT_UInt gi = FT_Get_Char_Index(face->ftFace, (FT_ULong)codepoint);
    if (gi == 0) return false;

    detail::setFaceVarToCurrent(face);
    const FT_UInt ppem = (FT_UInt)std::max(1, (int)std::lround(em_px));
    if (FT_Set_Pixel_Sizes(face->ftFace, 0, ppem) != 0) return false;
    if (FT_Load_Glyph(face->ftFace, gi, FT_LOAD_NO_HINTING) != 0) return false;

    const int penX  = 8;
    const int baseY = 8 + (int)(face->ftFace->size->metrics.ascender >> 6);
    const int pad   = 2;   // matches CoverageValidate
    const int unOx  = penX + (int)(face->ftFace->glyph->metrics.horiBearingX >> 6) - pad;
    const int unOy  = baseY - (int)(face->ftFace->glyph->metrics.horiBearingY >> 6) - pad;

    const int kW = std::max(256, (int)std::lround(em_px * 12));
    const int kH = std::max(96, (int)std::lround(em_px * 1.4f));
    std::vector<uint8_t> unhinted((size_t)kW * kH, 0), hinted((size_t)kW * kH, 0);
    for (int y = 0; y < cov.h; ++y)
        for (int x = 0; x < cov.w; ++x) {
            const int dx = unOx + x, dy = unOy + y;
            if (dx < 0 || dx >= kW || dy < 0 || dy >= kH) continue;
            const float v = exact[(size_t)y * cov.w + x];
            unhinted[(size_t)dy * kW + dx] = (uint8_t)std::lround(ImClamp(v, 0.f, 1.f) * 255.f);
        }
    if (!blitHintedGlyph(face, codepoint, em_px, kW, kH, penX, baseY, hinted)) return false;

    float mx = 0.f;
    const float mean = alignedCoverageDiff(unhinted, hinted, kW, kH, mx);
    if (out) {
        out->mean_diff = mean;
        out->max_diff  = mx;
        out->w = kW;
        out->h = kH;
    }
    return true;
}

void MorphResetCounters(Face* face) {
    if (!face) return;
    face->morphCellBuilds = face->morphBisectSteps = 0;
    face->morphFtSamples  = face->morphPairTerms   = 0;
}

MorphCounters MorphGetCounters(const Face* face) {
    MorphCounters c{0, 0, 0, 0};
    if (face) {
        c.cell_builds  = face->morphCellBuilds;
        c.bisect_steps = face->morphBisectSteps;
        c.ft_samples   = face->morphFtSamples;
        c.pair_terms   = face->morphPairTerms;
    }
    return c;
}

bool MorphPerf(Face* face, unsigned int codepoint, int iters,
               double* blend_us, double* freetype_us, double* blend_drag_us) {
    if (!face || !face->ftFace || face->axes.empty() || iters <= 0)
        return false;
    const FT_UInt gi = FT_Get_Char_Index(face->ftFace, (FT_ULong)codepoint);
    if (gi == 0) return false;

    const bool wasMorph = face->morphEnabled;
    face->morphEnabled = true;
    { auto it = face->morphCache.find(gi);
      if (it != face->morphCache.end()) glr::DeleteMorphCurves(&it->second.gpuTex); }
    face->morphCache.erase(gi);
    face->morphNormValid = false;

    float adv = 0.f;
    if (!detail::morphBlendGlyph(face, gi, &adv)) {  // prime the cell (sample base + deltas)
        face->morphEnabled = wasMorph;
        return false;
    }
    MorphGlyphCell& cell = face->morphCache[gi];

    using clk = std::chrono::high_resolution_clock;
    auto us = [](clk::time_point a, clk::time_point b, int it) {
        return std::chrono::duration<double, std::micro>(b - a).count() / it;
    };

    // (A) Full in-cell reconstruct (all active axes). Axis vector is fixed, so the
    // normalized-coord resolve hits the per-face cache â€” no FreeType in this loop.
    auto t0 = clk::now();
    for (int i = 0; i < iters; ++i) { cell.curValid = false; detail::morphBlendGlyph(face, gi, &adv); }
    auto t1 = clk::now();

    // (B) Realistic single-axis drag: only one active axis differs from the
    // previous frame, so the blend updates incrementally in O(points) regardless
    // of axis count. We perturb the cached fraction of one active axis to force
    // exactly that path (timing only; the blended output is discarded here).
    double dragUs = 0.0;
    int firstActive = -1;
    for (int i = 0; i < cell.n; ++i) if (cell.active[i]) { firstActive = i; break; }
    if (firstActive >= 0) {
        auto d0 = clk::now();
        for (int i = 0; i < iters; ++i) { cell.curFrac[firstActive] += 1e-3f; detail::morphBlendGlyph(face, gi, &adv); }
        auto d1 = clk::now();
        dragUs = us(d0, d1, iters);
    }

    // Baseline: re-instance + load + extract per glyph (the cost morphing removes).
    const int n = (int)face->axes.size();
    std::vector<FT_Fixed> coords((size_t)n);
    for (int i = 0; i < n; ++i)
        coords[i] = detail::valueToFixed(std::clamp(face->axes[i].Value,
                                            face->axes[i].Min, face->axes[i].Max));
    auto t2 = clk::now();
    for (int i = 0; i < iters; ++i) {
        FT_Set_Var_Design_Coordinates(face->ftFace, (FT_UInt)n, coords.data());
        if (FT_Load_Glyph(face->ftFace, gi, FT_LOAD_NO_SCALE | FT_LOAD_NO_HINTING) == 0) {
            GlyphCurves g;
            detail::extractCurves(&face->ftFace->glyph->outline, g);
        }
    }
    auto t3 = clk::now();

    if (blend_us)      *blend_us      = us(t0, t1, iters);
    if (freetype_us)   *freetype_us   = us(t2, t3, iters);
    if (blend_drag_us) *blend_drag_us = dragUs;

    { auto it = face->morphCache.find(gi);
      if (it != face->morphCache.end()) glr::DeleteMorphCurves(&it->second.gpuTex); }
    face->morphCache.erase(gi);   // perturbed during timing; drop the throwaway cell
    face->morphEnabled = wasMorph;
    return true;
}
} // namespace ImVarFont
