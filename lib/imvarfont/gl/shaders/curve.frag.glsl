// curve.frag.glsl — exact-area coverage (body only; HDR prepended at compile)
//
// Attribution:
//   Eric Lengyel — Slug algorithm (SlugPixelShader.hlsl, MIT; JCGT 2017; PD patent).
//   ImVarFont — convex-hull cull instead of Slug band tables for moving outlines.
//
uniform sampler2D uCurves;
uniform int   uCount;
uniform vec2  uOrigin;
uniform float uGamma;
uniform int   uCull;  // 1 = apply the convex-hull cull, 0 = brute force (A/B)
uniform int   uLcd;   // 0 = grayscale alpha (native default), 1 = RGB LCD strips
out vec4 frag;
// Real roots of a t^2 + b t + c in (0,1); absent roots returned as -1. Uses
// the numerically stable form (q = -(b + sign(b) sqrt(disc))/2) to avoid the
// catastrophic cancellation of (-b +/- sqrt) for near-linear quadratics.
vec2 roots01(float a, float b, float c){
  vec2 r = vec2(-1.0);
  if (abs(a) < 1e-7){
    if (abs(b) > 1e-12){ float t = -c / b; if (t > 0.0 && t < 1.0) r.x = t; }
    return r;
  }
  float disc = b * b - 4.0 * a * c;
  if (disc < 0.0) return r;
  float sd = sqrt(disc);
  float q  = -0.5 * (b + (b >= 0.0 ? sd : -sd));
  float t0 = (abs(q) > 1e-20) ? q / a       : -b / (2.0 * a);
  float t1 = (abs(q) > 1e-20) ? c / q       : t0;
  if (t0 > 0.0 && t0 < 1.0) r.x = t0;
  if (t1 > 0.0 && t1 < 1.0) r.y = t1;
  return r;
}
void main(){
  vec2 rc = gl_FragCoord.xy - uOrigin;  // cell-local pixel coord (y-up)
  float px = floor(rc.x), py = floor(rc.y);
  float yb0 = py, yb1 = py + 1.0, K = px + 1.0;

  // Grayscale path is the native default (uLcd unset → 0). Keep it bit-identical.
  if (uLcd == 0){
    float acc = 0.0;
    for (int i = 0; i < uCount; ++i){
      vec4 t0 = texelFetch(uCurves, ivec2(2*i,     0), 0);
      vec2 t1 = texelFetch(uCurves, ivec2(2*i + 1, 0), 0).xy;
      vec2 P0 = t0.xy, P1 = t0.zw, P2 = t1;
      // ImVarFont: convex-hull cull (substitute for Slug band tables on moving outlines).
      // Quadratic ⊆ control-point bbox: skip if bbox misses pixel row [yb0,yb1]
      // or lies fully right of the pixel (min x >= K). Exact; no band rebuild.
      if (uCull != 0){
        float cyl = min(P0.y, min(P1.y, P2.y));
        float cyh = max(P0.y, max(P1.y, P2.y));
        if (cyh <= yb0 || cyl >= yb1) continue;
        if (min(P0.x, min(P1.x, P2.x)) >= K) continue;
      }
      vec2 A = P0 - 2.0 * P1 + P2;  // q(t) = A t^2 + B t + C
      vec2 B = 2.0 * (P1 - P0);
      vec2 C = P0;
      float bp[10];
      int n = 0; bp[n++] = 0.0; bp[n++] = 1.0;
      vec2 r;
      r = roots01(A.y, B.y, C.y - yb0); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
      r = roots01(A.y, B.y, C.y - yb1); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
      r = roots01(A.x, B.x, C.x - px ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
      r = roots01(A.x, B.x, C.x - K  ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
      for (int ii = 1; ii < n; ++ii){  // insertion sort breakpoints
        float key = bp[ii]; int jj = ii - 1;
        for (; jj >= 0 && bp[jj] > key; --jj) bp[jj + 1] = bp[jj];
        bp[jj + 1] = key;
      }
      for (int s = 0; s + 1 < n; ++s){
        float a = bp[s], b = bp[s + 1];
        if (b - a < 1e-7) continue;
        float tm = 0.5 * (a + b);
        float ym = (A.y * tm + B.y) * tm + C.y;
        if (ym <= yb0 || ym >= yb1) continue;  // band-clip in y
        float xm = (A.x * tm + B.x) * tm + C.x;
        float cl = K - xm;
        if (cl <= 0.0) continue;  // pixel fully left of curve
        if (cl >= 1.0){  // pixel fully right: integral of qy'
          acc += ((A.y * b + B.y) * b + C.y) - ((A.y * a + B.y) * a + C.y);
        } else {  // straddle: integral of (K-qx) qy'
          float a2 = -A.x, a1 = -B.x, a0 = K - C.x, b1 = 2.0 * A.y, b0 = B.y;
          float c3 = a2 * b1;
          float c2 = a2 * b0 + a1 * b1;
          float c1 = a1 * b0 + a0 * b1;
          float c0 = a0 * b0;
          float Fb = (((c3 * 0.25) * b + c2 / 3.0) * b + c1 * 0.5) * b * b + c0 * b;
          float Fa = (((c3 * 0.25) * a + c2 / 3.0) * a + c1 * 0.5) * a * a + c0 * a;
          acc += Fb - Fa;
        }
      }
    }
    if (acc != acc) acc = 0.0;  // neutralize any stray NaN (no white boxes)
    float cov = clamp(abs(acc), 0.0, 1.0);
    cov = pow(cov, uGamma);
    frag = vec4(1.0, 1.0, 1.0, cov);
    return;
  }

  // LCD: same signed-area integral on three 1/3-px strips. Y-band roots are
  // shared; extra x-planes at px+1/3 and px+2/3 keep intervals inside a strip.
  float K0 = px + 1.0 / 3.0, K1 = px + 2.0 / 3.0;
  vec3 acc3 = vec3(0.0);
  for (int i = 0; i < uCount; ++i){
    vec4 t0 = texelFetch(uCurves, ivec2(2*i,     0), 0);
    vec2 t1 = texelFetch(uCurves, ivec2(2*i + 1, 0), 0).xy;
    vec2 P0 = t0.xy, P1 = t0.zw, P2 = t1;
    if (uCull != 0){
      float cyl = min(P0.y, min(P1.y, P2.y));
      float cyh = max(P0.y, max(P1.y, P2.y));
      if (cyh <= yb0 || cyl >= yb1) continue;
      if (min(P0.x, min(P1.x, P2.x)) >= K) continue;
    }
    vec2 A = P0 - 2.0 * P1 + P2;
    vec2 B = 2.0 * (P1 - P0);
    vec2 C = P0;
    float bp[16];
    int n = 0; bp[n++] = 0.0; bp[n++] = 1.0;
    vec2 r;
    r = roots01(A.y, B.y, C.y - yb0); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    r = roots01(A.y, B.y, C.y - yb1); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    r = roots01(A.x, B.x, C.x - px ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    r = roots01(A.x, B.x, C.x - K0 ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    r = roots01(A.x, B.x, C.x - K1 ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    r = roots01(A.x, B.x, C.x - K  ); if (r.x >= 0.0) bp[n++] = r.x; if (r.y >= 0.0) bp[n++] = r.y;
    for (int ii = 1; ii < n; ++ii){
      float key = bp[ii]; int jj = ii - 1;
      for (; jj >= 0 && bp[jj] > key; --jj) bp[jj + 1] = bp[jj];
      bp[jj + 1] = key;
    }
    for (int s = 0; s + 1 < n; ++s){
      float a = bp[s], b = bp[s + 1];
      if (b - a < 1e-7) continue;
      float tm = 0.5 * (a + b);
      float ym = (A.y * tm + B.y) * tm + C.y;
      if (ym <= yb0 || ym >= yb1) continue;
      float xm = (A.x * tm + B.x) * tm + C.x;
      float dy = ((A.y * b + B.y) * b + C.y) - ((A.y * a + B.y) * a + C.y);
      float a2 = -A.x, a1 = -B.x, b1 = 2.0 * A.y, b0 = B.y;
      float c3 = a2 * b1, c2 = a2 * b0 + a1 * b1;
      // Three strips [px,K0], [K0,K1], [K1,K]. Area / (1/3) → coverage in [0,1].
      float w = 1.0 / 3.0;
      for (int k = 0; k < 3; ++k){
        float x1 = (k == 0) ? (px + w) : (k == 1) ? (px + 2.0 * w) : K;
        float cl = x1 - xm;
        if (cl <= 0.0) continue;
        float add;
        if (cl >= w) add = dy;
        else {
          float a0 = x1 - C.x;
          float c1 = a1 * b0 + a0 * b1, c0 = a0 * b0;
          float Fb = (((c3 * 0.25) * b + c2 / 3.0) * b + c1 * 0.5) * b * b + c0 * b;
          float Fa = (((c3 * 0.25) * a + c2 / 3.0) * a + c1 * 0.5) * a * a + c0 * a;
          add = (Fb - Fa) / w;
        }
        if (k == 0) acc3.x += add;
        else if (k == 1) acc3.y += add;
        else acc3.z += add;
      }
    }
  }
  if (acc3.x != acc3.x) acc3.x = 0.0;
  if (acc3.y != acc3.y) acc3.y = 0.0;
  if (acc3.z != acc3.z) acc3.z = 0.0;
  vec3 lcd = pow(clamp(abs(acc3), 0.0, 1.0), vec3(uGamma));
  frag = vec4(lcd, 1.0);
}
