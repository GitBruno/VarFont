// gridfit_capture — render a small-em specimen three ways and dump the coverage
// buffers, so the paper can show that the grid-fit path is literally FreeType.
//
// Like bench.cpp it opens a hidden GLFW window for a real GL 3.3 context. It renders
// the same specimen at a small pixel size and stores three coverage panels:
//
//   panel 0  grid-fit OFF       (our analytic AA outline, no hinting)
//   panel 1  grid-fit ON         (mode FreeType: light autohinter + raster via our cache)
//   panel 2  FreeType raster      (FT_LOAD_FORCE_AUTOHINT light — independent authoritative reference)
//
// Panels 0-1 are GPU framebuffer read-backs of our renderer; panel 2 is FreeType's
// grayscale bitmap laid out by advance. All are top-down 8-bit coverage. The tool also
// computes a numeric parity metric (mean & max abs coverage diff panel1-vs-FreeType over
// the inked bbox) — near zero, since panel 1 *is* FreeType. Consumed by
// research/tools/hint_crossover_*.sh (GL-based hinting crossover sweeps).
//
// File format:
//   int32 w, int32 h, float32 em, int32 nPanels
//   then nPanels * (w*h uint8)   coverage, top-down, 0..255
//   then float32 meanDiff, float32 maxDiff   (panel1 vs FreeType, 0..255 scale)
//
//   gridfit_capture [font.ttf] [--em N] [--text STR] [--out FILE]
//
// Notes
//   * Needs a GL context, so it is a hidden-window app, not truly headless.
//   * Renders at framebuffer-scale 1 so one captured pixel == one device pixel.
//   * The FreeType panel uses the default variation instance (no coords set), the
//     same instance our default-instance render uses, so it is a fair reference.

#include "imgui.h"
#include "imgui_impl_glfw.h"
#include "imgui_impl_opengl3.h"
#include "imgui_var_font.h"
#include "coverage_align.h"

#include <GLFW/glfw3.h>
#if defined(IMGUI_IMPL_OPENGL_ES3)
#include <GLES3/gl3.h>
#elif defined(__APPLE__)
#include <OpenGL/gl3.h>
#else
#include <GL/gl.h>
#endif

#include <ft2build.h>
#include FT_FREETYPE_H

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#ifndef GL_RGBA
#define GL_RGBA 0x1908
#endif
#ifndef GL_UNSIGNED_BYTE
#define GL_UNSIGNED_BYTE 0x1401
#endif

// Render the specimen once through OUR renderer and read back the red channel
// (coverage) top-down.
static void renderOurs(GLFWwindow* win, ImVarFont::Face* face, float em,
                       const char* text, int w, int h,
                       ImVarFont::GridFitMode mode,
                       std::vector<uint8_t>& out) {
    ImVarFont::PreferGridFitMode(mode);

    ImGui_ImplOpenGL3_NewFrame();
    ImGui_ImplGlfw_NewFrame();
    ImGui::NewFrame();

    ImDrawList* dl = ImGui::GetBackgroundDrawList();
    const float asc = ImVarFont::CalcAscenderPx(face, em);
    ImVarFont::AddText(dl, face, em, ImVec2(8.f, 8.f + asc), IM_COL32_WHITE, text);

    ImGui::Render();
    glViewport(0, 0, w, h);
    glClearColor(0.f, 0.f, 0.f, 1.f);
    glClear(GL_COLOR_BUFFER_BIT);
    ImGui_ImplOpenGL3_RenderDrawData(ImGui::GetDrawData());

    std::vector<uint8_t> rgba((size_t)w * h * 4);
    glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, rgba.data());
    glfwSwapBuffers(win);

    // glReadPixels is bottom-up; flip to top-down and keep the red channel.
    out.assign((size_t)w * h, 0);
    for (int y = 0; y < h; ++y) {
        const uint8_t* src = &rgba[(size_t)(h - 1 - y) * w * 4];
        uint8_t*       dst = &out[(size_t)y * w];
        for (int x = 0; x < w; ++x)
            dst[x] = src[x * 4];   // red == coverage for white-on-black
    }
}

