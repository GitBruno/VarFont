import {
  Blob,
  Buffer,
  Face,
  Feature,
  Font,
  Variation,
  shape,
  type SvgPathCommand,
} from 'harfbuzzjs';
import {
  type AxisInfo,
  type AvarSegment,
  type FontNames,
  blendToDesign,
  parseAvar,
  parseFvar,
  parseNames,
  parseNumGlyphs,
} from './fvar';

export type SegType = 'line' | 'quad';

export interface Point {
  x: number;
  y: number;
}

export interface Seg {
  type: SegType;
  /** line: p0,p1; quad: p0,ctrl,p2 */
  p: Point[];
}

export interface GlyphCurves {
  segs: Seg[];
  bboxMin: Point;
  bboxMax: Point;
}

export interface PlacedGlyph {
  glyphId: number;
  cluster: number;
  x: number;
  y: number;
  xAdvance: number;
  rawAdvance: number;
  kern: number;
}

export interface FontFace {
  axes: AxisInfo[];
  avar: AvarSegment[][];
  upem: number;
  names: FontNames;
  numGlyphs: number;
  sampleOutline(glyphId: number, blend: Float32Array): { curves: GlyphCurves; advance: number };
  layout(text: string, designValues: number[]): PlacedGlyph[];
  designDefaults(): number[];
}

function emptyBBox(): { bboxMin: Point; bboxMax: Point } {
  return { bboxMin: { x: 1e30, y: 1e30 }, bboxMax: { x: -1e30, y: -1e30 } };
}

function recomputeBbox(g: GlyphCurves): void {
  const bb = emptyBBox();
  for (const s of g.segs) {
    for (const p of s.p) {
      bb.bboxMin.x = Math.min(bb.bboxMin.x, p.x);
      bb.bboxMin.y = Math.min(bb.bboxMin.y, p.y);
      bb.bboxMax.x = Math.max(bb.bboxMax.x, p.x);
      bb.bboxMax.y = Math.max(bb.bboxMax.y, p.y);
    }
  }
  g.bboxMin = bb.bboxMin;
  g.bboxMax = bb.bboxMax;
}

/** Approximate a cubic Bezier with two quadratic segments (TrueType fonts rarely need this). */
function cubicToQuads(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
): Array<{ p0: Point; c: Point; p2: Point }> {
  const m = {
    x: 0.125 * (p0.x + 3 * (p1.x + p2.x) + p3.x),
    y: 0.125 * (p0.y + 3 * (p1.y + p2.y) + p3.y),
  };
  const q1c = {
    x: p0.x + 0.75 * (p1.x - p0.x),
    y: p0.y + 0.75 * (p1.y - p0.y),
  };
  const q2c = {
    x: p3.x + 0.75 * (p2.x - p3.x),
    y: p3.y + 0.75 * (p2.y - p3.y),
  };
  return [
    { p0, c: q1c, p2: m },
    { p0: m, c: q2c, p2: p3 },
  ];
}

function pathToSegs(cmds: SvgPathCommand[]): Seg[] {
  const segs: Seg[] = [];
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  for (const cmd of cmds) {
    const t = cmd.type;
    const v = cmd.values;
    switch (t) {
      case 'M':
        cx = v[0]!;
        cy = v[1]!;
        startX = cx;
        startY = cy;
        break;
      case 'L': {
        const x = v[0]!;
        const y = v[1]!;
        segs.push({ type: 'line', p: [{ x: cx, y: cy }, { x, y }] });
        cx = x;
        cy = y;
        break;
      }
      case 'Q': {
        const c = { x: v[0]!, y: v[1]! };
        const p2 = { x: v[2]!, y: v[3]! };
        segs.push({ type: 'quad', p: [{ x: cx, y: cy }, c, p2] });
        cx = p2.x;
        cy = p2.y;
        break;
      }
      case 'C': {
        const p1 = { x: v[0]!, y: v[1]! };
        const p2 = { x: v[2]!, y: v[3]! };
        const p3 = { x: v[4]!, y: v[5]! };
        const quads = cubicToQuads({ x: cx, y: cy }, p1, p2, p3);
        for (const q of quads) {
          segs.push({ type: 'quad', p: [q.p0, q.c, q.p2] });
        }
        cx = p3.x;
        cy = p3.y;
        break;
      }
      case 'Z':
      case 'z':
        if (Math.abs(cx - startX) > 1e-4 || Math.abs(cy - startY) > 1e-4) {
          segs.push({
            type: 'line',
            p: [
              { x: cx, y: cy },
              { x: startX, y: startY },
            ],
          });
        }
        cx = startX;
        cy = startY;
        break;
      default:
        // Relative commands / arcs — HarfBuzz draw API emits absolute M/L/Q/C/Z.
        break;
    }
  }
  return segs;
}

