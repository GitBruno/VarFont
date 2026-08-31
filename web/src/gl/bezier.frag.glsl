// bezier.frag.glsl — web-only overlay. Strokes the reconstructed quadratics
// (same uCurves buffer as curve.frag) plus control hulls and handles.
uniform sampler2D uCurves;
uniform int   uCount;
uniform vec2  uOrigin;
uniform float uStroke;
uniform float uHull;
uniform float uHandle;
uniform int   uHotCurve;
uniform int   uHotPt;
out vec4 frag;

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
  return length(pa - ba * h);
}

// Inigo Quilez — distance to a quadratic Bézier (MIT / public shadertoy form).
float sdBezier(vec2 pos, vec2 A, vec2 B, vec2 C) {
  vec2 a = B - A;
  vec2 b = A - 2.0 * B + C;
  vec2 c = a * 2.0;
  vec2 d = A - pos;
  float bb = dot(b, b);
  if (bb < 1e-8) return sdSegment(pos, A, C);
  float kk = 1.0 / bb;
  float kx = kk * dot(a, b);
  float ky = kk * (2.0 * dot(a, a) + dot(d, b)) / 3.0;
  float kz = kk * dot(d, a);
  float p = ky - kx * kx;
  float p3 = p * p * p;
  float q = kx * (2.0 * kx * kx - 3.0 * ky) + kz;
  float h = q * q + 4.0 * p3;
  float res = 1e10;
  if (h >= 0.0) {
    h = sqrt(h);
    vec2 x = (vec2(h, -h) - q) * 0.5;
    vec2 uv = sign(x) * pow(abs(x) + 1e-20, vec2(1.0 / 3.0));
    float t = clamp(uv.x + uv.y - kx, 0.0, 1.0);
    res = length(d + (c + b * t) * t);
  } else {
    float z = sqrt(max(-p, 0.0));
    float v = acos(clamp(q / (p * z * 2.0), -1.0, 1.0)) / 3.0;
    float m = cos(v);
    float n = sin(v) * 1.732050808;
    vec3 t = clamp(vec3(m + m, -n - m, n - m) * z - kx, 0.0, 1.0);
    res = min(length(d + (c + b * t.x) * t.x), length(d + (c + b * t.y) * t.y));
  }
  return res;
}

float aa(float dist, float halfW) {
  return 1.0 - smoothstep(halfW - 0.75, halfW + 0.75, dist);
}

void main() {
  vec2 p = gl_FragCoord.xy - uOrigin;
  float dStroke = 1e10;
  float dHull = 1e10;
  float dOn = 1e10;
  float dOff = 1e10;
  float dHot = 1e10;
  for (int i = 0; i < uCount; ++i) {
    vec4 t0 = texelFetch(uCurves, ivec2(2 * i, 0), 0);
    vec2 t1 = texelFetch(uCurves, ivec2(2 * i + 1, 0), 0).xy;
    vec2 P0 = t0.xy, P1 = t0.zw, P2 = t1;
    dStroke = min(dStroke, sdBezier(p, P0, P1, P2));
    dHull = min(dHull, min(sdSegment(p, P0, P1), sdSegment(p, P1, P2)));
    dOn = min(dOn, min(length(p - P0), length(p - P2)));
    dOff = min(dOff, length(p - P1));
    if (i == uHotCurve) {
      vec2 hp = uHotPt == 0 ? P0 : uHotPt == 1 ? P1 : P2;
      dHot = min(dHot, length(p - hp));
    }
  }
  float stroke = aa(dStroke, uStroke);
  float hull = aa(dHull, uHull);
  float on = aa(dOn, uHandle);
  float off = aa(dOff, uHandle * 0.85);
  float hot = aa(dHot, uHandle + 2.0);

  vec3 col = vec3(0.0);
  float a = 0.0;
  // Control polygon under the curve.
  col += vec3(0.55, 0.2, 0.85) * hull;
  a = max(a, hull * 0.7);
  // Live reconstructed quadratic.
  col += vec3(1.0, 0.92, 0.35) * stroke;
  a = max(a, stroke);
  // Off-curve handles (cyan), on-curve points (white).
  col = mix(col, vec3(0.25, 0.9, 1.0), off);
  a = max(a, off);
  col = mix(col, vec3(1.0), on);
  a = max(a, on);
  col = mix(col, vec3(1.0, 0.35, 0.2), hot);
  a = max(a, hot);
  if (a < 0.01) discard;
  frag = vec4(col, clamp(a, 0.0, 1.0));
}
