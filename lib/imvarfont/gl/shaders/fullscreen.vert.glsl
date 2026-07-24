// fullscreen.vert.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
layout(location=0) in vec2 aPos;  // clip-space fullscreen triangle/quad
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
