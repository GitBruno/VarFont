import type { GlyphCurves, Seg } from '../font/hb';
import { GPU_MAX_TERMS, termWeight, type MorphCell, type TermEntry } from '../morph/cell';
import {
  BLIT_FRAG,
  BLIT_VERT,
  CURVE_FRAG,
  FULLSCREEN_VERT,
  RECON_FRAG,
} from './shaders';

export interface QuadCurve {
  p: [number, number, number, number, number, number]; // p0x,p0y,p1x,p1y,p2x,p2y
}

export interface GlyphDraw {
  cell: MorphCell;
  /** Pen position in design units (layout). */
  penX: number;
  penY: number;
  /** Screen origin of text block (CSS px, top-left of em box). */
  originX: number;
  originY: number;
  /** Design → CSS px scale (emPx / upem). */
  scale: number;
  /** Baseline offset from originY in CSS px (ascender). */
  baseline: number;
  /** Tint (default white). */
  color?: [number, number, number];
  /** Opacity (default 1). */
  alpha?: number;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'compile error';
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

function link(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('createProgram failed');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'link error';
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function toQuad(s: Seg): QuadCurve {
  if (s.type === 'line') {
    const p0 = s.p[0]!;
    const p1 = s.p[1]!;
    return {
      p: [p0.x, p0.y, 0.5 * (p0.x + p1.x), 0.5 * (p0.y + p1.y), p1.x, p1.y],
    };
  }
  const a = s.p[0]!;
  const b = s.p[1]!;
  const c = s.p[2]!;
  return { p: [a.x, a.y, b.x, b.y, c.x, c.y] };
}

function curvesToQuads(g: GlyphCurves): QuadCurve[] {
  return g.segs.map(toQuad);
}

/** Delta in quad space: quote(base+Δ) − quote(base). */
function termDeltaQuads(base: GlyphCurves, delta: GlyphCurves): QuadCurve[] {
  const out: QuadCurve[] = [];
  for (let i = 0; i < base.segs.length; i++) {
    const bs = base.segs[i]!;
    const ds = delta.segs[i]!;
    const sum: Seg = {
      type: bs.type,
      p: bs.p.map((p, j) => ({ x: p.x + ds.p[j]!.x, y: p.y + ds.p[j]!.y })),
    };
    const bq = toQuad(bs);
    const sq = toQuad(sum);
    out.push({
      p: [
        sq.p[0] - bq.p[0],
        sq.p[1] - bq.p[1],
        sq.p[2] - bq.p[2],
        sq.p[3] - bq.p[3],
        sq.p[4] - bq.p[4],
        sq.p[5] - bq.p[5],
      ],
    });
  }
  return out;
}

interface GpuGlyph {
  dataTex: WebGLTexture;
  count: number;
  termN: number;
  terms: TermEntry[];
  /** Packed recon rows (base + terms, design units) for the CPU-recon path. */
  rowsData: Float32Array;
  /** current cell size (viewport sub-rect) */
  cellW: number;
  cellH: number;
  /** allocated texture size (grow-only to avoid per-frame realloc) */
  texW: number;
  texH: number;
  covTex: WebGLTexture;
  covFbo: WebGLFramebuffer;
  /** Cache key of the last rendered coverage (skip re-render for repeats). */
  lastKey: string;
}

export class MorphRenderer {
  readonly gl: WebGL2RenderingContext;
  readonly ok: boolean;
  readonly error: string | null;

  private reconProg!: WebGLProgram;
  private curveProg!: WebGLProgram;
  private blitProg!: WebGLProgram;
  private quadVao!: WebGLVertexArrayObject;
  private blitVao!: WebGLVertexArrayObject;
  private blitVbo!: WebGLBuffer;
  private reconTex: WebGLTexture | null = null;
  private reconFbo: WebGLFramebuffer | null = null;
  private reconWidth = 0;
  private gpu = new Map<number, GpuGlyph>();
  private gamma = 1 / 1.4;
  private dpr = 1;
  private reconScratch = new Float32Array(0);
  /** Adaptive coverage-resolution factor (lowered when frames run long). */
  quality = 1;

  /** Feed the last frame time; adjusts coverage resolution toward ~60 fps. */
  adaptQuality(frameMs: number): void {
    if (frameMs > 22) this.quality = Math.max(0.35, this.quality * 0.93);
    else if (frameMs < 14) this.quality = Math.min(1, this.quality * 1.02);
  }

  /** Drop all per-glyph GPU state (e.g. when a different font is loaded). */
  clearGlyphs(): void {
    const gl = this.gl;
    for (const g of this.gpu.values()) {
      gl.deleteTexture(g.dataTex);
      gl.deleteTexture(g.covTex);
      gl.deleteFramebuffer(g.covFbo);
    }
    this.gpu.clear();
  }

  private uRecon!: {
    data: WebGLUniformLocation;
    terms: WebGLUniformLocation;
    weight: WebGLUniformLocation;
    scale: WebGLUniformLocation;
    origin: WebGLUniformLocation;
  };
  private uCurve!: {
    curves: WebGLUniformLocation;
    count: WebGLUniformLocation;
    origin: WebGLUniformLocation;
    gamma: WebGLUniformLocation;
    cull: WebGLUniformLocation;
  };
  private uBlit!: {
    tex: WebGLUniformLocation;
    color: WebGLUniformLocation;
    alpha: WebGLUniformLocation;
  };

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.gl = null as unknown as WebGL2RenderingContext;
      this.ok = false;
      this.error = 'WebGL2 is required for the VarFont morph demo.';
      return;
    }
    this.gl = gl;
    const ext = gl.getExtension('EXT_color_buffer_float');
    if (!ext) {
      this.ok = false;
      this.error =
        'EXT_color_buffer_float is required (RGBA32F render targets for GPU morph reconstruction).';
      return;
    }

    try {
      this.reconProg = link(gl, FULLSCREEN_VERT, RECON_FRAG);
      this.curveProg = link(gl, FULLSCREEN_VERT, CURVE_FRAG);
      this.blitProg = link(gl, BLIT_VERT, BLIT_FRAG);
    } catch (e) {
      this.ok = false;
      this.error = e instanceof Error ? e.message : String(e);
      return;
    }

    this.uRecon = {
      data: gl.getUniformLocation(this.reconProg, 'uData')!,
      terms: gl.getUniformLocation(this.reconProg, 'uTerms')!,
      weight: gl.getUniformLocation(this.reconProg, 'uWeight[0]')!,
      scale: gl.getUniformLocation(this.reconProg, 'uScale')!,
      origin: gl.getUniformLocation(this.reconProg, 'uOrigin')!,
    };
    this.uCurve = {
      curves: gl.getUniformLocation(this.curveProg, 'uCurves')!,
      count: gl.getUniformLocation(this.curveProg, 'uCount')!,
      origin: gl.getUniformLocation(this.curveProg, 'uOrigin')!,
      gamma: gl.getUniformLocation(this.curveProg, 'uGamma')!,
      cull: gl.getUniformLocation(this.curveProg, 'uCull')!,
    };
    this.uBlit = {
      tex: gl.getUniformLocation(this.blitProg, 'uTex')!,
      color: gl.getUniformLocation(this.blitProg, 'uColor')!,
      alpha: gl.getUniformLocation(this.blitProg, 'uAlpha')!,
    };

    // Fullscreen triangle
    this.quadVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.quadVao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.blitVao = gl.createVertexArray()!;
    this.blitVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.blitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blitVbo);
    gl.bufferData(gl.ARRAY_BUFFER, 16 * 4, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);

