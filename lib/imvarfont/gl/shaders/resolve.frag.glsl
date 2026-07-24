// resolve.frag.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
uniform highp sampler2D uCov;
uniform float uGamma;
uniform vec2 uDstOrigin;  // viewport origin in the destination texture
out vec4 frag;
void main(){
  ivec2 src = ivec2(gl_FragCoord.xy - uDstOrigin);
  float cov = texelFetch(uCov, src, 0).r;
  float a = clamp(abs(cov), 0.0, 1.0);
  a = pow(a, uGamma);
  frag = vec4(1.0, 1.0, 1.0, a);
}
