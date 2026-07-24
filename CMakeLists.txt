cmake_minimum_required(VERSION 3.20)
project(VarFont VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Build for OpenGL ES 3.0 instead of desktop GL 3.3 (e.g. Raspberry Pi). Enables
# the GLES path in the analytic renderer, ImGui's ES backend, and a GLES context
# in the example. Default OFF (desktop).
option(IMVARFONT_GLES "Target OpenGL ES 3.0 (Raspberry Pi / embedded)" OFF)

# ---------------------------------------------------------------------------
# Dependencies
#
# FreeType must be present on the system (or via vcpkg toolchain).
# imgui and glfw are fetched at configure time so users don't need to install
# them manually.
# ---------------------------------------------------------------------------

find_package(Freetype REQUIRED)
find_package(OpenGL   REQUIRED)

# GL libraries to link: desktop GL via the imported target, or GLES v2 + EGL on
# embedded targets (Raspberry Pi etc.).
if(IMVARFONT_GLES)
    set(IMVARFONT_GL_LIBS GLESv2 EGL)
    message(STATUS "ImVarFont: targeting OpenGL ES 3.0")
else()
    set(IMVARFONT_GL_LIBS OpenGL::GL)
endif()

include(FetchContent)

# HarfBuzz (GPOS/OpenType layout kerning) — optional but enabled when found
find_package(PkgConfig QUIET)
set(IMVARFONT_HARFBUZZ_FOUND FALSE)
if(PkgConfig_FOUND)
    pkg_check_modules(HARFBUZZ QUIET IMPORTED_TARGET harfbuzz)
    if(HARFBUZZ_FOUND)
        set(IMVARFONT_HARFBUZZ_FOUND TRUE)
    endif()
endif()

# Dear ImGui  (docking branch – enables ImGuiDockspace for future use)
FetchContent_Declare(imgui
    GIT_REPOSITORY https://github.com/ocornut/imgui.git
    GIT_TAG        docking
    GIT_SHALLOW    TRUE
)

# GLFW
FetchContent_Declare(glfw
    GIT_REPOSITORY https://github.com/glfw/glfw.git
    GIT_TAG        3.4
    GIT_SHALLOW    TRUE
)
set(GLFW_BUILD_DOCS     OFF CACHE BOOL "" FORCE)
set(GLFW_BUILD_TESTS    OFF CACHE BOOL "" FORCE)
set(GLFW_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(GLFW_INSTALL        OFF CACHE BOOL "" FORCE)

FetchContent_MakeAvailable(imgui glfw)

# ---------------------------------------------------------------------------
# Build imgui as a static library (imgui has no CMakeLists of its own)
# ---------------------------------------------------------------------------

add_library(imgui_impl STATIC
    ${imgui_SOURCE_DIR}/imgui.cpp
    ${imgui_SOURCE_DIR}/imgui_draw.cpp
    ${imgui_SOURCE_DIR}/imgui_tables.cpp
    ${imgui_SOURCE_DIR}/imgui_widgets.cpp
    ${imgui_SOURCE_DIR}/backends/imgui_impl_glfw.cpp
    ${imgui_SOURCE_DIR}/backends/imgui_impl_opengl3.cpp
    ${imgui_SOURCE_DIR}/misc/freetype/imgui_freetype.cpp
)
target_compile_definitions(imgui_impl PUBLIC IMGUI_ENABLE_FREETYPE)
if(IMVARFONT_GLES)
    target_compile_definitions(imgui_impl PUBLIC IMGUI_IMPL_OPENGL_ES3)
endif()
target_include_directories(imgui_impl PUBLIC
    ${imgui_SOURCE_DIR}
    ${imgui_SOURCE_DIR}/backends
)
target_link_libraries(imgui_impl PUBLIC glfw ${IMVARFONT_GL_LIBS} Freetype::Freetype)

# ---------------------------------------------------------------------------
# ImVarFont engine (vendored snapshot under lib/imvarfont/)
# ---------------------------------------------------------------------------

set(IMVARFONT_DIR ${CMAKE_CURRENT_SOURCE_DIR}/lib/imvarfont)
set(IMVARFONT_SHADER_DIR ${IMVARFONT_DIR}/gl/shaders)
set(IMVARFONT_SHADER_EMBED ${IMVARFONT_DIR}/gl/shaders_embed.inc)
set(IMVARFONT_SHADERS
    ${IMVARFONT_SHADER_DIR}/cov.vert.glsl
    ${IMVARFONT_SHADER_DIR}/cov.frag.glsl
    ${IMVARFONT_SHADER_DIR}/fullscreen.vert.glsl
    ${IMVARFONT_SHADER_DIR}/resolve.frag.glsl
    ${IMVARFONT_SHADER_DIR}/loopblinn.vert.glsl
    ${IMVARFONT_SHADER_DIR}/loopblinn.frag.glsl
    ${IMVARFONT_SHADER_DIR}/loopblinn_resolve.frag.glsl
    ${IMVARFONT_SHADER_DIR}/curve.frag.glsl
    ${IMVARFONT_SHADER_DIR}/recon.frag.glsl
)

# Regenerate the committed embed header when .glsl sources change (Python optional).
find_package(Python3 COMPONENTS Interpreter)
if(Python3_Interpreter_FOUND)
    add_custom_command(
        OUTPUT ${IMVARFONT_SHADER_EMBED}
        COMMAND ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/research/tools/embed_shaders.py
                ${IMVARFONT_SHADER_DIR}
                ${IMVARFONT_SHADER_EMBED}
        DEPENDS ${IMVARFONT_SHADERS}
                ${CMAKE_CURRENT_SOURCE_DIR}/research/tools/embed_shaders.py
        COMMENT "Embedding ImVarFont GLSL shaders"
        VERBATIM
    )
else()
    message(STATUS "ImVarFont: Python3 not found — using committed shaders_embed.inc")
endif()

add_library(imvarfont STATIC
    ${IMVARFONT_DIR}/morph/imgui_var_font.cpp
    ${IMVARFONT_DIR}/gl/imvarfont_gl.cpp
    ${IMVARFONT_SHADER_EMBED}
)
set_source_files_properties(${IMVARFONT_SHADER_EMBED} PROPERTIES HEADER_FILE_ONLY TRUE)
set_source_files_properties(
    ${IMVARFONT_DIR}/gl/imvarfont_gl.cpp
    PROPERTIES OBJECT_DEPENDS ${IMVARFONT_SHADER_EMBED}
)
target_include_directories(imvarfont PUBLIC
    ${IMVARFONT_DIR}/morph
    ${IMVARFONT_DIR}/gl
    ${imgui_SOURCE_DIR}            # for imgui.h
)
target_link_libraries(imvarfont PUBLIC
    Freetype::Freetype
    imgui_impl
    ${IMVARFONT_GL_LIBS}
)
# ES selection comes from imgui_impl's PUBLIC IMGUI_IMPL_OPENGL_ES3 (inherited
# transitively); no separate ImVarFont flag is needed.
if(IMVARFONT_HARFBUZZ_FOUND)
    target_compile_definitions(imvarfont PUBLIC IMVARFONT_USE_HARFBUZZ)
    target_link_libraries(imvarfont PUBLIC PkgConfig::HARFBUZZ)
    message(STATUS "ImVarFont: HarfBuzz enabled (GPOS kerning)")
else()
    message(STATUS "ImVarFont: HarfBuzz not found — legacy kern table only")
endif()

# ---------------------------------------------------------------------------
# morph_probe — headless axis-morph validation harness (no window/GL context).
# Compares the knot-lattice morph blend against FreeType ground truth.
# ---------------------------------------------------------------------------

add_executable(morph_probe
    research/morph_probe.cpp
    research/imgui_var_font_research.cpp
)
target_include_directories(morph_probe PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/research
    ${imgui_SOURCE_DIR}
)
target_link_libraries(morph_probe PRIVATE
    imvarfont
    imgui_impl
    glfw
    ${IMVARFONT_GL_LIBS}
    Freetype::Freetype
)
set_target_properties(morph_probe PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/research
)

# ---------------------------------------------------------------------------
# bench — deterministic rendering benchmark (hidden GL window). Drives the fixed
# scenario matrix and writes CSV/markdown with GPU timer-query timings.
# ---------------------------------------------------------------------------

add_executable(bench
    research/bench.cpp
)
target_include_directories(bench PRIVATE
    ${imgui_SOURCE_DIR}
    ${imgui_SOURCE_DIR}/backends
)
target_link_libraries(bench PRIVATE
    imvarfont
    imgui_impl
    glfw
    ${IMVARFONT_GL_LIBS}
    Freetype::Freetype
)
set_target_properties(bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/research
)

# ---------------------------------------------------------------------------
# gridfit_capture — render a small-em specimen with designer-zone grid-fit off vs
# on (hidden GL window) and dump both coverage buffers for the paper's A/B figure.
# ---------------------------------------------------------------------------

add_executable(gridfit_capture
    research/gridfit_capture.cpp
)
target_include_directories(gridfit_capture PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/research
    ${imgui_SOURCE_DIR}
    ${imgui_SOURCE_DIR}/backends
)
target_link_libraries(gridfit_capture PRIVATE
    imvarfont
    imgui_impl
    glfw
    ${IMVARFONT_GL_LIBS}
    Freetype::Freetype
)
set_target_properties(gridfit_capture PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/research
)

# ---------------------------------------------------------------------------
# slug_nobands_probe — CPU parity tests for SlugPixelShaderNoBands.hlsl
# (dual-ray + hull cull vs banded reference). No GL / FreeType.
# ---------------------------------------------------------------------------

add_executable(slug_nobands_probe
    research/slug_nobands_probe.cpp
    research/slug_cpu.cpp
)
target_include_directories(slug_nobands_probe PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/research
)
set_target_properties(slug_nobands_probe PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/research
)

add_executable(slug_nobands_bench
    research/slug_nobands_bench.cpp
    research/slug_cpu.cpp
)
target_include_directories(slug_nobands_bench PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/research
)
set_target_properties(slug_nobands_bench PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/research
)
