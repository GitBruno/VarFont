import { avarInteriorKnots, designToBlend } from '../font/fvar';
import type { FontFace, GlyphCurves, Seg } from '../font/hb';

const ACTIVE_EPS = 0.25; // font units
/**
 * Term budget. Mirrors the native renderer: up to 64 terms reconstruct on the
 * GPU (uWeight[64] in recon.frag.glsl); cells with more terms fall back to
 * CPU reconstruction of the control points (kReconMaxTerms in
 * imvarfont_gl.cpp: "more -> CPU recon"). Coverage always renders on GPU.
 */
export const GPU_MAX_TERMS = 64;
const REFINE_DEPTH = 2; // dyadic fallback when a font has no avar knots

/** Display axes the demo animates hard — these get pairwise cross coupling. */
const CROSS_TAGS = ['wght', 'wdth', 'opsz', 'slnt', 'GRAD'];

/**
 * One reconstruction term: a delta outline with a scalar weight derived from
 * the current blend coordinates.
 *
 * - linear:  w = b                                   (main effect, b = |half-axis|)
 * - hat:     w = tent(b) around `center`, spans wl/wr (interior knot correction)
 * - cross:   w = b1 · b2                             (pair coupling, quadrant)
 */
export interface TermEntry {
  axis: number;
  sign: 1 | -1;
  /** Present for pair/triple cross terms. */
  axis2?: number;
  sign2?: 1 | -1;
  /** Present for triple cross terms. */
  axis3?: number;
  sign3?: 1 | -1;
  /** Present for 4-axis cross terms (e.g. Roboto Flex wght·wdth·opsz·slnt). */
  axis4?: number;
  sign4?: 1 | -1;
  /** Present for hat terms: tent center and left/right spans on [0,1]. */
  center?: number;
  wl?: number;
  wr?: number;
  curves: GlyphCurves;
  adv: number;
}

/** Blend weight of a term for the current clamped blend coordinates. */
export function termWeight(t: TermEntry, frac: Float32Array): number {
  const f = frac[t.axis]!;
  const b = t.sign > 0 ? Math.max(f, 0) : Math.max(-f, 0);
  let w: number;
  if (t.center !== undefined) {
    w = b < t.center ? Math.max(0, 1 - (t.center - b) / t.wl!) : Math.max(0, 1 - (b - t.center) / t.wr!);
  } else {
    w = b;
  }
  if (t.axis2 !== undefined) {
    const f2 = frac[t.axis2]!;
    w *= t.sign2! > 0 ? Math.max(f2, 0) : Math.max(-f2, 0);
  }
  if (t.axis3 !== undefined) {
    const f3 = frac[t.axis3]!;
    w *= t.sign3! > 0 ? Math.max(f3, 0) : Math.max(-f3, 0);
  }
  if (t.axis4 !== undefined) {
    const f4 = frac[t.axis4]!;
    w *= t.sign4! > 0 ? Math.max(f4, 0) : Math.max(-f4, 0);
  }
  return w;
}

/**
 * Default-anchored morph cell, knot-exact per axis.
 *
 * Base at the default instance; per active half-axis a linear delta to the
 * outer master plus hat corrections at the font's own interior knots (avar
 * breakpoints, where intermediate masters sit), making the per-axis
 * reconstruction pass through every defined point. Pairs of display axes get
 * quadrant cross deltas restoring bilinear coupling. Axis motion never
 * re-samples outlines — weights are recomputed per frame.
 */
export interface MorphCell {
  ok: boolean;
  n: number;
  base: GlyphCurves;
  baseAdv: number;
  /** Current blend coordinates, clamped to [-1,1]. */
  frac: Float32Array;
  terms: TermEntry[];
  gpuDirty: boolean;
}

export interface MorphStats {
  rebuilds: number;
  samples: number;
}

function cloneCurves(g: GlyphCurves): GlyphCurves {
  return {
    segs: g.segs.map((s) => ({
      type: s.type,
      p: s.p.map((p) => ({ x: p.x, y: p.y })),
    })),
    bboxMin: { ...g.bboxMin },
    bboxMax: { ...g.bboxMax },
  };
}

function curvesMaxAbs(g: GlyphCurves): number {
  let mx = 0;
  for (const s of g.segs) {
    for (const p of s.p) mx = Math.max(mx, Math.abs(p.x), Math.abs(p.y));
  }
  return mx;
}

