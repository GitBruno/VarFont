// loopblinn.vert.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
layout(location=0) in vec2  aPos;  // supersample pixel space (y-up)
layout(location=1) in vec2  aUV;  // Loop-Blinn (u,v); unused for solids
layout(location=2) in float aSign;  // triangle orientation sign (+/-1)
layout(location=3) in float aSolid;  // 1 = chord triangle, 0 = curve
uniform vec2 uDim;
out vec2 vUV;
flat out float vSign;
flat out float vSolid;
void main(){
  vUV = aUV; vSign = aSign; vSolid = aSolid;
  vec2 ndc = aPos / uDim * 2.0 - 1.0;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