export async function loadFontFace(url: string, onProgress?: (msg: string) => void): Promise<FontFace> {
  onProgress?.('Fetching font…');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch font: ${res.status} ${url}`);
  const buf = await res.arrayBuffer();
  return loadFontFaceFromBuffer(buf, onProgress);
}

export async function loadFontFaceFromBuffer(
  buf: ArrayBuffer,
  onProgress?: (msg: string) => void,
): Promise<FontFace> {
  onProgress?.('Parsing fvar/avar…');
  const axes = parseFvar(buf);
  if (axes.length === 0) throw new Error('Not a variable font (no fvar table)');
  const avar = parseAvar(buf, axes.length);
  const names = parseNames(buf);
  const numGlyphs = parseNumGlyphs(buf);

  onProgress?.('Init HarfBuzz face…');
  const blob = new Blob(new Uint8Array(buf));
  const face = new Face(blob);
  const font = new Font(face);
  const upem = face.upem || 1000;
  font.setScale(upem, upem);
  onProgress?.('Font ready');

  const sampleOutline = (glyphId: number, blend: Float32Array) => {
    const vars = axes.map((ax, i) => new Variation(ax.tag, blendToDesign(ax, avar[i]!, blend[i]!)));
    font.setVariations(vars);
    const cmds = font.glyphToJson(glyphId);
    const segs = pathToSegs(cmds);
    const curves: GlyphCurves = { segs, ...emptyBBox() };
    recomputeBbox(curves);
    // Advance from extents / shaping-less metric: use glyph advance via extents width+bearing fallback.
    // Prefer shaped advance when available; for morph sampling use horizontal advance from extents.
    const advance = font.glyphHAdvance(glyphId);
    return { curves, advance };
  };

  const noLigatures = [
    new Feature('liga', 0),
    new Feature('clig', 0),
    new Feature('dlig', 0),
  ];

  const layout = (text: string, designValues: number[]): PlacedGlyph[] => {
    const vars = axes.map((ax, i) => new Variation(ax.tag, designValues[i] ?? ax.default));
    font.setVariations(vars);
    const buffer = new Buffer();
    buffer.addText(text);
    buffer.guessSegmentProperties();
    shape(font, buffer, noLigatures);
    const infos = buffer.getGlyphInfos();
    const positions = buffer.getGlyphPositions();
    const out: PlacedGlyph[] = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i < infos.length; i++) {
      const info = infos[i]!;
      const pos = positions[i]!;
      const rawAdvance = font.glyphHAdvance(info.codepoint);
      out.push({
        glyphId: info.codepoint,
        cluster: info.cluster,
        x: x + pos.xOffset,
        y: y + pos.yOffset,
        xAdvance: pos.xAdvance,
        rawAdvance,
        kern: pos.xAdvance - rawAdvance,
      });
      x += pos.xAdvance;
      y += pos.yAdvance;
    }
    return out;
  };

  return {
    axes,
    avar,
    upem,
    names,
    numGlyphs,
    sampleOutline,
    layout,
    designDefaults: () => axes.map((a) => a.default),
  };
}