/** other − base, or null when the outlines are not point-compatible. */
function makeDelta(base: GlyphCurves, other: GlyphCurves): GlyphCurves | null {
  if (base.segs.length !== other.segs.length) return null;
  const out: GlyphCurves = {
    segs: [],
    bboxMin: { x: 0, y: 0 },
    bboxMax: { x: 0, y: 0 },
  };
  for (let i = 0; i < base.segs.length; i++) {
    const b = base.segs[i]!;
    const o = other.segs[i]!;
    if (b.type !== o.type || b.p.length !== o.p.length) return null;
    const d: Seg = { type: b.type, p: [] };
    for (let j = 0; j < b.p.length; j++) {
      d.p.push({ x: o.p[j]!.x - b.p[j]!.x, y: o.p[j]!.y - b.p[j]!.y });
    }
    out.segs.push(d);
  }
  return out;
}

function addScaled(target: GlyphCurves, d: GlyphCurves, w: number): void {
  if (w === 0) return;
  for (let i = 0; i < target.segs.length; i++) {
    const t = target.segs[i]!;
    const s = d.segs[i]!;
    for (let j = 0; j < t.p.length; j++) {
      t.p[j]!.x += w * s.p[j]!.x;
      t.p[j]!.y += w * s.p[j]!.y;
    }
  }
}

export class MorphCache {
  readonly cells = new Map<number, MorphCell>();
  readonly stats: MorphStats = { rebuilds: 0, samples: 0 };
  private frameRebuilds = 0;
  private readonly refineTol: number;
  private readonly significant: number;

  constructor(private readonly face: FontFace) {
    this.refineTol = face.upem * 0.003; // ~6 font units at 2048 upem
    this.significant = face.upem * 0.015; // only probe axes that move outlines
  }

  beginFrame(): void {
    this.frameRebuilds = 0;
  }

  getFrameRebuilds(): number {
    return this.frameRebuilds;
  }

