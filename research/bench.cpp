// bench — deterministic rendering benchmark for the variation-morphing renderer.
//
// Unlike morph_probe (which validates the CPU morph/coverage math headlessly),
// this harness measures the *rendering* pipeline end to end on the GPU. It opens
// a hidden GLFW window for a real GL 3.3 context, disables vsync, and drives a
// fixed scenario matrix:
//
//     {static cache, morph CPU-blend->exact-curve, morph GPU-reconstruct}
//   x {convex-hull cull on, off}
//   x {a few em sizes}
//
// For each cell it runs a scripted axis sweep over a fixed specimen string, with
// W warmup + M measured frames, and records per frame:
//   - wall ms        (full frame incl. swap; 1000/wall = uncapped FPS)
//   - blend ms       (CPU morph outline blend, from GetRenderProfile)
//   - raster ms      (CPU rasterization submit, from GetRenderProfile)
//   - gpu ms         (GL_TIME_ELAPSED timer query around the frame's GL work)
//   - glyphs         (glyphs drawn through the fill path)
//
// It then writes a CSV + a markdown table to research/bench_results/ with a metadata
// header (GPU/driver/OS/font/build) so the numbers in docs/benchmarks.md are
// reproducible from data rather than hand-recorded.
//
//   bench [font.ttf] [--frames M] [--warmup W] [--out DIR] [--label NAME]
//
// Notes
//   * Needs a GL context, so it is a hidden-window app, not truly headless.
//   * GPU timer queries are desktop-GL (ARB_timer_query, core in 3.3); on ES the
//     gpu column degrades to 0 and only the CPU/ wall columns are meaningful.

#include "imgui.h"
#include "imgui_internal.h"
#include "imgui_impl_glfw.h"
#include "imgui_impl_opengl3.h"
#include "imgui_var_font.h"
#include "imvarfont_gl.h"   // glr::SetCullEnabled / CullEnabled / LivePageCount

#include <GLFW/glfw3.h>
#if defined(IMGUI_IMPL_OPENGL_ES3)
#include <GLES3/gl3.h>
#elif defined(_WIN32)
#include <GL/gl.h>
#elif defined(__APPLE__)
#include <OpenGL/gl3.h>
#else
#include <GL/gl.h>
#endif

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <string>
#include <vector>

// ---------------------------------------------------------------------------
// GL timer-query entry points (loaded via glfwGetProcAddress; not in the legacy
// <GL/gl.h> on Windows). GLuint64 is spelled out to avoid header dependencies.
// ---------------------------------------------------------------------------
#ifndef GL_TIME_ELAPSED
#define GL_TIME_ELAPSED 0x88BF
#endif
#ifndef GL_QUERY_RESULT
#define GL_QUERY_RESULT 0x8866
#endif
#ifndef GL_QUERY_RESULT_AVAILABLE
#define GL_QUERY_RESULT_AVAILABLE 0x8867
#endif
#ifndef GLAPIENTRY
#  ifdef APIENTRY
#    define GLAPIENTRY APIENTRY
#  else
#    define GLAPIENTRY
#  endif
#endif
typedef uint64_t glbench_u64;
typedef void (GLAPIENTRY *PFN_glGenQueries)(GLsizei, GLuint*);
typedef void (GLAPIENTRY *PFN_glDeleteQueries)(GLsizei, const GLuint*);
typedef void (GLAPIENTRY *PFN_glBeginQuery)(GLenum, GLuint);
typedef void (GLAPIENTRY *PFN_glEndQuery)(GLenum);
typedef void (GLAPIENTRY *PFN_glGetQueryObjectui64v)(GLuint, GLenum, glbench_u64*);
typedef void (GLAPIENTRY *PFN_glGetQueryObjectuiv)(GLuint, GLenum, GLuint*);

static PFN_glGenQueries          p_glGenQueries          = nullptr;
static PFN_glDeleteQueries       p_glDeleteQueries       = nullptr;
static PFN_glBeginQuery          p_glBeginQuery          = nullptr;
static PFN_glEndQuery            p_glEndQuery            = nullptr;
static PFN_glGetQueryObjectui64v p_glGetQueryObjectui64v = nullptr;
static PFN_glGetQueryObjectuiv   p_glGetQueryObjectuiv   = nullptr;
static bool                      g_gpuTimer              = false;

