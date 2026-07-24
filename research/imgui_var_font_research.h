// imgui_var_font_research.h — paper / validation harness API (research tools only).

#pragma once

#include "imgui_var_font.h"

namespace ImVarFont {

struct MorphStats { float max_err; float mean_err; int points; int units_per_em; };
bool MorphValidate(Face* face, unsigned int codepoint, MorphStats* out);

struct MorphCounters { long long cell_builds; long long bisect_steps;
                       long long ft_samples;  long long pair_terms; };
void  MorphResetCounters(Face* face);
MorphCounters MorphGetCounters(const Face* face);

bool MorphPerf(Face* face, unsigned int codepoint, int iters,
               double* blend_us, double* freetype_us,
               double* blend_drag_us = nullptr);

struct CoverageReport { float max_err; float mean_err; double rms_err;
                        int w; int h; long pixels;
                        float slug_max_err; float slug_mean_err; double slug_rms_err;
                        float gather_vs_scatter; };
bool CoverageValidate(Face* face, unsigned int codepoint, float em_px,
                      CoverageReport* out,
                      float* cov_signed = nullptr,
                      float* cov_exact = nullptr,
                      float* cov_freetype = nullptr);

struct HintParityReport { float mean_diff; float max_diff; int w; int h; };
bool HintParityValidate(Face* face, unsigned int codepoint, float em_px,
                        HintParityReport* out = nullptr);

} // namespace ImVarFont
