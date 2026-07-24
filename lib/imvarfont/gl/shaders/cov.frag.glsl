// cov.frag.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
// Per-edge signed trapezoidal coverage for this pixel (cell pixel space, y-up).
flat in vec4 vEdge;
out vec4 frag;
void main(){
  vec2 a = vEdge.xy;
  vec2 b = vEdge.zw;
  float dy = b.y - a.y;
  if (abs(dy) < 1e-7) { discard; }
  float pxL = floor(gl_FragCoord.x);
  float pyB = floor(gl_FragCoord.y);
  // pixel-local edge endpoints
  vec2 la = vec2(a.x - pxL, a.y - pyB);
  vec2 lb = vec2(b.x - pxL, b.y - pyB);
  // y-overlap of the edge with this pixel band [0,1]
  float ylo = max(0.0, min(la.y, lb.y));
  float yhi = min(1.0, max(la.y, lb.y));
  float ov  = yhi - ylo;
  if (ov <= 0.0) { discard; }
  // edge x at mid-height of the overlap band
  float ymid = 0.5 * (ylo + yhi);
  float t    = (ymid - la.y) / (lb.y - la.y);
  float xAt  = la.x + (lb.x - la.x) * t;
  // fraction of the pixel width to the right of the edge
  float rightFrac = clamp(1.0 - xAt, 0.0, 1.0);
  float sgn = (dy > 0.0) ? 1.0 : -1.0;
  float cov = sgn * ov * rightFrac;
  frag = vec4(cov, 0.0, 0.0, 0.0);
}
