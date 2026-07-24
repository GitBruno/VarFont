// loopblinn_resolve.frag.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
uniform highp sampler2D uCov;
uniform float uGamma;
uniform vec2  uDstOrigin;
uniform int   uSS;
out vec4 frag;
void main(){
  ivec2 d = ivec2(gl_FragCoord.xy - uDstOrigin);
  ivec2 base = d * uSS;
  float acc = 0.0;
  for (int j = 0; j < uSS; ++j) {
    for (int i = 0; i < uSS; ++i) {
      float wnd = texelFetch(uCov, base + ivec2(i, j), 0).r;
      if (abs(wnd) >= 0.5) acc += 1.0;
    }
  }
  float cov = acc / float(uSS * uSS);
  cov = pow(clamp(cov, 0.0, 1.0), uGamma);
  frag = vec4(1.0, 1.0, 1.0, cov);
}
