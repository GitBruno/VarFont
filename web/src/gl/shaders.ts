/**
 * Shader sources for the web demo.
 *
 * The morph shaders are the NATIVE ImVarFont sources, imported verbatim from
 * lib/imvarfont/gl/shaders/*.glsl at build time. Like the native GLES build
 * (imvarfont_gl.cpp), the files are body-only and get the same
 * `#version 300 es` header prepended at compile — so the web demo runs the
 * identical reconstruction and exact-area coverage code, byte for byte.
 *
 * Only the final composite (BLIT_*) is web-specific: the native renderer
 * resolves 1:1 into the ImGui font atlas with texelFetch (resolve.frag.glsl),
 * while the web demo places each glyph cell on the canvas. 1:1 cells use
 * NEAREST; downscaled cells use LINEAR + an unsharp mask.
 */
import FULLSCREEN_BODY from '../../../lib/imvarfont/gl/shaders/fullscreen.vert.glsl?raw';
import RECON_BODY from '../../../lib/imvarfont/gl/shaders/recon.frag.glsl?raw';
import CURVE_BODY from '../../../lib/imvarfont/gl/shaders/curve.frag.glsl?raw';
import BEZIER_BODY from './bezier.frag.glsl?raw';

/** Same header the native GLES path prepends (IMVARFONT_GLSL_HDR). */
export const GLSL_HDR = `#version 300 es
precision highp float;
precision highp int;
`;

export const FULLSCREEN_VERT = GLSL_HDR + FULLSCREEN_BODY;
export const RECON_FRAG = GLSL_HDR + RECON_BODY;
export const CURVE_FRAG = GLSL_HDR + CURVE_BODY;
/** Batched variant of CURVE_FRAG reading reconstructed curves from row `uRow` of a 2D batch texture. */
export const CURVE_BATCH_FRAG =
  GLSL_HDR +
  'uniform int uRow;\n' +
  CURVE_BODY
    .replaceAll('texelFetch(uCurves, ivec2(2*i,     0), 0)', 'texelFetch(uCurves, ivec2(2*i,     uRow), 0)')
    .replaceAll('texelFetch(uCurves, ivec2(2*i + 1, 0), 0)', 'texelFetch(uCurves, ivec2(2*i + 1, uRow), 0)');
/** Web-only: SDF stroke of the reconstructed quadratics + control hull. */
export const BEZIER_FRAG = GLSL_HDR + BEZIER_BODY;

/** Web-only composite: scale a glyph coverage cell onto the canvas. */
export const BLIT_VERT = `${GLSL_HDR}
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUV;
out vec2 vUV;
void main(){
  vUV = aUV;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const BLIT_FRAG = `${GLSL_HDR}
uniform sampler2D uTex;
uniform vec3 uColor;
uniform float uAlpha;
uniform float uSharp;
uniform int uLcd;
in vec2 vUV;
out vec4 frag;
void main(){
  vec4 t = texture(uTex, vUV);
  if (uLcd != 0) {
    // 5-tap [1,2,3,2,1]/9 across RGB strips (and left/right texels) to
    // spread energy and cut rainbow fringing. Blend is per-channel
    // (CONSTANT_COLOR, ONE_MINUS_SRC_COLOR); RGB is raw coverage.
    vec2 dx = vec2(dFdx(vUV.x), 0.0);
    vec3 L = texture(uTex, vUV - dx).rgb;
    vec3 R = texture(uTex, vUV + dx).rgb;
    vec3 c = t.rgb;
    vec3 f;
    f.r = (L.g + 2.0 * L.b + 3.0 * c.r + 2.0 * c.g + c.b) / 9.0;
    f.g = (L.b + 2.0 * c.r + 3.0 * c.g + 2.0 * c.b + R.r) / 9.0;
    f.b = (c.r + 2.0 * c.g + 3.0 * c.b + 2.0 * R.r + R.g) / 9.0;
    frag = vec4(f * uAlpha, 1.0);
    return;
  }
  float a = t.a;
  if (uSharp > 0.0) {
    // Screen-space unsharp mask: 3×3 Gaussian subtracted from coverage.
    // Only used when the coverage cell is LINEAR-upscaled (covScale < 1).
    vec2 dx = vec2(dFdx(vUV.x), 0.0);
    vec2 dy = vec2(0.0, dFdy(vUV.y));
    float blur =
        texture(uTex, vUV - dx - dy).a * 0.0625
      + texture(uTex, vUV      - dy).a * 0.125
      + texture(uTex, vUV + dx - dy).a * 0.0625
      + texture(uTex, vUV - dx     ).a * 0.125
      + a * 0.25
      + texture(uTex, vUV + dx     ).a * 0.125
      + texture(uTex, vUV - dx + dy).a * 0.0625
      + texture(uTex, vUV      + dy).a * 0.125
      + texture(uTex, vUV + dx + dy).a * 0.0625;
    a = clamp(a + uSharp * (a - blur), 0.0, 1.0);
  }
  frag = vec4(t.rgb * uColor, a * uAlpha);
}
`;