    this.ok = true;
    this.error = null;
  }

  private ensureRecon(width: number): void {
    const gl = this.gl;
    if (this.reconTex && this.reconWidth >= width) return;
    if (this.reconTex) gl.deleteTexture(this.reconTex);
    if (this.reconFbo) gl.deleteFramebuffer(this.reconFbo);
    this.reconWidth = Math.max(width, 4);
    this.reconTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      this.reconWidth,
      1,
      0,
      gl.RGBA,
      gl.FLOAT,
      null,
    );
    this.reconFbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.reconFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.reconTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private uploadCell(glyphId: number, cell: MorphCell): GpuGlyph | null {
    const gl = this.gl;
    if (!cell.ok || cell.base.segs.length === 0) return null;
    const baseQ = curvesToQuads(cell.base);
    const count = baseQ.length;
    const terms: TermEntry[] = cell.terms;
    const deltaRows: QuadCurve[][] = terms.map((t) => termDeltaQuads(cell.base, t.curves));
    const termN = terms.length;
    const rows = 1 + termN;
    const buf = new Float32Array(2 * count * rows * 4);
    const put = (row: number, src: QuadCurve[]) => {
      for (let i = 0; i < count; i++) {
        const o = (row * (2 * count) + 2 * i) * 4;
        const p = src[i]!.p;
        buf[o] = p[0];
        buf[o + 1] = p[1];
        buf[o + 2] = p[2];
        buf[o + 3] = p[3];
        buf[o + 4] = p[4];
        buf[o + 5] = p[5];
        buf[o + 6] = 0;
        buf[o + 7] = 0;
      }
    };
    put(0, baseQ);
    for (let t = 0; t < termN; t++) put(1 + t, deltaRows[t]!);

    let g = this.gpu.get(glyphId);
    if (!g) {
      const dataTex = gl.createTexture()!;
      const covTex = gl.createTexture()!;
      const covFbo = gl.createFramebuffer()!;
      g = {
        dataTex,
        count,
        termN,
        terms,
        rowsData: buf,
        cellW: 1,
        cellH: 1,
        texW: 0,
        texH: 0,
        covTex,
        covFbo,
        lastKey: '',
      };
      this.gpu.set(glyphId, g);
    }

    // GPU reconstruction handles up to the native uWeight[64] budget; larger
    // cells reconstruct control points on the CPU (native kReconMaxTerms
    // behavior), so the data texture is only needed for the GPU path.
    if (termN <= GPU_MAX_TERMS) {
      gl.bindTexture(gl.TEXTURE_2D, g.dataTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2 * count, rows, 0, gl.RGBA, gl.FLOAT, buf);
    }
    g.count = count;
    g.termN = termN;
    g.terms = terms;
    g.rowsData = buf;
    g.lastKey = '';
    cell.gpuDirty = false;
    return g;
  }

  private ensureCov(g: GpuGlyph, w: number, h: number): void {
    const gl = this.gl;
    g.cellW = w;
    g.cellH = h;
    if (g.texW >= w && g.texH >= h) return;
    // Grow-only, padded allocation: cell sizes fluctuate every frame during a
    // morph, and reallocating textures per frame stalls the pipeline.
    const pow2 = (v: number) => 1 << Math.ceil(Math.log2(Math.max(1, v)));
    g.texW = Math.max(g.texW, pow2(w));
    g.texH = Math.max(g.texH, pow2(h));
    gl.bindTexture(gl.TEXTURE_2D, g.covTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, g.texW, g.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, g.covFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, g.covTex, 0);
    // Clear the whole allocation once: LINEAR edge sampling must never see
    // uninitialized texels next to the active cell.
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, g.texW, g.texH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  beginFrame(cssW: number, cssH: number, dpr: number): void {
    const gl = this.gl;
    this.dpr = dpr;
    const w = Math.max(1, Math.floor(cssW * dpr));
    const h = Math.max(1, Math.floor(cssH * dpr));
    const canvas = gl.canvas as HTMLCanvasElement;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  drawGlyph(glyphId: number, draw: GlyphDraw): void {
    const gl = this.gl;
    const cell = draw.cell;
    if (!cell.ok) return;

    let g = this.gpu.get(glyphId);
    if (!g || cell.gpuDirty) {
      g = this.uploadCell(glyphId, cell) ?? undefined;
      if (!g) return;
    }

    const pad = 2;
    const scale = draw.scale;
    const dpr = this.dpr;
    // Per-term weights (hat/cross terms encode their own falloff).
    const weights = new Float32Array(Math.max(GPU_MAX_TERMS, g.termN));
    for (let t = 0; t < g.termN; t++) {
      weights[t] = termWeight(g.terms[t]!, cell.frac);
    }
    // Conservative bbox from cell base+delta extents (design units)
    let minX = 1e30,
      minY = 1e30,
      maxX = -1e30,
      maxY = -1e30;
    for (let s = 0; s < cell.base.segs.length; s++) {
      const base = cell.base.segs[s]!;
      for (let j = 0; j < base.p.length; j++) {
        let x = base.p[j]!.x;
        let y = base.p[j]!.y;
        for (let t = 0; t < g.termN; t++) {
          const w = weights[t]!;
          if (w === 0) continue;
          const d = g.terms[t]!.curves.segs[s]!.p[j]!;
          x += w * d.x;
          y += w * d.y;
        }
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
    if (!(maxX > minX && maxY > minY)) return;

    // Coverage cell in device pixels, scaled by adaptive quality.
    const cellW0 = (maxX - minX) * scale * dpr;
    const cellH0 = (maxY - minY) * scale * dpr;
    const maxDim = 512;
    let covScale = this.quality;
    const capped = Math.max(cellW0, cellH0) * covScale;
    if (capped > maxDim) covScale *= maxDim / capped;
    const cellW = Math.max(1, Math.ceil(cellW0 * covScale) + pad * 2);
    const cellH = Math.max(1, Math.ceil(cellH0 * covScale) + pad * 2);
    const sx = scale * dpr * covScale;
    const sy = scale * dpr * covScale;

    this.ensureCov(g, cellW, cellH);
    this.ensureRecon(2 * g.count);

    const originX = pad - minX * sx;
    const originY = pad - minY * sy;

    // Repeated instances (e.g. poster marquee) reuse this frame's coverage
    // when the weights and cell size are unchanged.
    let key = `${cellW}x${cellH}`;
    for (let t = 0; t < g.termN; t++) key += `,${weights[t]}`;
    if (g.lastKey !== key) {
      g.lastKey = key;

      // Pass 1: reconstruct base + Σ weight·delta into cell pixel space.
      if (g.termN <= GPU_MAX_TERMS) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.reconFbo);
        gl.viewport(0, 0, 2 * g.count, 1);
        gl.disable(gl.BLEND);
        gl.useProgram(this.reconProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, g.dataTex);
        gl.uniform1i(this.uRecon.data, 0);
        gl.uniform1i(this.uRecon.terms, g.termN);
        if (g.termN > 0) gl.uniform1fv(this.uRecon.weight, weights.subarray(0, GPU_MAX_TERMS));
        gl.uniform2f(this.uRecon.scale, sx, sy);
        gl.uniform2f(this.uRecon.origin, originX, originY);
        gl.bindVertexArray(this.quadVao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } else {
        // Native kReconMaxTerms fallback: reconstruct control points on the
        // CPU and upload; coverage still renders on the GPU.
        const stride = 2 * g.count * 4;
        if (this.reconScratch.length < stride) this.reconScratch = new Float32Array(stride);
        const out = this.reconScratch;
        const rows = g.rowsData;
        out.set(rows.subarray(0, stride));
        for (let t = 0; t < g.termN; t++) {
          const w = weights[t]!;
          if (w === 0) continue;
          const off = (1 + t) * stride;
          for (let i = 0; i < stride; i++) out[i] += w * rows[off + i]!;
        }
        for (let i = 0; i < stride; i += 2) {
          out[i] = originX + sx * out[i]!;
          out[i + 1] = originY + sy * out[i + 1]!;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          2 * g.count,
          1,
          gl.RGBA,
          gl.FLOAT,
          out.subarray(0, stride),
        );
        gl.disable(gl.BLEND);
      }

      // Pass 2: coverage into glyph FBO. Clear one texel beyond the cell so a
      // shrinking cell never leaves stale coverage at the LINEAR sampling edge.
      gl.bindVertexArray(this.quadVao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, g.covFbo);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, Math.min(cellW + 1, g.texW), Math.min(cellH + 1, g.texH));
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.scissor(0, 0, cellW, cellH);
      gl.viewport(0, 0, cellW, cellH);
      gl.useProgram(this.curveProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
      gl.uniform1i(this.uCurve.curves, 0);
      gl.uniform1i(this.uCurve.count, g.count);
      gl.uniform2f(this.uCurve.origin, 0, 0);
      gl.uniform1f(this.uCurve.gamma, this.gamma);
      gl.uniform1i(this.uCurve.cull, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.SCISSOR_TEST);
    }

    // Composite onto canvas (y-down CSS → clip)
    const canvas = gl.canvas as HTMLCanvasElement;
    const W = canvas.width;
    const H = canvas.height;
    // Screen quad in device pixels; the coverage cell maps 1:1 (or upscaled by
    // 1/covScale when the resolution cap kicked in).
    const quadW = cellW / covScale;
    const quadH = cellH / covScale;
    const padDev = pad / covScale;
    const dx0 = (draw.originX + (draw.penX + minX) * scale) * dpr - padDev;
    const dy1dev = (draw.originY + draw.baseline - (draw.penY + minY) * scale) * dpr + padDev;
    const dy0 = dy1dev - quadH;
    const dx1 = dx0 + quadW;
    const dy1 = dy1dev;
    const ndcX0 = (dx0 / W) * 2 - 1;
    const ndcX1 = (dx1 / W) * 2 - 1;
    const ndcY0 = 1 - (dy1 / H) * 2;
    const ndcY1 = 1 - (dy0 / H) * 2;

    // Coverage FBO is y-up (row 0 = glyph bottom): bottom of the screen quad
    // samples v=0 — no flip. UVs address the cell sub-rect of the padded texture.
    const u1 = cellW / g.texW;
    const v1 = cellH / g.texH;
    const verts = new Float32Array([
      ndcX0, ndcY0, 0, 0,
      ndcX1, ndcY0, u1, 0,
      ndcX0, ndcY1, 0, v1,
      ndcX1, ndcY1, u1, v1,
    ]);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, g.covTex);
    gl.uniform1i(this.uBlit.tex, 0);
    const col = draw.color ?? [1, 1, 1];
    gl.uniform3f(this.uBlit.color, col[0], col[1], col[2]);
    gl.uniform1f(this.uBlit.alpha, draw.alpha ?? 1);
    gl.bindVertexArray(this.blitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blitVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }
}