static void loadGpuTimer() {
    p_glGenQueries          = (PFN_glGenQueries)         glfwGetProcAddress("glGenQueries");
    p_glDeleteQueries       = (PFN_glDeleteQueries)      glfwGetProcAddress("glDeleteQueries");
    p_glBeginQuery          = (PFN_glBeginQuery)         glfwGetProcAddress("glBeginQuery");
    p_glEndQuery            = (PFN_glEndQuery)           glfwGetProcAddress("glEndQuery");
    p_glGetQueryObjectui64v = (PFN_glGetQueryObjectui64v)glfwGetProcAddress("glGetQueryObjectui64v");
    p_glGetQueryObjectuiv   = (PFN_glGetQueryObjectuiv)  glfwGetProcAddress("glGetQueryObjectuiv");
    g_gpuTimer = p_glGenQueries && p_glDeleteQueries && p_glBeginQuery &&
                 p_glEndQuery && p_glGetQueryObjectui64v;
}

// ---------------------------------------------------------------------------
// Sample statistics
// ---------------------------------------------------------------------------
struct Stats {
    double mean = 0, median = 0, p95 = 0, lo = 0, hi = 0;
    int    n = 0;
};
static Stats summarize(std::vector<double> v) {
    Stats s;
    s.n = (int)v.size();
    if (v.empty()) return s;
    std::sort(v.begin(), v.end());
    double sum = 0; for (double x : v) sum += x;
    s.mean   = sum / v.size();
    s.lo     = v.front();
    s.hi     = v.back();
    s.median = v[v.size() / 2];
    s.p95    = v[std::min(v.size() - 1, (size_t)std::floor(0.95 * (v.size() - 1)))];
    return s;
}

// ---------------------------------------------------------------------------
// Scenario matrix
// ---------------------------------------------------------------------------
struct Config {
    const char*            name;
    bool                   morph;
    bool                   slug;       // exact-curve coverage path
    bool                   gpuMorph;   // GPU base+delta reconstruct
    ImVarFont::RenderMode  mode;
};

struct Result {
    std::string config;
    bool        cull;
    float       em;
    Stats       wall, blend, raster, gpu;
    double      fps;        // from mean wall
    double      glyphsPerSec;
    int         glyphs;
    int         livePages;
};