// Rasterize the specimen with FreeType's autohinter + AA raster (the reference a
// grid-fitted pipeline is usually compared against). Default variation instance.
static bool renderFreeType(const char* fontPath, float em, const char* text,
                           int w, int h, std::vector<uint8_t>& out) {
    out.assign((size_t)w * h, 0);
    FT_Library lib = nullptr;
    if (FT_Init_FreeType(&lib) != 0) return false;
    FT_Face face = nullptr;
    if (FT_New_Face(lib, fontPath, 0, &face) != 0) { FT_Done_FreeType(lib); return false; }

    const FT_UInt ppem = (FT_UInt)std::lround(em);
    FT_Set_Pixel_Sizes(face, 0, ppem);

    // Baseline placed like our render: top margin + ascender.
    const int baseY = 8 + (int)(face->size->metrics.ascender >> 6);
    long pen26 = 8 << 6;   // 26.6 pen x, starting at the same 8px left margin

    // LIGHT hinting: Y-only snapping, no horizontal hinting -> widths/advances undistorted
    // (matches the grid-fit raster path in imgui_var_font.cpp).
    const FT_Int32 flags = FT_LOAD_FORCE_AUTOHINT | FT_LOAD_TARGET_LIGHT | FT_LOAD_RENDER;
    for (const unsigned char* p = (const unsigned char*)text; *p; ++p) {
        if (*p == '\n') continue;
        const FT_UInt gi = FT_Get_Char_Index(face, (FT_ULong)*p);
        if (FT_Load_Glyph(face, gi, flags) != 0) continue;
        const FT_GlyphSlot g = face->glyph;
        const FT_Bitmap&   bm = g->bitmap;
        const int penX = (int)(pen26 >> 6);
        const int ox = penX + g->bitmap_left;
        const int oy = baseY - g->bitmap_top;
        for (unsigned r = 0; r < bm.rows; ++r) {
            const int dy = oy + (int)r;
            if (dy < 0 || dy >= h) continue;
            const unsigned char* srow = bm.buffer + (long)r * bm.pitch;
            uint8_t* drow = &out[(size_t)dy * w];
            for (unsigned c = 0; c < bm.width; ++c) {
                const int dx = ox + (int)c;
                if (dx < 0 || dx >= w) continue;
                const uint8_t v = srow[c];
                if (v > drow[dx]) drow[dx] = v;   // max-blend (white on black)
            }
        }
        pen26 += g->advance.x;
    }

    FT_Done_Face(face);
    FT_Done_FreeType(lib);
    return true;
}

int main(int argc, char** argv) {
    const char* font = nullptr;
    const char* out  = "../paper/figures/gridfit.bin";
    const char* text = "Hamburgefonstiv 0123";
    float em = 13.f;

    for (int i = 1; i < argc; ++i) {
        if      (!std::strcmp(argv[i], "--em")   && i + 1 < argc) em   = (float)std::atof(argv[++i]);
        else if (!std::strcmp(argv[i], "--text") && i + 1 < argc) text = argv[++i];
        else if (!std::strcmp(argv[i], "--out")  && i + 1 < argc) out  = argv[++i];
        else if (argv[i][0] != '-')                               font = argv[i];
    }
    std::vector<const char*> fontCandidates;
    if (font) fontCandidates.push_back(font);
    fontCandidates.push_back("../fonts/RobotoFlex.ttf");
    fontCandidates.push_back("fonts/RobotoFlex.ttf");
    fontCandidates.push_back("../../fonts/RobotoFlex.ttf");

    if (!glfwInit()) { std::fprintf(stderr, "gridfit_capture: glfwInit failed\n"); return 1; }
#if defined(IMGUI_IMPL_OPENGL_ES3)
    glfwWindowHint(GLFW_CLIENT_API, GLFW_OPENGL_ES_API);
    glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 3);
    glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 0);
#else
    glfwWindowHint(GLFW_CONTEXT_VERSION_MAJOR, 3);
    glfwWindowHint(GLFW_CONTEXT_VERSION_MINOR, 3);
    glfwWindowHint(GLFW_OPENGL_PROFILE, GLFW_OPENGL_CORE_PROFILE);
#ifdef __APPLE__
    glfwWindowHint(GLFW_OPENGL_FORWARD_COMPAT, GL_TRUE);
#endif
#endif
    glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);

    const int W = 1000, H = 80;
    GLFWwindow* win = glfwCreateWindow(W, H, "gridfit_capture", nullptr, nullptr);
    if (!win) { std::fprintf(stderr, "gridfit_capture: window/context creation failed\n"); glfwTerminate(); return 1; }
    glfwMakeContextCurrent(win);
    glfwSwapInterval(0);

    IMGUI_CHECKVERSION();
    ImGui::CreateContext();
    ImGui::GetIO().IniFilename = nullptr;
    ImGui::GetIO().DisplayFramebufferScale = ImVec2(1.f, 1.f);  // 1 captured px == 1 device px
    ImGui::StyleColorsDark();
    ImGui_ImplGlfw_InitForOpenGL(win, true);
#if defined(IMGUI_IMPL_OPENGL_ES3)
    ImGui_ImplOpenGL3_Init("#version 300 es");
#else
    ImGui_ImplOpenGL3_Init("#version 330 core");
