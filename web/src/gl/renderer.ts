import type { GlyphCurves, Seg } from '../font/hb';
import { GPU_MAX_TERMS, termWeight, type MorphCell, type TermEntry } from '../morph/cell';
import {
  BEZIER_FRAG,
  BLIT_FRAG,
  BLIT_VERT,
  CURVE_BATCH_FRAG,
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
  /** Filled coverage even when the renderer is in wire mode (TUI). */
  filled?: boolean;
}

export type WireSolo =
  | { kind: 'live' }
  | { kind: 'base' }
  | { kind: 'term'; axis: number; sign: 1 | -1 };

export interface HandleHit {
  glyphId: number;
  /** Packed-texture row: 0 = default master, 1+t = term t. */
  row: number;
  curve: number;
  pt: 0 | 1 | 2;
}

function packedOff(count: number, row: number, curve: number): number {
  return (row * (2 * count) + 2 * curve) * 4;
}

/** Coverage-only GPU keys so a filled TUI blit does not thrash the wire FBO. */
const FILL_ALIAS = 0x200000;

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
  /** Snapshot of rowsData at last upload — wire-handle edits restore from this. */
  packedOrig: Float32Array;
  /** Conservative O(terms) design-unit bounds: base [minX,minY,maxX,maxY]. */
  baseBbox: [number, number, number, number];
  /** Per-term min/max delta [minDx,minDy,maxDx,maxDy] * termN. */
  termBbox: Float32Array;
  /** True after interactive wire-handle edits (uses exact curve bbox scan). */
  edited: boolean;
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

export interface DirectGlyphDraw {
  penX: number;
  penY: number;
  originX: number;
  originY: number;
  scale: number;
  baseline: number;
  color?: [number, number, number];
  alpha?: number;
}

interface BatchItem {
  kind: 'gpu' | 'cpu';
  g: GpuGlyph | null;
  curves: GlyphCurves | null;
  count: number;
  termN: number;
  weights: Float32Array;
  sx: number;
  sy: number;
  originX: number;
  originY: number;
  dx0: number;
  dy0: number;
  dx1: number;
  dy1: number;
  cellW: number;
  cellH: number;
  useLcd: boolean;
  r: number;
  gr: number;
  b: number;
  alpha: number;
  ax: number;
  ay: number;
}

const ATLAS_W = 2048;
const ATLAS_H = 2048;
const BATCH_RECON_ROWS = 1024;

export class MorphRenderer {
  readonly gl: WebGL2RenderingContext;
  readonly ok: boolean;
  readonly error: string | null;

  private reconProg!: WebGLProgram;
  private curveProg!: WebGLProgram;
  private curveBatchProg!: WebGLProgram;
  private bezierProg!: WebGLProgram;
  private blitProg!: WebGLProgram;
  private quadVao!: WebGLVertexArrayObject;
  private blitVao!: WebGLVertexArrayObject;
  private blitVbo!: WebGLBuffer;
  private batchBlitVao!: WebGLVertexArrayObject;
  private batchBlitVbo!: WebGLBuffer;
  private batchVerts = new Float32Array(256 * 24);
  private whiteTex!: WebGLTexture;
  private reconTex: WebGLTexture | null = null;
  private reconFbo: WebGLFramebuffer | null = null;
  private reconWidth = 0;
  private batchReconTex: WebGLTexture | null = null;
  private batchReconFbo: WebGLFramebuffer | null = null;
  private batchReconWidth = 0;
  private atlasTex: WebGLTexture | null = null;
  private atlasFbo: WebGLFramebuffer | null = null;
  private batchQueue: BatchItem[] = [];
  private batchCount = 0;
  private atlasX = 2;
  private atlasY = 2;
  private atlasRowH = 0;
  private gpu = new Map<number, GpuGlyph>();
  private gamma = 1 / 1.4;
  private dpr = 1;
  private reconScratch = new Float32Array(0);
  /** Adaptive coverage-resolution factor (lowered when frames run long). */
  quality = 1;
  /** Unsharp-mask amount on coverage blit. Applied only when covScale < 1. */
  sharpen = 0.85;
  /** LCD RGB-stripe coverage for small 1:1 cells. Large/downscaled glyphs stay gray. */
  lcd = true;
  /** Glyphs that used LCD this frame (reset in beginFrame). */
  lcdDraws = 0;
  /** Per-frame honest telemetry counters (reset in beginFrame). */
  frameUploads = 0;
  frameDraws = 0;
  frameReconPasses = 0;
  frameCovPasses = 0;
  frameTermSum = 0;
  frameUniqueGlyphs = 0;
  /** Real GPU frame time (ms) via EXT_disjoint_timer_query_webgl2, or null if unavailable. */
  gpuMs: number | null = null;
  private timerExt: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null = null;
  private activeQuery: WebGLQuery | null = null;
  private pendingQueries: WebGLQuery[] = [];
  /** Canvas clear color (matte studio graphite #111214). */
  bgColor: [number, number, number] = [0.067, 0.071, 0.078];
  private cpuCovTex: WebGLTexture | null = null;
  private cpuCovFbo: WebGLFramebuffer | null = null;
  private cpuTexW = 0;
  private cpuTexH = 0;
  /** Stroke the reconstructed Béziers + control hull (web overlay). */
  wire = false;
  /** Which master the wire overlay reconstructs / edits. */
  solo: WireSolo = { kind: 'live' };
  /** Hovered / grabbed handle, or null. */
  hot: HandleHit | null = null;

  /** Feed the last frame time; adjusts coverage resolution toward ~60 fps. */
  adaptQuality(frameMs: number): void {
    if (frameMs > 22) this.quality = Math.max(0.35, this.quality * 0.93);
    else if (frameMs < 14) this.quality = Math.min(1, this.quality * 1.02);
  }