  currentBlend(designValues: number[]): Float32Array {
    const n = this.face.axes.length;
    const blend = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      blend[i] = designToBlend(this.face.axes[i]!, this.face.avar[i]!, designValues[i]!);
    }
    return blend;
  }

  private sample(glyphId: number, blend: Float32Array) {
    this.stats.samples++;
    return this.face.sampleOutline(glyphId, blend);
  }

  /** Reconstruct the single-axis outline and advance at half-axis position b. */
  private evalHalfAxis(
    cell: MorphCell,
    axis: number,
    sign: 1 | -1,
    b: number,
  ): { curves: GlyphCurves; adv: number } {
    const curves = cloneCurves(cell.base);
    let adv = cell.baseAdv;
    for (const t of cell.terms) {
      if (t.axis !== axis || t.sign !== sign || t.axis2 !== undefined) continue;
      let w: number;
      if (t.center !== undefined) {
        w =
          b < t.center
            ? Math.max(0, 1 - (t.center - b) / t.wl!)
            : Math.max(0, 1 - (b - t.center) / t.wr!);
      } else {
        w = b;
      }
      if (w === 0) continue;
      addScaled(curves, t.curves, w);
      adv += w * t.adv;
    }
    return { curves, adv };
  }

  /**
   * Hat corrections at the font's own interior knots (avar breakpoints) so
   * the per-axis blend passes through every defined intermediate master.
   */
  private addKnotHats(
    cell: MorphCell,
    glyphId: number,
    coord: Float32Array,
    axis: number,
    sign: 1 | -1,
    knots: number[],
    linear: GlyphCurves,
    linearAdv: number,
  ): void {
    // Sample every candidate knot against the pure linear reconstruction.
    const cand: { b: number; curves: GlyphCurves; adv: number }[] = [];
    for (const b of knots) {
      coord.fill(0);
      coord[axis] = sign * b;
      const s = this.sample(glyphId, coord);
      const pred = cloneCurves(cell.base);
      addScaled(pred, linear, b);
      const corr = makeDelta(pred, s.curves);
      if (!corr || curvesMaxAbs(corr) <= this.refineTol) continue;
      cand.push({ b, curves: corr, adv: s.advance - (cell.baseAdv + b * linearAdv) });
    }
    // Tents span adjacent kept knots (plus the 0 and 1 endpoints), so each
    // correction is exact at its knot and vanishes at the others.
    for (let k = 0; k < cand.length; k++) {
      const prev = k > 0 ? cand[k - 1]!.b : 0;
      const next = k + 1 < cand.length ? cand[k + 1]!.b : 1;
      cell.terms.push({
        axis,
        sign,
        center: cand[k]!.b,
        wl: cand[k]!.b - prev,
        wr: next - cand[k]!.b,
        curves: cand[k]!.curves,
        adv: cand[k]!.adv,
      });
    }
  }

  /** Dyadic fallback for fonts without avar knots on this half-axis. */
  private refineHalfAxis(
    cell: MorphCell,
    glyphId: number,
    coord: Float32Array,
    axis: number,
    sign: 1 | -1,
    lo: number,
    hi: number,
    depth: number,
  ): void {
    const mid = 0.5 * (lo + hi);
    coord.fill(0);
    coord[axis] = sign * mid;
    const s = this.sample(glyphId, coord);
    const pred = this.evalHalfAxis(cell, axis, sign, mid);
    const corr = makeDelta(pred.curves, s.curves);
    if (!corr || curvesMaxAbs(corr) <= this.refineTol) return;
    const hw = 0.5 * (hi - lo);
    cell.terms.push({
      axis,
      sign,
      center: mid,
      wl: hw,
      wr: hw,
      curves: corr,
      adv: s.advance - pred.adv,
    });
    if (depth + 1 < REFINE_DEPTH) {
      this.refineHalfAxis(cell, glyphId, coord, axis, sign, lo, mid, depth + 1);
      this.refineHalfAxis(cell, glyphId, coord, axis, sign, mid, hi, depth + 1);
    }
  }

  private build(glyphId: number): MorphCell {
    this.stats.rebuilds++;
    this.frameRebuilds++;
    const n = this.face.axes.length;
    const zero = new Float32Array(n);
    const baseSample = this.sample(glyphId, zero);
    const cell: MorphCell = {
      ok: true,
      n,
      base: cloneCurves(baseSample.curves),
      baseAdv: baseSample.advance,
      frac: new Float32Array(n),
      terms: [],
      gpuDirty: true,
    };
    if (cell.base.segs.length === 0) return cell;

    const coord = new Float32Array(n);
    const mainDelta: (GlyphCurves | null)[][] = [Array(n).fill(null), Array(n).fill(null)];
    const mainAdv: number[][] = [Array(n).fill(0), Array(n).fill(0)];

    // Main effects: one linear delta per active half-axis.
    for (let i = 0; i < n; i++) {
      for (const sign of [1, -1] as const) {
        coord.fill(0);
        coord[i] = sign;
        const s = this.sample(glyphId, coord);
        const d = makeDelta(cell.base, s.curves);
        if (!d || curvesMaxAbs(d) <= ACTIVE_EPS) continue;
        const adv = s.advance - cell.baseAdv;
        cell.terms.push({ axis: i, sign, curves: d, adv });
        mainDelta[sign > 0 ? 0 : 1]![i] = d;
        mainAdv[sign > 0 ? 0 : 1]![i] = adv;
      }
    }

    // Interior knots per significant half-axis: use the font's avar
    // breakpoints when present, dyadic probing otherwise.
    for (let i = 0; i < n; i++) {
      const knots = avarInteriorKnots(this.face.avar[i]!);
      for (const sign of [1, -1] as const) {
        const d = mainDelta[sign > 0 ? 0 : 1]![i];
        if (!d || curvesMaxAbs(d) < this.significant) continue;
        const ks = sign > 0 ? knots.pos : knots.neg;
        if (ks.length > 0) {
          this.addKnotHats(
            cell,
            glyphId,
            coord,
            i,
            sign,
            ks,
            d,
            mainAdv[sign > 0 ? 0 : 1]![i]!,
          );
        } else {
          this.refineHalfAxis(cell, glyphId, coord, i, sign, 0, 1, 0);
        }
      }
    }

    // Pairwise cross coupling among the display axes: quadrant deltas beyond
    // the sum of both single-axis reconstructions (linear at the corner; hats
    // vanish at b=1).
    const crossIdx = CROSS_TAGS.map((t) => this.face.axes.findIndex((a) => a.tag === t)).filter(
      (i) => i >= 0,
    );
    const half = (i: number, sign: 1 | -1) => mainDelta[sign > 0 ? 0 : 1]![i];
    const halfAdv = (i: number, sign: 1 | -1) => mainAdv[sign > 0 ? 0 : 1]![i]!;
    const pairKey = (i: number, si: number, j: number, sj: number) => `${i},${si},${j},${sj}`;
    const pairs = new Map<string, { curves: GlyphCurves; adv: number }>();
    for (let a = 0; a < crossIdx.length; a++) {
      for (let b = a + 1; b < crossIdx.length; b++) {
        const i = crossIdx[a]!;
        const j = crossIdx[b]!;
        for (const si of [1, -1] as const) {
          if (!half(i, si)) continue;
          for (const sj of [1, -1] as const) {
            if (!half(j, sj)) continue;
            coord.fill(0);
            coord[i] = si;
            coord[j] = sj;
            const s = this.sample(glyphId, coord);
            const pred = cloneCurves(cell.base);
            addScaled(pred, half(i, si)!, 1);
            addScaled(pred, half(j, sj)!, 1);
            const dPair = makeDelta(pred, s.curves);
            if (!dPair || curvesMaxAbs(dPair) <= this.refineTol) continue;
            const adv = s.advance - (cell.baseAdv + halfAdv(i, si) + halfAdv(j, sj));
            pairs.set(pairKey(i, si, j, sj), { curves: dPair, adv });
            cell.terms.push({ axis: i, sign: si, axis2: j, sign2: sj, curves: dPair, adv });
          }
        }
      }
    }

    const triKey = (i: number, si: number, j: number, sj: number, k: number, sk: number) =>
      `${i},${si},${j},${sj},${k},${sk}`;
    const triples = new Map<string, { curves: GlyphCurves; adv: number }>();

    // Third-order coupling: octant deltas beyond mains + pair terms. Roboto
    // Flex has gvar tuples peaking on three axes at once (e.g. wght·wdth·opsz)
    // that make combined extremes fold without this. Only octants where some
    // pair coupling was significant are worth sampling.
    for (let a = 0; a < crossIdx.length; a++) {
      for (let b = a + 1; b < crossIdx.length; b++) {
        for (let c = b + 1; c < crossIdx.length; c++) {
          const i = crossIdx[a]!;
          const j = crossIdx[b]!;
          const k = crossIdx[c]!;
          for (const si of [1, -1] as const) {
            if (!half(i, si)) continue;
            for (const sj of [1, -1] as const) {
              if (!half(j, sj)) continue;
              for (const sk of [1, -1] as const) {
                if (!half(k, sk)) continue;
                const pIJ = pairs.get(pairKey(i, si, j, sj));
                const pIK = pairs.get(pairKey(i, si, k, sk));
                const pJK = pairs.get(pairKey(j, sj, k, sk));
                if (!pIJ && !pIK && !pJK) continue;
                coord.fill(0);
                coord[i] = si;
                coord[j] = sj;
                coord[k] = sk;
                const s = this.sample(glyphId, coord);
                const pred = cloneCurves(cell.base);
                addScaled(pred, half(i, si)!, 1);
                addScaled(pred, half(j, sj)!, 1);
                addScaled(pred, half(k, sk)!, 1);
                let advPred = cell.baseAdv + halfAdv(i, si) + halfAdv(j, sj) + halfAdv(k, sk);
                for (const p of [pIJ, pIK, pJK]) {
                  if (!p) continue;
                  addScaled(pred, p.curves, 1);
                  advPred += p.adv;
                }
                const dTri = makeDelta(pred, s.curves);
                if (!dTri || curvesMaxAbs(dTri) <= this.refineTol) continue;
                const adv = s.advance - advPred;
                triples.set(triKey(i, si, j, sj, k, sk), { curves: dTri, adv });
                cell.terms.push({
                  axis: i,
                  sign: si,
                  axis2: j,
                  sign2: sj,
                  axis3: k,
                  sign3: sk,
                  curves: dTri,
                  adv,
                });
              }
            }
          }
        }
      }
    }

    // Fourth-order coupling: Roboto Flex defines explicit 4-axis corner tuples
    // (notably wght·wdth·opsz·slnt where ultra-condensed bold slanted bowls
    // distort by ~50–110 units without the 4-way corner delta). Only sample
    // 4-tuples that already have a significant triple.
    for (let a = 0; a < crossIdx.length; a++) {
      for (let b = a + 1; b < crossIdx.length; b++) {
        for (let c = b + 1; c < crossIdx.length; c++) {
          for (let d = c + 1; d < crossIdx.length; d++) {
            const i = crossIdx[a]!;
            const j = crossIdx[b]!;
            const k = crossIdx[c]!;
            const l = crossIdx[d]!;
            for (const si of [1, -1] as const) {
              if (!half(i, si)) continue;
              for (const sj of [1, -1] as const) {
                if (!half(j, sj)) continue;
                for (const sk of [1, -1] as const) {
                  if (!half(k, sk)) continue;
                  for (const sl of [1, -1] as const) {
                    if (!half(l, sl)) continue;
                    const tIJK = triples.get(triKey(i, si, j, sj, k, sk));
                    const tIJL = triples.get(triKey(i, si, j, sj, l, sl));
                    const tIKL = triples.get(triKey(i, si, k, sk, l, sl));
                    const tJKL = triples.get(triKey(j, sj, k, sk, l, sl));
                    if (!tIJK && !tIJL && !tIKL && !tJKL) continue;
                    coord.fill(0);
                    coord[i] = si;
                    coord[j] = sj;
                    coord[k] = sk;
                    coord[l] = sl;
                    const s = this.sample(glyphId, coord);
                    const pred = cloneCurves(cell.base);
                    addScaled(pred, half(i, si)!, 1);
                    addScaled(pred, half(j, sj)!, 1);
                    addScaled(pred, half(k, sk)!, 1);
                    addScaled(pred, half(l, sl)!, 1);
                    let advPred =
                      cell.baseAdv +
                      halfAdv(i, si) +
                      halfAdv(j, sj) +
                      halfAdv(k, sk) +
                      halfAdv(l, sl);
                    for (const p of [
                      pairs.get(pairKey(i, si, j, sj)),
                      pairs.get(pairKey(i, si, k, sk)),
                      pairs.get(pairKey(i, si, l, sl)),
                      pairs.get(pairKey(j, sj, k, sk)),
                      pairs.get(pairKey(j, sj, l, sl)),
                      pairs.get(pairKey(k, sk, l, sl)),
                      tIJK,
                      tIJL,
                      tIKL,
                      tJKL,
                    ]) {
                      if (!p) continue;
                      addScaled(pred, p.curves, 1);
                      advPred += p.adv;
                    }
                    const dQuad = makeDelta(pred, s.curves);
                    if (!dQuad || curvesMaxAbs(dQuad) <= Math.max(this.refineTol, 6.0)) continue;
                    cell.terms.push({
                      axis: i,
                      sign: si,
                      axis2: j,
                      sign2: sj,
                      axis3: k,
                      sign3: sk,
                      axis4: l,
                      sign4: sl,
                      curves: dQuad,
                      adv: s.advance - advPred,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    // Term budget: keep all 1D mains and the strongest higher-order/hat terms
    // within the GPU uniform array budget (uWeight[64]) so no glyph silently
    // falls back to per-frame CPU reconstruction.
    if (cell.terms.length > GPU_MAX_TERMS) {
      const mains = cell.terms.filter((t) => t.axis2 === undefined && t.center === undefined);
      const extras = cell.terms
        .filter((t) => t.axis2 !== undefined || t.center !== undefined)
        .sort((a, b) => curvesMaxAbs(b.curves) - curvesMaxAbs(a.curves));
      extras.length = Math.max(0, GPU_MAX_TERMS - mains.length);
      cell.terms = [...mains, ...extras];
    }
    return cell;
  }

  ensure(glyphId: number, designValues: number[]): MorphCell {
    const n = this.face.axes.length;
    let cell = this.cells.get(glyphId);
    if (!cell || !cell.ok || cell.n !== n) {
      cell = this.build(glyphId);
      this.cells.set(glyphId, cell);
    }
    const blend = this.currentBlend(designValues);
    for (let i = 0; i < n; i++) {
      cell.frac[i] = Math.min(1, Math.max(-1, blend[i]!));
    }
    return cell;
  }

  /** Blended advance width in design units for layout. */
  advance(cell: MorphCell): number {
    let adv = cell.baseAdv;
    for (const t of cell.terms) {
      const w = termWeight(t, cell.frac);
      if (w !== 0) adv += w * t.adv;
    }
    return adv;
  }

  /** Prebuild morph cells for a set of glyph ids (yields between glyphs). */
  async prewarm(
    glyphIds: number[],
    designValues: number[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    const unique = [...new Set(glyphIds.filter((id) => id > 0))];
    for (let i = 0; i < unique.length; i++) {
      this.ensure(unique[i]!, designValues);
      onProgress?.(i + 1, unique.length);
      // Yield to the event loop even if timers are starved by a previous HMR loop.
      await new Promise<void>((r) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => r();
        ch.port2.postMessage(0);
      });
    }
  }
}