// One measured cell.
static Result runCell(GLFWwindow* win, ImVarFont::Face* face, const Config& cfg,
                      bool cull, float em, const char* text,
                      int warmup, int measured) {
    using Clock = std::chrono::high_resolution_clock;

    ImVarFont::SetRenderMode(face, cfg.mode);
    ImVarFont::EnableMorph(face, cfg.morph, /*extrapolate=*/false);
    ImVarFont::PreferSlugRenderer(cfg.slug);
    ImVarFont::PreferGpuMorphRenderer(cfg.gpuMorph);
    ImVarFont::glr::SetCullEnabled(cull);

    const int na = ImVarFont::GetAxisCount(face);
    ImVarFont::Axis* ax = ImVarFont::GetAxes(face);
    for (int i = 0; i < na; ++i)
        ImVarFont::SetAxisValue(face, i, ax[i].Default);
    if (!cfg.morph) ImVarFont::ApplyAxes(face);

    // Sweep up to the first three axes with offset phases so the morph never
    // settles (worst-case interactive cost: a multi-axis drag every frame).
    const int   sweepAxes = std::min(na, 3);
    const int   period    = 90;   // frames per full triangle sweep

    GLuint q[2] = {0, 0};
    bool   qPending[2] = {false, false};
    if (g_gpuTimer) p_glGenQueries(2, q);

    std::vector<double> wallV, blendV, rasterV, gpuV;
    int   glyphsLast = 0;
    int   livePagesMax = 0;

    const int total = warmup + measured;
    for (int f = 0; f < total; ++f) {
        glfwPollEvents();

        if (cfg.morph) {
            for (int a = 0; a < sweepAxes; ++a) {
                const int   ph = (f + a * period / sweepAxes) % period;
                const float tri = (ph < period / 2)
                                      ? (float)ph / (period / 2)
                                      : 2.f - (float)ph / (period / 2);  // 0..1..0
                ImVarFont::SetAxisValue(face, a, ax[a].Min + tri * (ax[a].Max - ax[a].Min));
            }
        }

        ImGui_ImplOpenGL3_NewFrame();
        ImGui_ImplGlfw_NewFrame();
        ImGui::NewFrame();

        const int cur = f & 1;
        const auto t0 = Clock::now();

        // Read the previous result for this query slot (double-buffered: no stall).
        double gpuMs = -1.0;
        if (g_gpuTimer && qPending[cur]) {
            glbench_u64 ns = 0;
            p_glGetQueryObjectui64v(q[cur], GL_QUERY_RESULT, &ns);
            gpuMs = (double)ns / 1.0e6;
            qPending[cur] = false;
        }
        if (g_gpuTimer) { p_glBeginQuery(GL_TIME_ELAPSED, q[cur]); qPending[cur] = true; }

        ImDrawList* dl = ImGui::GetBackgroundDrawList();
        ImVarFont::TextStyle st;
        st.line_height_px = ImVarFont::CalcLineHeightPx(face, em);
        ImVarFont::AddText(dl, face, em, ImVec2(40.f, 60.f), IM_COL32_WHITE, text, st);

        ImGui::Render();
        int fbW = 0, fbH = 0;
        glfwGetFramebufferSize(win, &fbW, &fbH);
        glViewport(0, 0, fbW, fbH);
        glClearColor(0.f, 0.f, 0.f, 1.f);
        glClear(GL_COLOR_BUFFER_BIT);
        ImGui_ImplOpenGL3_RenderDrawData(ImGui::GetDrawData());

        if (g_gpuTimer) p_glEndQuery(GL_TIME_ELAPSED);
        glfwSwapBuffers(win);

        const double wallMs = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();

        const ImVarFont::RenderProfile rp = ImVarFont::GetRenderProfile();
        glyphsLast = rp.glyphs;
        livePagesMax = std::max(livePagesMax, ImVarFont::glr::LivePageCount());

        if (f >= warmup) {
            wallV.push_back(wallMs);
            blendV.push_back(rp.blendMs);
            rasterV.push_back(rp.rasterMs);
            if (gpuMs >= 0.0) gpuV.push_back(gpuMs);
        }
    }
    // Drain the trailing pending query so the last measured GPU sample is counted.
    if (g_gpuTimer) {
        for (int cur = 0; cur < 2; ++cur) {
            if (qPending[cur]) {
                glbench_u64 ns = 0;
                p_glGetQueryObjectui64v(q[cur], GL_QUERY_RESULT, &ns);
                if (measured > 0) gpuV.push_back((double)ns / 1.0e6);
            }
        }
        p_glDeleteQueries(2, q);
    }

    Result r;
    r.config    = cfg.name;
    r.cull      = cull;
    r.em        = em;
    r.wall      = summarize(wallV);
    r.blend     = summarize(blendV);
    r.raster    = summarize(rasterV);
    r.gpu       = summarize(gpuV);
    r.fps       = r.wall.mean > 0 ? 1000.0 / r.wall.mean : 0.0;
    r.glyphs    = glyphsLast;
    r.glyphsPerSec = r.glyphs * r.fps;
    r.livePages = livePagesMax;
    return r;
}

static const char* glStr(GLenum e) {
    const GLubyte* s = glGetString(e);
    return s ? (const char*)s : "?";
}

