// cov.vert.glsl — body only; version/precision prepended at compile (IMVARFONT_GLSL_HDR)
layout(location=0) in vec2 aPos;  // quad corner, cell pixel space (y-up)
layout(location=1) in vec4 aEdge;  // edge x0,y0,x1,y1 (cell pixel space)
uniform vec2 uDim;
flat out vec4 vEdge;
void main(){
  vEdge = aEdge;
  vec2 ndc = aPos / uDim * 2.0 - 1.0;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
