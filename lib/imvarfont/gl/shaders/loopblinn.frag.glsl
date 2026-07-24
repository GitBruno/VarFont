// loopblinn.frag.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
in vec2 vUV;
flat in float vSign;
flat in float vSolid;
out vec4 frag;
void main(){
  if (vSolid < 0.5) {
    float f = vUV.x * vUV.x - vUV.y;  // Loop-Blinn quadratic implicit
    if (f <= 0.0) discard;  // keep only the control-point side
  }
  frag = vec4(vSign, 0.0, 0.0, 0.0);
}
