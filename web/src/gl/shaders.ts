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
 * while the web demo scales each glyph cell onto the canvas, which needs
 * LINEAR-filtered UV sampling.
 */
import FULLSCREEN_BODY from '../../../lib/imvarfont/gl/shaders/fullscreen.vert.glsl?raw';
import RECON_BODY from '../../../lib/imvarfont/gl/shaders/recon.frag.glsl?raw';
import CURVE_BODY from '../../../lib/imvarfont/gl/shaders/curve.frag.glsl?raw';

/** Same header the native GLES path prepends (IMVARFONT_GLSL_HDR). */
export const GLSL_HDR = `#version 300 es
precision highp float;
precision highp int;
`;

export const FULLSCREEN_VERT = GLSL_HDR + FULLSCREEN_BODY;
export const RECON_FRAG = GLSL_HDR + RECON_BODY;
export const CURVE_FRAG = GLSL_HDR + CURVE_BODY;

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
in vec2 vUV;
out vec4 frag;
void main(){
  vec4 t = texture(uTex, vUV);
  frag = vec4(t.rgb * uColor, t.a * uAlpha);
}
`;