  /** Drop per-glyph GPU state. `keep(id)` retains matching cache keys (TUI face). */
  clearGlyphs(keep?: (id: number) => boolean): void {
    const gl = this.gl;
    const keptTex = new Set<WebGLTexture>();
    if (keep) {
      for (const [id, g] of this.gpu) {
        if (keep(id)) keptTex.add(g.dataTex);
      }
    }
    for (const [id, g] of this.gpu) {
      if (keep?.(id)) continue;
      if (!keptTex.has(g.dataTex)) gl.deleteTexture(g.dataTex);
      gl.deleteTexture(g.covTex);
      gl.deleteFramebuffer(g.covFbo);
      this.gpu.delete(id);
    }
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
    lcd: WebGLUniformLocation;
  };
  private uCurveBatch!: {
    curves: WebGLUniformLocation;
    count: WebGLUniformLocation;
    row: WebGLUniformLocation;
    origin: WebGLUniformLocation;
    gamma: WebGLUniformLocation;
    cull: WebGLUniformLocation;
    lcd: WebGLUniformLocation;
  };
  private uBlit!: {
    tex: WebGLUniformLocation;
    color: WebGLUniformLocation;
    alpha: WebGLUniformLocation;
    sharp: WebGLUniformLocation;
    lcd: WebGLUniformLocation;
  };
  private uBezier!: {
    curves: WebGLUniformLocation;
    count: WebGLUniformLocation;
    origin: WebGLUniformLocation;
    stroke: WebGLUniformLocation;
    hull: WebGLUniformLocation;
    handle: WebGLUniformLocation;
    hotCurve: WebGLUniformLocation;
    hotPt: WebGLUniformLocation;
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
    this.timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2') as {
      TIME_ELAPSED_EXT: number;
      GPU_DISJOINT_EXT: number;
    } | null;

    try {
      this.reconProg = link(gl, FULLSCREEN_VERT, RECON_FRAG);
      this.curveProg = link(gl, FULLSCREEN_VERT, CURVE_FRAG);
      this.curveBatchProg = link(gl, FULLSCREEN_VERT, CURVE_BATCH_FRAG);
      this.bezierProg = link(gl, FULLSCREEN_VERT, BEZIER_FRAG);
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
      lcd: gl.getUniformLocation(this.curveProg, 'uLcd')!,
    };
    this.uCurveBatch = {
      curves: gl.getUniformLocation(this.curveBatchProg, 'uCurves')!,
      count: gl.getUniformLocation(this.curveBatchProg, 'uCount')!,
      row: gl.getUniformLocation(this.curveBatchProg, 'uRow')!,
      origin: gl.getUniformLocation(this.curveBatchProg, 'uOrigin')!,
      gamma: gl.getUniformLocation(this.curveBatchProg, 'uGamma')!,
      cull: gl.getUniformLocation(this.curveBatchProg, 'uCull')!,
      lcd: gl.getUniformLocation(this.curveBatchProg, 'uLcd')!,
    };
    this.uBlit = {
      tex: gl.getUniformLocation(this.blitProg, 'uTex')!,
      color: gl.getUniformLocation(this.blitProg, 'uColor')!,
      alpha: gl.getUniformLocation(this.blitProg, 'uAlpha')!,
      sharp: gl.getUniformLocation(this.blitProg, 'uSharp')!,
      lcd: gl.getUniformLocation(this.blitProg, 'uLcd')!,
    };
    this.uBezier = {
      curves: gl.getUniformLocation(this.bezierProg, 'uCurves')!,
      count: gl.getUniformLocation(this.bezierProg, 'uCount')!,
      origin: gl.getUniformLocation(this.bezierProg, 'uOrigin')!,
      stroke: gl.getUniformLocation(this.bezierProg, 'uStroke')!,
      hull: gl.getUniformLocation(this.bezierProg, 'uHull')!,
      handle: gl.getUniformLocation(this.bezierProg, 'uHandle')!,
      hotCurve: gl.getUniformLocation(this.bezierProg, 'uHotCurve')!,
      hotPt: gl.getUniformLocation(this.bezierProg, 'uHotPt')!,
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

    this.batchBlitVao = gl.createVertexArray()!;
    this.batchBlitVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.batchBlitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.batchBlitVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.batchVerts.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);

    this.whiteTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

