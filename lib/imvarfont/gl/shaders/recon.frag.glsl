// recon.frag.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
uniform sampler2D uData;
uniform int   uTerms;
uniform float uWeight[64];
uniform vec2  uScale;
uniform vec2  uOrigin;
out vec4 frag;
void main(){
  int col = int(gl_FragCoord.x);
  vec4 v = texelFetch(uData, ivec2(col, 0), 0);  // base (design units)
  for (int t = 0; t < uTerms; ++t)  // + Σ weight·delta
    v += uWeight[t] * texelFetch(uData, ivec2(col, 1 + t), 0);
  frag = vec4(uOrigin.x + uScale.x * v.x,  // map to cell pixels (y-up)
              uOrigin.y + uScale.y * v.y,
              uOrigin.x + uScale.x * v.z,
              uOrigin.y + uScale.y * v.w);
}