#endif

    if (!ImVarFont::InitRenderer((void* (*)(const char*))glfwGetProcAddress)) {
        std::fprintf(stderr, "gridfit_capture: GPU renderer init failed\n");
        return 1;
    }

    char err[256] = {0};
    ImVarFont::Face* face = nullptr;
    const char* loaded = nullptr;
    for (const char* cand : fontCandidates) {
        face = ImVarFont::LoadFace(cand, err, (int)sizeof(err));
        if (face) { loaded = cand; break; }
    }
    if (!face) {
        std::fprintf(stderr, "gridfit_capture: could not load a font (%s)\n", err[0] ? err : "none");
        return 1;
    }

    // Static (cached) coverage path, default axis instance — the small-text case
    // grid-fit targets.
    ImVarFont::SetRenderMode(face, ImVarFont::RenderMode::LoopBlinn);
    ImVarFont::EnableMorph(face, false);
    const int na = ImVarFont::GetAxisCount(face);
    ImVarFont::Axis* ax = ImVarFont::GetAxes(face);
    for (int i = 0; i < na; ++i) ImVarFont::SetAxisValue(face, i, ax[i].Default);
    ImVarFont::ApplyAxes(face);

    using GFM = ImVarFont::GridFitMode;
    std::vector<uint8_t> panels[3];
    // A couple of warm-up frames per pass let the atlas settle before the read-back.
    for (int warm = 0; warm < 2; ++warm) renderOurs(win, face, em, text, W, H, GFM::Off,      panels[0]);
    for (int warm = 0; warm < 2; ++warm) renderOurs(win, face, em, text, W, H, GFM::FreeType, panels[1]);
    const bool ftOk = renderFreeType(loaded, em, text, W, H, panels[2]);
    if (!ftOk) std::fprintf(stderr, "gridfit_capture: FreeType reference pass failed (panel left blank)\n");

    // Parity metric. Panel 1 (mode FreeType) drives FreeType's own autohinter + raster
    // through our renderer, so it should match the independent FreeType reference to the
    // rasterizer's rounding — verifying the grid-fit path is literally FreeType. The two
    // pipelines lay text out independently (advance rounding diverges across a long
    // string), so we measure per glyph: render each character on its own both ways, align
    // by ink centroid, and average the diff. OFF-vs-FreeType is the no-hinting baseline.
    std::string glyphs;
    for (const char* p = text; *p; ++p)
        if ((unsigned char)*p > ' ' && glyphs.find(*p) == std::string::npos)
            glyphs.push_back(*p);

    double accOn = 0.0, accOff = 0.0; float maxOnAll = 0.f, maxOffAll = 0.f; int ng = 0;
    std::vector<uint8_t> bOn, bOff, bFt;
    for (char c : glyphs) {
        const char one[2] = { c, '\0' };
        for (int warm = 0; warm < 2; ++warm) renderOurs(win, face, em, one, W, H, GFM::FreeType, bOn);
        for (int warm = 0; warm < 2; ++warm) renderOurs(win, face, em, one, W, H, GFM::Off,      bOff);
        if (!renderFreeType(loaded, em, one, W, H, bFt)) continue;
        float mxOn = 0.f, mxOff = 0.f;
        accOn  += ImVarFont::research::alignedCoverageDiff(bOn,  bFt, W, H, mxOn);
        accOff += ImVarFont::research::alignedCoverageDiff(bOff, bFt, W, H, mxOff);
        if (mxOn  > maxOnAll)  maxOnAll  = mxOn;
        if (mxOff > maxOffAll) maxOffAll = mxOff;
        ++ng;
    }
    const float meanDiffF = ng ? (float)(accOn  / ng) : 0.f;
    const float maxDiffF  = maxOnAll;
    const float meanOffF  = ng ? (float)(accOff / ng) : 0.f;
    const float maxOffF   = maxOffAll;

    if (FILE* fp = std::fopen(out, "wb")) {
        const int32_t w32 = W, h32 = H, np = 3;
        std::fwrite(&w32, sizeof(w32), 1, fp);
        std::fwrite(&h32, sizeof(h32), 1, fp);
        std::fwrite(&em,  sizeof(em),  1, fp);
        std::fwrite(&np,  sizeof(np),  1, fp);
        for (int i = 0; i < np; ++i)
            std::fwrite(panels[i].data(), 1, panels[i].size(), fp);
        std::fwrite(&meanDiffF, sizeof(meanDiffF), 1, fp);
        std::fwrite(&maxDiffF,  sizeof(maxDiffF),  1, fp);
        std::fclose(fp);
        std::printf("gridfit_capture: font=%s em=%.1f -> wrote %s (%dx%d, %d panels)\n",
                    loaded, em, out, W, H, (int)np);
        std::printf("gridfit_capture: parity vs FreeType (aligned, 0..255)  Ours mean=%.2f max=%.0f | OFF mean=%.2f max=%.0f\n",
                    meanDiffF, maxDiffF, meanOffF, maxOffF);
    } else {
        std::fprintf(stderr, "gridfit_capture: could not open %s for writing\n", out);
    }

    ImVarFont::FreeFace(face);
    ImVarFont::ShutdownRenderer();
    ImGui_ImplOpenGL3_Shutdown();
    ImGui_ImplGlfw_Shutdown();
    ImGui::DestroyContext();
    glfwDestroyWindow(win);
    glfwTerminate();
    return 0;
}