    this.ok = true;
    this.error = null;
  }

  private ensureBatchRecon(width: number): void {
    const gl = this.gl;
    if (this.batchReconTex && this.batchReconWidth >= width) return;
    if (this.batchReconTex) gl.deleteTexture(this.batchReconTex);
    if (this.batchReconFbo) gl.deleteFramebuffer(this.batchReconFbo);
    const pow2 = (v: number) => 1 << Math.ceil(Math.log2(Math.max(4, v)));
    this.batchReconWidth = Math.max(this.batchReconWidth, pow2(width));
    this.batchReconTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.batchReconTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      this.batchReconWidth,
      BATCH_RECON_ROWS,
      0,
      gl.RGBA,
      gl.FLOAT,
      null,
    );
    this.batchReconFbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.batchReconFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.batchReconTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private ensureAtlas(): void {
    if (this.atlasTex) return;
    const gl = this.gl;
    this.atlasTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ATLAS_W, ATLAS_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.atlasFbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.atlasFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.atlasTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private allocBatchItem(cellW: number, cellH: number): BatchItem {
    // Shelf-pack into the shared 2048×2048 coverage atlas (2px gutter for 5-tap LCD).
    if (this.batchCount >= BATCH_RECON_ROWS) {
      this.flushBatch();
    }
    if (this.atlasX + cellW + 2 > ATLAS_W) {
      this.atlasX = 2;
      this.atlasY += this.atlasRowH + 2;
      this.atlasRowH = 0;
    }
    if (this.atlasY + cellH + 2 > ATLAS_H) {
      this.flushBatch();
    }
    const ax = this.atlasX;
    const ay = this.atlasY;
    this.atlasX += cellW + 2;
    if (cellH > this.atlasRowH) this.atlasRowH = cellH;

    let item = this.batchQueue[this.batchCount];
    if (!item) {
      item = {
        kind: 'gpu',
        g: null,
        curves: null,
        count: 0,
        termN: 0,
        weights: new Float32Array(GPU_MAX_TERMS),
        sx: 0,
        sy: 0,
        originX: 0,
        originY: 0,
        dx0: 0,
        dy0: 0,
        dx1: 0,
        dy1: 0,
        cellW: 0,
        cellH: 0,
        useLcd: false,
        r: 1,
        gr: 1,
        b: 1,
        alpha: 1,
        ax: 0,
        ay: 0,
      };
      this.batchQueue.push(item);
    }
    item.ax = ax;
    item.ay = ay;
    item.cellW = cellW;
    item.cellH = cellH;
    this.batchCount++;
    return item;
  }

  /**
   * 3-Pass Batched Pipeline: executes ALL queued glyphs for the frame in
   * 3 FBO binds total (1 recon FBO + 1 shared coverage atlas + 1 screen blit)
   * instead of 3 FBO switches per glyph (~400x fewer render-pass flushes).
   */
  flushBatch(): void {
    const n = this.batchCount;
    if (n === 0) return;
    const gl = this.gl;

    let maxCols = 4;
    let hasGpuRecon = false;
    let hasCpuUpload = false;
    for (let i = 0; i < n; i++) {
      const it = this.batchQueue[i]!;
      const cols = 2 * it.count;
      if (cols > maxCols) maxCols = cols;
      if (it.kind === 'gpu' && it.termN <= GPU_MAX_TERMS) hasGpuRecon = true;
      else hasCpuUpload = true;
    }

    this.ensureBatchRecon(maxCols);
    this.ensureAtlas();

    // Pass 1a: Batched GPU curve reconstruction into rows 0..n-1 of batchReconTex (1 FBO bind!).
    if (hasGpuRecon) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.batchReconFbo);
      gl.disable(gl.BLEND);
      gl.enable(gl.SCISSOR_TEST);
      gl.useProgram(this.reconProg);
      gl.bindVertexArray(this.quadVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.uRecon.data, 0);
      let boundTex: WebGLTexture | null = null;
      for (let row = 0; row < n; row++) {
        const it = this.batchQueue[row]!;
        if (it.kind !== 'gpu' || it.termN > GPU_MAX_TERMS) continue;
        const g = it.g!;
        const cols = 2 * it.count;
        gl.viewport(0, row, cols, 1);
        gl.scissor(0, row, cols, 1);
        if (boundTex !== g.dataTex) {
          gl.bindTexture(gl.TEXTURE_2D, g.dataTex);
          boundTex = g.dataTex;
        }
        gl.uniform1i(this.uRecon.terms, it.termN);
        if (it.termN > 0) gl.uniform1fv(this.uRecon.weight, it.weights.subarray(0, GPU_MAX_TERMS));
        gl.uniform2f(this.uRecon.scale, it.sx, it.sy);
        gl.uniform2f(this.uRecon.origin, it.originX, it.originY);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.frameReconPasses++;
      }
      gl.disable(gl.SCISSOR_TEST);
    }

    // Pass 1b: CPU uploads (for honest CPU Re-inst baseline or >64-term fallback).
    if (hasCpuUpload) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.batchReconTex);
      for (let row = 0; row < n; row++) {
        const it = this.batchQueue[row]!;
        if (it.kind === 'gpu' && it.termN <= GPU_MAX_TERMS) continue;
        const cols = 2 * it.count;
        const stride = cols * 4;
        if (this.reconScratch.length < stride) this.reconScratch = new Float32Array(stride);
        const out = this.reconScratch;
        if (it.kind === 'cpu') {
          const segs = it.curves!.segs;
          for (let i = 0; i < it.count; i++) {
            const q = toQuad(segs[i]!).p;
            const o = 2 * i * 4;
            out[o] = it.originX + it.sx * q[0];
            out[o + 1] = it.originY + it.sy * q[1];
            out[o + 2] = it.originX + it.sx * q[2];
            out[o + 3] = it.originY + it.sy * q[3];
            out[o + 4] = it.originX + it.sx * q[4];
            out[o + 5] = it.originY + it.sy * q[5];
            out[o + 6] = 0;
            out[o + 7] = 0;
          }
        } else {
          const g = it.g!;
          const rows = g.rowsData;
          out.set(rows.subarray(0, stride));
          for (let t = 0; t < it.termN; t++) {
            const w = it.weights[t]!;
            if (w === 0) continue;
            const off = (1 + t) * stride;
            for (let i = 0; i < stride; i++) out[i] += w * rows[off + i]!;
          }
          for (let i = 0; i < stride; i += 2) {
            out[i] = it.originX + it.sx * out[i]!;
            out[i + 1] = it.originY + it.sy * out[i + 1]!;
          }
        }
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, cols, 1, gl.RGBA, gl.FLOAT, out.subarray(0, stride));
        this.frameUploads++;
      }
    }

    // Pass 2: Shared coverage atlas (1 FBO bind, 1 clear, 1 program bind, 1 texture bind!).
    const usedH = Math.min(ATLAS_H, this.atlasY + this.atlasRowH + 2);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.atlasFbo);
    gl.disable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, ATLAS_W, usedH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.curveBatchProg);
    gl.bindVertexArray(this.quadVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.batchReconTex);
    gl.uniform1i(this.uCurveBatch.curves, 0);
    gl.uniform1f(this.uCurveBatch.gamma, this.gamma);
    gl.uniform1i(this.uCurveBatch.cull, 1);
    let lastLcd = -1;
    for (let row = 0; row < n; row++) {
      const it = this.batchQueue[row]!;
      gl.viewport(it.ax, it.ay, it.cellW, it.cellH);
      gl.scissor(it.ax, it.ay, it.cellW, it.cellH);
      gl.uniform1i(this.uCurveBatch.count, it.count);
      gl.uniform1i(this.uCurveBatch.row, row);
      gl.uniform2f(this.uCurveBatch.origin, it.ax, it.ay);
      const lcdInt = it.useLcd ? 1 : 0;
      if (lcdInt !== lastLcd) {
        gl.uniform1i(this.uCurveBatch.lcd, lcdInt);
        lastLcd = lcdInt;
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.frameCovPasses++;
    }
    gl.disable(gl.SCISSOR_TEST);

    // Pass 3: Batched screen composite (1 FBO bind, 1 VBO upload, ~1 draw call per text line!).
    const canvas = gl.canvas as HTMLCanvasElement;
    const W = canvas.width;
    const H = canvas.height;
    const needed = n * 24;
    if (this.batchVerts.length < needed) {
      this.batchVerts = new Float32Array(Math.max(needed, this.batchVerts.length * 2));
      gl.bindBuffer(gl.ARRAY_BUFFER, this.batchBlitVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.batchVerts.byteLength, gl.DYNAMIC_DRAW);
    }
    const v = this.batchVerts;
    const invW = 2 / W;
    const invH = 2 / H;
    const invAW = 1 / ATLAS_W;
    const invAH = 1 / ATLAS_H;
    for (let i = 0; i < n; i++) {
      const it = this.batchQueue[i]!;
      const x0 = it.dx0 * invW - 1;
      const x1 = it.dx1 * invW - 1;
      const y0 = 1 - it.dy1 * invH;
      const y1 = 1 - it.dy0 * invH;
      const u0 = it.ax * invAW;
      const u1 = (it.ax + it.cellW) * invAW;
      const v0 = it.ay * invAH;
      const v1 = (it.ay + it.cellH) * invAH;
      const o = i * 24;
      // Tri 1
      v[o] = x0; v[o + 1] = y0; v[o + 2] = u0; v[o + 3] = v0;
      v[o + 4] = x1; v[o + 5] = y0; v[o + 6] = u1; v[o + 7] = v0;
      v[o + 8] = x0; v[o + 9] = y1; v[o + 10] = u0; v[o + 11] = v1;
      // Tri 2
      v[o + 12] = x1; v[o + 13] = y0; v[o + 14] = u1; v[o + 15] = v0;
      v[o + 16] = x1; v[o + 17] = y1; v[o + 18] = u1; v[o + 19] = v1;
      v[o + 20] = x0; v[o + 21] = y1; v[o + 22] = u0; v[o + 23] = v1;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.uniform1i(this.uBlit.tex, 0);
    gl.uniform1f(this.uBlit.sharp, 0);
    gl.bindVertexArray(this.batchBlitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.batchBlitVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, v.subarray(0, needed));

    let runStart = 0;
    while (runStart < n) {
      const first = this.batchQueue[runStart]!;
      let runEnd = runStart + 1;
      while (runEnd < n) {
        const cur = this.batchQueue[runEnd]!;
        if (
          cur.useLcd !== first.useLcd ||
          cur.r !== first.r ||
          cur.gr !== first.gr ||
          cur.b !== first.b ||
          cur.alpha !== first.alpha
        ) {
          break;
        }
        runEnd++;
      }
      if (first.useLcd) {
        gl.blendColor(first.r, first.gr, first.b, 1);
        gl.blendFunc(gl.CONSTANT_COLOR, gl.ONE_MINUS_SRC_COLOR);
      } else {
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      }
      gl.uniform3f(this.uBlit.color, first.r, first.gr, first.b);
      gl.uniform1f(this.uBlit.alpha, first.alpha);
      gl.uniform1i(this.uBlit.lcd, first.useLcd ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, runStart * 6, (runEnd - runStart) * 6);
      runStart = runEnd;
    }
    gl.disable(gl.BLEND);

    this.batchCount = 0;
    this.atlasX = 2;
    this.atlasY = 2;
    this.atlasRowH = 0;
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

    let bMinX = 1e30, bMinY = 1e30, bMaxX = -1e30, bMaxY = -1e30;
    for (let i = 0; i < count; i++) {
      const p = baseQ[i]!.p;
      for (let k = 0; k < 6; k += 2) {
        const x = p[k]!, y = p[k + 1]!;
        if (x < bMinX) bMinX = x;
        if (y < bMinY) bMinY = y;
        if (x > bMaxX) bMaxX = x;
        if (y > bMaxY) bMaxY = y;
      }
    }
    const baseBbox: [number, number, number, number] = [bMinX, bMinY, bMaxX, bMaxY];
    const termBbox = new Float32Array(termN * 4);
    for (let t = 0; t < termN; t++) {
      const dq = deltaRows[t]!;
      let dMinX = 0, dMinY = 0, dMaxX = 0, dMaxY = 0;
      for (let i = 0; i < count; i++) {
        const p = dq[i]!.p;
        for (let k = 0; k < 6; k += 2) {
          const dx = p[k]!, dy = p[k + 1]!;
          if (dx < dMinX) dMinX = dx;
          if (dy < dMinY) dMinY = dy;
          if (dx > dMaxX) dMaxX = dx;
          if (dy > dMaxY) dMaxY = dy;
        }
      }
      termBbox[t * 4] = dMinX;
      termBbox[t * 4 + 1] = dMinY;
      termBbox[t * 4 + 2] = dMaxX;
      termBbox[t * 4 + 3] = dMaxY;
    }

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
        packedOrig: new Float32Array(buf),
        baseBbox,
        termBbox,
        edited: false,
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
      this.frameUploads++;
    }
    g.count = count;
    g.termN = termN;
    g.terms = terms;
    g.rowsData = buf;
    g.packedOrig = new Float32Array(buf);
    g.baseBbox = baseBbox;
    g.termBbox = termBbox;
    g.edited = false;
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

  /** Separate coverage FBO that shares the outline buffer (handle edits). */
  private ensureFillAlias(id: number, src: GpuGlyph): GpuGlyph {
    let g = this.gpu.get(id);
    if (g) {
      g.dataTex = src.dataTex;
      g.rowsData = src.rowsData;
      g.packedOrig = src.packedOrig;
      g.count = src.count;
      g.termN = src.termN;
      g.terms = src.terms;
      g.baseBbox = src.baseBbox;
      g.termBbox = src.termBbox;
      g.edited = src.edited;
      return g;
    }
    const gl = this.gl;
    g = {
      dataTex: src.dataTex,
      count: src.count,
      termN: src.termN,
      terms: src.terms,
      rowsData: src.rowsData,
      packedOrig: src.packedOrig,
      baseBbox: src.baseBbox,
      termBbox: src.termBbox,
      edited: src.edited,
      cellW: 1,
      cellH: 1,
      texW: 0,
      texH: 0,
      covTex: gl.createTexture()!,
      covFbo: gl.createFramebuffer()!,
      lastKey: '',
    };
    this.gpu.set(id, g);
    return g;
  }

  private soloWeights(g: GpuGlyph, cell: MorphCell): Float32Array {
    const weights = new Float32Array(Math.max(GPU_MAX_TERMS, g.termN));
    if (this.solo.kind === 'live') {
      for (let t = 0; t < g.termN; t++) weights[t] = termWeight(g.terms[t]!, cell.frac);
    } else if (this.solo.kind === 'term') {
      const { axis, sign } = this.solo;
      for (let t = 0; t < g.termN; t++) {
        const tm = g.terms[t]!;
        if (tm.axis === axis && tm.sign === sign && tm.axis2 === undefined && tm.center === undefined) {
          weights[t] = 1;
        }
      }
    }
    return weights;
  }

  /** Packed-row being edited for the current solo (live edits the default master). */
  private editRow(g: GpuGlyph): number {
    if (this.solo.kind !== 'term') return 0;
    for (let t = 0; t < g.termN; t++) {
      const tm = g.terms[t]!;
      if (
        tm.axis === this.solo.axis &&
        tm.sign === this.solo.sign &&
        tm.axis2 === undefined &&
        tm.center === undefined
      ) {
        return 1 + t;
      }
    }
    return 0;
  }

  private packedXY(g: GpuGlyph, row: number, curve: number, pt: 0 | 1 | 2): { x: number; y: number } {
    const o = packedOff(g.count, row, curve);
    const d = g.rowsData;
    if (pt === 0) return { x: d[o]!, y: d[o + 1]! };
    if (pt === 1) return { x: d[o + 2]!, y: d[o + 3]! };
    return { x: d[o + 4]!, y: d[o + 5]! };
  }

  private writePackedXY(g: GpuGlyph, row: number, curve: number, pt: 0 | 1 | 2, x: number, y: number): void {
    const o = packedOff(g.count, row, curve);
    const d = g.rowsData;
    if (pt === 0) {
      d[o] = x;
      d[o + 1] = y;
    } else if (pt === 1) {
      d[o + 2] = x;
      d[o + 3] = y;
    } else {
      d[o + 4] = x;
      d[o + 5] = y;
    }
    if (g.termN > GPU_MAX_TERMS) return;
    const gl = this.gl;
    const texel = new Float32Array(8);
    texel.set(d.subarray(o, o + 8));
    gl.bindTexture(gl.TEXTURE_2D, g.dataTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 2 * curve, row, 2, 1, gl.RGBA, gl.FLOAT, texel);
  }

  /** Restore every glyph's packed masters to the last HarfBuzz upload. */
  revertEdits(): void {
    const gl = this.gl;
    for (const g of this.gpu.values()) {
      g.rowsData.set(g.packedOrig);
      g.edited = false;
      g.lastKey = '';
      if (g.termN > GPU_MAX_TERMS) continue;
      const rows = 1 + g.termN;
      gl.bindTexture(gl.TEXTURE_2D, g.dataTex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32F,
        2 * g.count,
        rows,
        0,
        gl.RGBA,
        gl.FLOAT,
        g.rowsData,
      );
    }
  }

  /**
   * Nudge a handle (and coincident points on the same master row) in design units.
   * Writes the two texels of that curve into the GPU delta buffer — no cell rebuild.
   */
  nudgeHandle(hit: HandleHit, dx: number, dy: number): void {
    const g = this.gpu.get(hit.glyphId);
    if (!g || hit.row < 0 || hit.row > g.termN) return;
    const grab = this.packedXY(g, hit.row, hit.curve, hit.pt);
    const weld = 0.75;
    for (let c = 0; c < g.count; c++) {
      for (const pt of [0, 1, 2] as const) {
        const p = this.packedXY(g, hit.row, c, pt);
        if (Math.abs(p.x - grab.x) > weld || Math.abs(p.y - grab.y) > weld) continue;
        this.writePackedXY(g, hit.row, c, pt, p.x + dx, p.y + dy);
      }
    }
    g.edited = true;
    g.lastKey = '';
    for (const other of this.gpu.values()) {
      if (other.dataTex === g.dataTex) {
        other.edited = true;
        other.lastKey = '';
      }
    }
  }

  /** Nearest on/off-curve handle in CSS pixels, or null if none within `radius`. */
  pickHandle(glyphId: number, draw: GlyphDraw, cssX: number, cssY: number, radius = 16): HandleHit | null {
    const g = this.gpu.get(glyphId);
    if (!g) return null;
    const weights = this.soloWeights(g, draw.cell);
    const row = this.editRow(g);
    const scale = draw.scale;
    let best: HandleHit | null = null;
    let bestD = radius;
    for (let c = 0; c < g.count; c++) {
      for (const pt of [0, 1, 2] as const) {
        const b = this.packedXY(g, 0, c, pt);
        let x = b.x;
        let y = b.y;
        for (let t = 0; t < g.termN; t++) {
          const w = weights[t]!;
          if (w === 0) continue;
          const d = this.packedXY(g, 1 + t, c, pt);
          x += w * d.x;
          y += w * d.y;
        }
        const sx = draw.originX + (draw.penX + x) * scale;
        const sy = draw.originY + draw.baseline - (draw.penY + y) * scale;
        const dist = Math.hypot(cssX - sx, cssY - sy);
        if (dist < bestD) {
          bestD = dist;
          best = { glyphId, row, curve: c, pt };
        }
      }
    }
    return best;
  }

  beginFrame(cssW: number, cssH: number, dpr: number): void {
    const gl = this.gl;
    this.dpr = dpr;
    this.lcdDraws = 0;
    this.frameUploads = 0;
    this.frameDraws = 0;
    this.frameReconPasses = 0;
    this.frameCovPasses = 0;
    this.frameTermSum = 0;
    this.frameUniqueGlyphs = this.gpu.size;
    this.batchCount = 0;
    this.atlasX = 2;
    this.atlasY = 2;
    this.atlasRowH = 0;

    // Harvest completed async GPU timer queries without stalling the pipeline.
    if (this.timerExt) {
      const disjoint = gl.getParameter(this.timerExt.GPU_DISJOINT_EXT) as boolean;
      while (this.pendingQueries.length > 0) {
        const q = this.pendingQueries[0]!;
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        this.pendingQueries.shift();
        if (!disjoint) {
          const ms = (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) * 1e-6;
          this.gpuMs = this.gpuMs === null ? ms : this.gpuMs * 0.85 + ms * 0.15;
        }
        gl.deleteQuery(q);
      }
      if (!this.activeQuery && this.pendingQueries.length < 6) {
        const q = gl.createQuery();
        if (q) {
          gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, q);
          this.activeQuery = q;
        }
      }
    }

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
    gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  endFrame(): void {
    this.flushBatch();
    if (this.activeQuery && this.timerExt) {
      this.gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this.pendingQueries.push(this.activeQuery);
      this.activeQuery = null;
    }
  }

  /** Solid CSS-pixel rectangle on the canvas (TUI window chrome). */
  fillRect(
    cssX: number,
    cssY: number,
    cssW: number,
    cssH: number,
    rgb: [number, number, number],
    alpha: number,
  ): void {
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    const W = canvas.width;
    const H = canvas.height;
    const dpr = this.dpr;
    const x0px = Math.floor(cssX * dpr);
    const y0px = Math.floor(cssY * dpr);
    const x1px = Math.floor((cssX + cssW) * dpr);
    const y1px = Math.floor((cssY + cssH) * dpr);
    const x0 = (x0px / W) * 2 - 1;
    const x1 = (x1px / W) * 2 - 1;
    const y0 = 1 - (y1px / H) * 2;
    const y1 = 1 - (y0px / H) * 2;
    const verts = new Float32Array([
      x0, y0, 0, 0,
      x1, y0, 1, 0,
      x0, y1, 0, 1,
      x1, y1, 1, 1,
    ]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
    gl.uniform1i(this.uBlit.tex, 0);
    gl.uniform3f(this.uBlit.color, rgb[0], rgb[1], rgb[2]);
    gl.uniform1f(this.uBlit.alpha, alpha);
    gl.uniform1f(this.uBlit.sharp, 0);
    gl.uniform1i(this.uBlit.lcd, 0);
    gl.bindVertexArray(this.blitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blitVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }

  drawGlyph(glyphId: number, draw: GlyphDraw): void {
    const gl = this.gl;
    const cell = draw.cell;
    if (!cell.ok) return;

    let outline = this.gpu.get(glyphId);
    if (!outline || cell.gpuDirty) {
      outline = this.uploadCell(glyphId, cell) ?? undefined;
      if (!outline) return;
    }
    const useWire = this.wire && !draw.filled;
    const g = draw.filled && this.wire ? this.ensureFillAlias(glyphId | FILL_ALIAS, outline) : outline;

    const pad = useWire ? 12 : 2;
    const scale = draw.scale;
    const dpr = this.dpr;
    const weights = this.soloWeights(g, cell);
    this.frameDraws++;
    this.frameTermSum += g.termN;

    // Fast O(terms) conservative design-unit bbox for live morphing; exact
    // curve scan only when wire-handle edits are active.
    let minX: number, minY: number, maxX: number, maxY: number;
    if (!useWire && !g.edited) {
      minX = g.baseBbox[0];
      minY = g.baseBbox[1];
      maxX = g.baseBbox[2];
      maxY = g.baseBbox[3];
      const tb = g.termBbox;
      for (let t = 0; t < g.termN; t++) {
        const w = weights[t]!;
        if (w === 0) continue;
        minX += w * tb[t * 4]!;
        minY += w * tb[t * 4 + 1]!;
        maxX += w * tb[t * 4 + 2]!;
        maxY += w * tb[t * 4 + 3]!;
      }
    } else {
      minX = 1e30;
      minY = 1e30;
      maxX = -1e30;
      maxY = -1e30;
      for (let c = 0; c < g.count; c++) {
        for (const pt of [0, 1, 2] as const) {
          const b = this.packedXY(g, 0, c, pt);
          let x = b.x;
          let y = b.y;
          for (let t = 0; t < g.termN; t++) {
            const w = weights[t]!;
            if (w === 0) continue;
            const d = this.packedXY(g, 1 + t, c, pt);
            x += w * d.x;
            y += w * d.y;
          }
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (!(maxX > minX && maxY > minY)) return;

    // Exact device-pixel-locked subpixel rasterization:
    // Snap ONLY the FBO bounding box [dx0,dx1] x [dy0,dy1] to integer device
    // pixels, and bake the continuous subpixel offset (penDevX - dx0,
    // dy1 - penDevY) directly into Pass 1's uOrigin. That way the analytic
    // coverage shader evaluates every curve at its exact subpixel screen
    // coordinate and blits 1:1 onto integer pixels with zero snapping jitter.
    const penDevX = (draw.originX + draw.penX * scale) * dpr;
    const penDevY = (draw.originY + draw.baseline - draw.penY * scale) * dpr;
    const cellW0 = (maxX - minX) * scale * dpr;
    const cellH0 = (maxY - minY) * scale * dpr;
    const maxDim = 2048;
    let covScale = useWire ? 1 : this.quality;
    const capped = Math.max(cellW0, cellH0) * covScale;
    if (capped > maxDim) covScale *= maxDim / capped;
    const sx = scale * dpr * covScale;
    const sy = scale * dpr * covScale;
    const oneToOne = !useWire && covScale === 1;

    let dx0: number, dy0: number, dx1: number, dy1: number;
    let cellW: number, cellH: number;
    let originX: number, originY: number;
    if (covScale === 1) {
      dx0 = Math.floor(penDevX + minX * sx) - pad;
      dx1 = Math.ceil(penDevX + maxX * sx) + pad;
      dy0 = Math.floor(penDevY - maxY * sy) - pad;
      dy1 = Math.ceil(penDevY - minY * sy) + pad;
      cellW = Math.max(1, dx1 - dx0);
      cellH = Math.max(1, dy1 - dy0);
      originX = penDevX - dx0;
      originY = dy1 - penDevY;
    } else {
      cellW = Math.max(1, Math.ceil(cellW0 * covScale) + pad * 2);
      cellH = Math.max(1, Math.ceil(cellH0 * covScale) + pad * 2);
      originX = pad - minX * sx;
      originY = pad - minY * sy;
      const quadW = cellW / covScale;
      const quadH = cellH / covScale;
      const padDev = pad / covScale;
      dx0 = penDevX + minX * scale * dpr - padDev;
      dy1 = penDevY - minY * scale * dpr + padDev;
      dy0 = dy1 - quadH;
      dx1 = dx0 + quadW;
    }
    const useLcd = this.lcd && oneToOne && Math.max(cellW, cellH) <= 256;
    if (useLcd) this.lcdDraws++;

    // Fast 3-pass batched path for all 1:1 non-wire glyphs (Wave & 200+ Stress):
    // skips per-glyph FBOs, string cache keys, and per-glyph render-pass flushes.
    if (!useWire && oneToOne && cellW + 4 <= ATLAS_W && cellH + 4 <= ATLAS_H) {
      const col = draw.color ?? [1, 1, 1];
      const item = this.allocBatchItem(cellW, cellH);
      item.kind = 'gpu';
      item.g = g;
      item.curves = null;
      item.count = g.count;
      item.termN = g.termN;
      if (g.termN > item.weights.length) item.weights = new Float32Array(g.termN);
      item.weights.set(weights.subarray(0, Math.min(g.termN, item.weights.length)));
      if (g.termN < GPU_MAX_TERMS) item.weights.fill(0, g.termN, GPU_MAX_TERMS);
      item.sx = sx;
      item.sy = sy;
      item.originX = originX;
      item.originY = originY;
      item.dx0 = dx0;
      item.dy0 = dy0;
      item.dx1 = dx1;
      item.dy1 = dy1;
      item.useLcd = useLcd;
      item.r = col[0];
      item.gr = col[1];
      item.b = col[2];
      item.alpha = draw.alpha ?? 1;
      return;
    }

    this.ensureCov(g, cellW, cellH);
    this.ensureRecon(2 * g.count);

    // Repeated instances reuse coverage only when weights, size, AND subpixel
    // phase all match.
    let key = `${useWire ? 'w' : useLcd ? 'L' : 'f'}${cellW}x${cellH}@${originX.toFixed(2)},${originY.toFixed(2)}`;
    for (let t = 0; t < g.termN; t++) key += `,${weights[t]}`;
    if (useWire && this.hot?.glyphId === glyphId) key += `h${this.hot.curve}:${this.hot.pt}`;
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
        this.frameReconPasses++;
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
        this.frameUploads++;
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
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
      if (!useWire) {
        gl.useProgram(this.curveProg);
        gl.uniform1i(this.uCurve.curves, 0);
        gl.uniform1i(this.uCurve.count, g.count);
        gl.uniform2f(this.uCurve.origin, 0, 0);
        gl.uniform1f(this.uCurve.gamma, this.gamma);
        gl.uniform1i(this.uCurve.cull, 1);
        gl.uniform1i(this.uCurve.lcd, useLcd ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.frameCovPasses++;
      } else {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(this.bezierProg);
        gl.uniform1i(this.uBezier.curves, 0);
        gl.uniform1i(this.uBezier.count, g.count);
        gl.uniform2f(this.uBezier.origin, 0, 0);
        gl.uniform1f(this.uBezier.stroke, 1.35);
        gl.uniform1f(this.uBezier.hull, 0.7);
        gl.uniform1f(this.uBezier.handle, 4.0);
        const hot = this.hot?.glyphId === glyphId ? this.hot : null;
        gl.uniform1i(this.uBezier.hotCurve, hot ? hot.curve : -1);
        gl.uniform1i(this.uBezier.hotPt, hot ? hot.pt : -1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
      }
      gl.disable(gl.SCISSOR_TEST);
    }

    // Composite onto canvas (y-down device pixels → clip)
    const canvas = gl.canvas as HTMLCanvasElement;
    const W = canvas.width;
    const H = canvas.height;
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
    const col = draw.color ?? [1, 1, 1];
    if (useLcd) {
      gl.blendColor(col[0], col[1], col[2], 1);
      gl.blendFunc(gl.CONSTANT_COLOR, gl.ONE_MINUS_SRC_COLOR);
    } else {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, g.covTex);
    const filt = oneToOne || useLcd ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
    gl.uniform1i(this.uBlit.tex, 0);
    gl.uniform3f(this.uBlit.color, col[0], col[1], col[2]);
    gl.uniform1f(this.uBlit.alpha, draw.alpha ?? 1);
    gl.uniform1f(this.uBlit.sharp, useWire || useLcd || oneToOne ? 0 : this.sharpen);
    gl.uniform1i(this.uBlit.lcd, useLcd ? 1 : 0);
    gl.bindVertexArray(this.blitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blitVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }

  private ensureCpuCov(w: number, h: number): void {
    const gl = this.gl;
    if (this.cpuCovTex && this.cpuTexW >= w && this.cpuTexH >= h) return;
    if (!this.cpuCovTex) this.cpuCovTex = gl.createTexture()!;
    if (!this.cpuCovFbo) this.cpuCovFbo = gl.createFramebuffer()!;
    const pow2 = (v: number) => 1 << Math.ceil(Math.log2(Math.max(1, v)));
    this.cpuTexW = Math.max(this.cpuTexW, pow2(w));
    this.cpuTexH = Math.max(this.cpuTexH, pow2(h));
    gl.bindTexture(gl.TEXTURE_2D, this.cpuCovTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.cpuTexW, this.cpuTexH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cpuCovFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.cpuCovTex, 0);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.cpuTexW, this.cpuTexH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /**
   * Honest CPU re-instance baseline: takes a freshly HarfBuzz-extracted
   * outline, uploads its quadratic curves to the GPU curve texture, and runs
   * the identical analytic coverage shader (`curve.frag.glsl`) + blit.
   */
  drawCpuCurves(curves: GlyphCurves, draw: DirectGlyphDraw): void {
    const gl = this.gl;
    const count = curves.segs.length;
    if (count === 0) return;

    const minX = curves.bboxMin.x;
    const minY = curves.bboxMin.y;
    const maxX = curves.bboxMax.x;
    const maxY = curves.bboxMax.y;
    if (!(maxX > minX && maxY > minY)) return;

    this.frameDraws++;
    const useWire = this.wire;
    const pad = useWire ? 12 : 2;
    const scale = draw.scale;
    const dpr = this.dpr;
    const penDevX = (draw.originX + draw.penX * scale) * dpr;
    const penDevY = (draw.originY + draw.baseline - draw.penY * scale) * dpr;
    const cellW0 = (maxX - minX) * scale * dpr;
    const cellH0 = (maxY - minY) * scale * dpr;
    const maxDim = 2048;
    let covScale = useWire ? 1 : this.quality;
    const capped = Math.max(cellW0, cellH0) * covScale;
    if (capped > maxDim) covScale *= maxDim / capped;
    const sx = scale * dpr * covScale;
    const sy = scale * dpr * covScale;
    const oneToOne = !useWire && covScale === 1;

    let dx0: number, dy0: number, dx1: number, dy1: number;
    let cellW: number, cellH: number;
    let originX: number, originY: number;
    if (covScale === 1) {
      dx0 = Math.floor(penDevX + minX * sx) - pad;
      dx1 = Math.ceil(penDevX + maxX * sx) + pad;
      dy0 = Math.floor(penDevY - maxY * sy) - pad;
      dy1 = Math.ceil(penDevY - minY * sy) + pad;
      cellW = Math.max(1, dx1 - dx0);
      cellH = Math.max(1, dy1 - dy0);
      originX = penDevX - dx0;
      originY = dy1 - penDevY;
    } else {
      cellW = Math.max(1, Math.ceil(cellW0 * covScale) + pad * 2);
      cellH = Math.max(1, Math.ceil(cellH0 * covScale) + pad * 2);
      originX = pad - minX * sx;
      originY = pad - minY * sy;
      const quadW = cellW / covScale;
      const quadH = cellH / covScale;
      const padDev = pad / covScale;
      dx0 = penDevX + minX * scale * dpr - padDev;
      dy1 = penDevY - minY * scale * dpr + padDev;
      dy0 = dy1 - quadH;
      dx1 = dx0 + quadW;
    }
    const useLcd = this.lcd && oneToOne && Math.max(cellW, cellH) <= 256;
    if (useLcd) this.lcdDraws++;

    // Same batched coverage + blit path for honest apples-to-apples CPU vs GPU A/B.
    if (!useWire && oneToOne && cellW + 4 <= ATLAS_W && cellH + 4 <= ATLAS_H) {
      const col = draw.color ?? [1, 1, 1];
      const item = this.allocBatchItem(cellW, cellH);
      item.kind = 'cpu';
      item.g = null;
      item.curves = curves;
      item.count = count;
      item.termN = 0;
      item.sx = sx;
      item.sy = sy;
      item.originX = originX;
      item.originY = originY;
      item.dx0 = dx0;
      item.dy0 = dy0;
      item.dx1 = dx1;
      item.dy1 = dy1;
      item.useLcd = useLcd;
      item.r = col[0];
      item.gr = col[1];
      item.b = col[2];
      item.alpha = draw.alpha ?? 1;
      return;
    }

    this.ensureCpuCov(cellW, cellH);
    this.ensureRecon(2 * count);

    const stride = 2 * count * 4;
    if (this.reconScratch.length < stride) this.reconScratch = new Float32Array(stride);
    const out = this.reconScratch;
    for (let i = 0; i < count; i++) {
      const q = toQuad(curves.segs[i]!).p;
      const o = 2 * i * 4;
      out[o] = originX + sx * q[0];
      out[o + 1] = originY + sy * q[1];
      out[o + 2] = originX + sx * q[2];
      out[o + 3] = originY + sy * q[3];
      out[o + 4] = originX + sx * q[4];
      out[o + 5] = originY + sy * q[5];
      out[o + 6] = 0;
      out[o + 7] = 0;
    }

    gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2 * count, 1, gl.RGBA, gl.FLOAT, out.subarray(0, stride));
    this.frameUploads++;

    gl.bindVertexArray(this.quadVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cpuCovFbo);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, Math.min(cellW + 1, this.cpuTexW), Math.min(cellH + 1, this.cpuTexH));
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.scissor(0, 0, cellW, cellH);
    gl.viewport(0, 0, cellW, cellH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.reconTex);
    if (!useWire) {
      gl.disable(gl.BLEND);
      gl.useProgram(this.curveProg);
      gl.uniform1i(this.uCurve.curves, 0);
      gl.uniform1i(this.uCurve.count, count);
      gl.uniform2f(this.uCurve.origin, 0, 0);
      gl.uniform1f(this.uCurve.gamma, this.gamma);
      gl.uniform1i(this.uCurve.cull, 1);
      gl.uniform1i(this.uCurve.lcd, useLcd ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.bezierProg);
      gl.uniform1i(this.uBezier.curves, 0);
      gl.uniform1i(this.uBezier.count, count);
      gl.uniform2f(this.uBezier.origin, 0, 0);
      gl.uniform1f(this.uBezier.stroke, 1.35);
      gl.uniform1f(this.uBezier.hull, 0.7);
      gl.uniform1f(this.uBezier.handle, 4.0);
      gl.uniform1i(this.uBezier.hotCurve, -1);
      gl.uniform1i(this.uBezier.hotPt, -1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
    }
    gl.disable(gl.SCISSOR_TEST);

    const canvas = gl.canvas as HTMLCanvasElement;
    const W = canvas.width;
    const H = canvas.height;
    const ndcX0 = (dx0 / W) * 2 - 1;
    const ndcX1 = (dx1 / W) * 2 - 1;
    const ndcY0 = 1 - (dy1 / H) * 2;
    const ndcY1 = 1 - (dy0 / H) * 2;

    const u1 = cellW / this.cpuTexW;
    const v1 = cellH / this.cpuTexH;
    const verts = new Float32Array([
      ndcX0, ndcY0, 0, 0,
      ndcX1, ndcY0, u1, 0,
      ndcX0, ndcY1, 0, v1,
      ndcX1, ndcY1, u1, v1,
    ]);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.BLEND);
    const col = draw.color ?? [1, 1, 1];
    if (useLcd) {
      gl.blendColor(col[0], col[1], col[2], 1);
      gl.blendFunc(gl.CONSTANT_COLOR, gl.ONE_MINUS_SRC_COLOR);
    } else {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.useProgram(this.blitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.cpuCovTex);
    const filt = oneToOne || useLcd ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
    gl.uniform1i(this.uBlit.tex, 0);
    gl.uniform3f(this.uBlit.color, col[0], col[1], col[2]);
    gl.uniform1f(this.uBlit.alpha, draw.alpha ?? 1);
    gl.uniform1f(this.uBlit.sharp, useWire || useLcd || oneToOne ? 0 : this.sharpen);
    gl.uniform1i(this.uBlit.lcd, useLcd ? 1 : 0);
    gl.bindVertexArray(this.blitVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blitVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }
}