int main(int argc, char** argv) {
    const char* font   = nullptr;
    const char* outDir = "research/bench_results";
    const char* label  = "";
    int frames = 120, warmup = 30;

    for (int i = 1; i < argc; ++i) {
        if      (!std::strcmp(argv[i], "--frames") && i + 1 < argc) frames = std::atoi(argv[++i]);
        else if (!std::strcmp(argv[i], "--warmup") && i + 1 < argc) warmup = std::atoi(argv[++i]);
        else if (!std::strcmp(argv[i], "--out")    && i + 1 < argc) outDir = argv[++i];
        else if (!std::strcmp(argv[i], "--label")  && i + 1 < argc) label  = argv[++i];
        else if (argv[i][0] != '-')                                 font   = argv[i];
    }
    std::vector<const char*> fontCandidates;
    if (font) fontCandidates.push_back(font);
    fontCandidates.push_back("../fonts/RobotoFlex.ttf");
    fontCandidates.push_back("fonts/RobotoFlex.ttf");
    fontCandidates.push_back("../../fonts/RobotoFlex.ttf");

    if (!glfwInit()) { std::fprintf(stderr, "bench: glfwInit failed\n"); return 1; }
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
    glfwWindowHint(GLFW_VISIBLE, GLFW_FALSE);  // hidden: a context, not a UI

    GLFWwindow* win = glfwCreateWindow(1280, 720, "VarFont bench", nullptr, nullptr);
    if (!win) { std::fprintf(stderr, "bench: window/context creation failed\n"); glfwTerminate(); return 1; }
    glfwMakeContextCurrent(win);
    glfwSwapInterval(0);   // uncapped
    loadGpuTimer();

    IMGUI_CHECKVERSION();
    ImGui::CreateContext();
    ImGui::GetIO().IniFilename = nullptr;
    ImGui::StyleColorsDark();
    ImGui_ImplGlfw_InitForOpenGL(win, true);
#if defined(IMGUI_IMPL_OPENGL_ES3)
    ImGui_ImplOpenGL3_Init("#version 300 es");
#else
    ImGui_ImplOpenGL3_Init("#version 330 core");
#endif

    if (!ImVarFont::InitRenderer((void* (*)(const char*))glfwGetProcAddress))
        std::fprintf(stderr, "bench: GPU renderer init failed; CPU fallback in use\n");

    char err[256] = {0};
    ImVarFont::Face* face = nullptr;
    const char* loaded = nullptr;
    for (const char* cand : fontCandidates) {
        face = ImVarFont::LoadFace(cand, err, (int)sizeof(err));
        if (face) { loaded = cand; break; }
    }
    if (!face) {
        std::fprintf(stderr, "bench: could not load a font (%s)\n", err[0] ? err : "no candidate found");
        return 1;
    }

    const char* specimen = "Hamburgefontstiv\nThe quick brown fox 0123456789";

    // Scenario configs. GPU-morph cell is skipped when unavailable.
    std::vector<Config> configs = {
        { "static-cache",   false, false, false, ImVarFont::RenderMode::LoopBlinn     },
        { "morph-exact-cpu", true, true,  false, ImVarFont::RenderMode::LoopBlinnLive },
        { "morph-exact-gpu", true, true,  true,  ImVarFont::RenderMode::LoopBlinnLive },
    };
    const float emSizes[] = { 48.f, 96.f, 160.f };

    std::printf("bench: font=%s%s\n", loaded,
                ImVarFont::IsVariable(face) ? "" : "  (WARNING: not a variable font)");
    std::printf("bench: GPU=%s | %s | %s\n", glStr(GL_RENDERER), glStr(GL_VENDOR), glStr(GL_VERSION));
    std::printf("bench: gpu-timer=%s  frames=%d (warmup %d)\n",
                g_gpuTimer ? "on (GL_TIME_ELAPSED)" : "off (CPU only)", frames, warmup);

    std::vector<Result> results;
    for (const Config& cfg : configs) {
        if (cfg.gpuMorph && !ImVarFont::GpuMorphAvailable()) {
            std::printf("  skip %-16s (GPU morph unavailable)\n", cfg.name);
            continue;
        }
        const bool cullSet[2] = { true, false };
        const int  nCull = cfg.slug ? 2 : 1;   // cull only affects the exact-curve path
        for (int c = 0; c < nCull; ++c) {
            for (float em : emSizes) {
                Result r = runCell(win, face, cfg, cullSet[c], em, specimen, warmup, frames);
                results.push_back(r);
                std::printf("  %-16s cull=%d em=%-4.0f | wall %.3f ms (%.0f fps)  blend %.3f  raster %.3f  gpu %.3f ms  glyphs %d  livePages %d\n",
                            r.config.c_str(), (int)r.cull, r.em,
                            r.wall.mean, r.fps, r.blend.mean, r.raster.mean, r.gpu.mean,
                            r.glyphs, r.livePages);
            }
        }
    }

    // ----- write CSV + markdown -----
    // Best-effort mkdir (ignore failure; fopen will reveal a bad path).
    {
        std::string mk = std::string("mkdir \"") + outDir + "\" 2> nul";
#if !defined(_WIN32)
        mk = std::string("mkdir -p \"") + outDir + "\"";
#endif
        std::system(mk.c_str());
    }

    // Sanitize a GPU token for the filename (GPU + optional --label; no hostname).
    std::string gpuTok = glStr(GL_RENDERER);
    for (char& ch : gpuTok) if (!std::isalnum((unsigned char)ch)) ch = '-';
    if (gpuTok.size() > 40) gpuTok.resize(40);

    std::string base = std::string(outDir) + "/" + gpuTok;
    if (label[0]) base += std::string("-") + label;

    std::time_t now = std::time(nullptr);
    char ts[64]; std::strftime(ts, sizeof(ts), "%Y-%m-%d %H:%M:%S", std::localtime(&now));

    // CSV
    if (FILE* fp = std::fopen((base + ".csv").c_str(), "wb")) {
        std::fprintf(fp, "# VarFont bench\n");
        std::fprintf(fp, "# date,%s\n", ts);
        std::fprintf(fp, "# font,%s\n", loaded);
        std::fprintf(fp, "# gpu,%s\n", glStr(GL_RENDERER));
        std::fprintf(fp, "# vendor,%s\n", glStr(GL_VENDOR));
        std::fprintf(fp, "# gl_version,%s\n", glStr(GL_VERSION));
        std::fprintf(fp, "# gpu_timer,%s\n", g_gpuTimer ? "GL_TIME_ELAPSED" : "none");
        std::fprintf(fp, "# frames,%d,warmup,%d\n", frames, warmup);
        std::fprintf(fp,
            "config,cull,em,glyphs,fps,wall_mean,wall_median,wall_p95,wall_min,wall_max,"
            "blend_mean,raster_mean,gpu_mean,gpu_median,gpu_p95,glyphs_per_sec,live_pages\n");
        for (const Result& r : results) {
            std::fprintf(fp,
                "%s,%d,%.0f,%d,%.2f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.4f,%.0f,%d\n",
                r.config.c_str(), (int)r.cull, r.em, r.glyphs, r.fps,
                r.wall.mean, r.wall.median, r.wall.p95, r.wall.lo, r.wall.hi,
                r.blend.mean, r.raster.mean, r.gpu.mean, r.gpu.median, r.gpu.p95,
                r.glyphsPerSec, r.livePages);
        }
        std::fclose(fp);
        std::printf("\nwrote %s.csv\n", base.c_str());
    } else {
        std::fprintf(stderr, "bench: could not open %s.csv for writing\n", base.c_str());
    }

    // Markdown
    if (FILE* fp = std::fopen((base + ".md").c_str(), "wb")) {
        std::fprintf(fp, "# VarFont rendering benchmark\n\n");
        std::fprintf(fp, "- **Date:** %s\n- **Font:** `%s`\n- **GPU:** %s\n- **Vendor:** %s\n",
                     ts, loaded, glStr(GL_RENDERER), glStr(GL_VENDOR));
        std::fprintf(fp, "- **GL:** %s\n- **GPU timer:** %s\n- **Frames:** %d measured (+%d warmup)\n\n",
                     glStr(GL_VERSION), g_gpuTimer ? "GL_TIME_ELAPSED" : "CPU only", frames, warmup);
        std::fprintf(fp, "| config | cull | em | glyphs | FPS | wall ms (mean) | wall p95 | blend ms | raster ms | gpu ms | glyphs/s |\n");
        std::fprintf(fp, "|---|---|---|---|---|---|---|---|---|---|---|\n");
        for (const Result& r : results) {
            std::fprintf(fp,
                "| %s | %s | %.0f | %d | %.0f | %.3f | %.3f | %.3f | %.3f | %.3f | %.0f |\n",
                r.config.c_str(), r.cull ? "on" : "off", r.em, r.glyphs, r.fps,
                r.wall.mean, r.wall.p95, r.blend.mean, r.raster.mean, r.gpu.mean, r.glyphsPerSec);
        }
        std::fclose(fp);
        std::printf("wrote %s.md\n", base.c_str());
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
