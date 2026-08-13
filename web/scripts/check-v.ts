/**
 * Headless fidelity check: compares the morph-cell reconstruction against
 * ground-truth HarfBuzz sampling at extreme blend positions, reporting the
 * max control-point error in font units. Run: npx tsx scripts/check-v.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFontFaceFromBuffer, type GlyphCurves } from '../src/font/hb';
import { MorphCache, termWeight } from '../src/morph/cell';

const here = dirname(fileURLToPath(import.meta.url));
const fontPath = join(here, '..', 'public', 'RobotoFlex.ttf');
const buf = readFileSync(fontPath);

const face = await loadFontFaceFromBuffer(
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
);
console.log(`Font: ${face.names.family}, upem ${face.upem}, ${face.axes.length} axes`);

const morph = new MorphCache(face);
const defaults = face.designDefaults();

// Glyph id for 'V' via layout at defaults.
const placed = face.layout('V', defaults);
const gid = placed[0]!.glyphId;
console.log(`Glyph 'V' id = ${gid}`);

const cell = morph.ensure(gid, defaults);
console.log(`Cell terms: ${cell.terms.length} (samples so far: ${morph.stats.samples})`);

function reconstruct(frac: Float32Array): GlyphCurves {
  const out: GlyphCurves = {
    segs: cell.base.segs.map((s) => ({
      type: s.type,
      p: s.p.map((p) => ({ x: p.x, y: p.y })),
    })),
    bboxMin: { ...cell.base.bboxMin },
    bboxMax: { ...cell.base.bboxMax },
  };
  for (const t of cell.terms) {
    const w = termWeight(t, frac);
    if (w === 0) continue;
    for (let i = 0; i < out.segs.length; i++) {
      const o = out.segs[i]!;
      const d = t.curves.segs[i]!;
      for (let j = 0; j < o.p.length; j++) {
        o.p[j]!.x += w * d.p[j]!.x;
        o.p[j]!.y += w * d.p[j]!.y;
      }
    }
  }
  return out;
}

function maxErr(a: GlyphCurves, b: GlyphCurves): number {
  let mx = 0;
  for (let i = 0; i < a.segs.length; i++) {
    for (let j = 0; j < a.segs[i]!.p.length; j++) {
      const pa = a.segs[i]!.p[j]!;
      const pb = b.segs[i]!.p[j]!;
      mx = Math.max(mx, Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
    }
  }
  return mx;
}

const n = face.axes.length;
const byTag = new Map(face.axes.map((a, i) => [a.tag, i]));

function testAt(desc: string, coords: Record<string, number>): number {
  const frac = new Float32Array(n);
  for (const [tag, v] of Object.entries(coords)) {
    const i = byTag.get(tag);
    if (i !== undefined) frac[i] = v;
  }
  const truth = face.sampleOutline(gid, frac);
  const recon = reconstruct(frac);
  const err = maxErr(truth.curves, recon);
  const pct = ((100 * err) / face.upem).toFixed(2);
  console.log(`${desc.padEnd(44)} maxErr ${err.toFixed(1)}u (${pct}% upem)`);
  return err;
}

console.log('\n-- single axis --');
testAt('wght +1', { wght: 1 });
testAt('wght +0.5', { wght: 0.5 });
testAt('wght -1', { wght: -1 });
testAt('wdth -1', { wdth: -1 });
testAt('wdth +1', { wdth: 1 });
testAt('opsz -1', { opsz: -1 });
testAt('opsz +1', { opsz: 1 });

console.log('\n-- combined extremes (display axes) --');
let worst = 0;
worst = Math.max(worst, testAt('wght+1 wdth-1', { wght: 1, wdth: -1 }));
worst = Math.max(worst, testAt('wght+1 wdth-1 opsz+1', { wght: 1, wdth: -1, opsz: 1 }));
worst = Math.max(worst, testAt('wght+1 wdth+1 opsz-1', { wght: 1, wdth: 1, opsz: -1 }));
worst = Math.max(worst, testAt('wght-1 wdth-1 opsz-1', { wght: -1, wdth: -1, opsz: -1 }));
worst = Math.max(worst, testAt('wght+1 opsz+1 slnt-1 GRAD+1', { wght: 1, opsz: 1, slnt: -1, GRAD: 1 }));
worst = Math.max(worst, testAt('wght+0.7 wdth-0.6 opsz+0.8', { wght: 0.7, wdth: -0.6, opsz: 0.8 }));
worst = Math.max(worst, testAt('wght+0.5 wdth-1', { wght: 0.5, wdth: -1 }));

console.log('\n-- random probes (all axes, display-weighted like drift) --');
const display = new Set(['wght', 'wdth', 'opsz', 'slnt', 'GRAD']);
let rndWorst = 0;
let seed = 12345;
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
for (let k = 0; k < 12; k++) {
  const coords: Record<string, number> = {};
  for (const a of face.axes) {
    const amp = display.has(a.tag) ? 0.85 : 0.85;
    coords[a.tag] = (rand() * 2 - 1) * amp;
  }
  rndWorst = Math.max(rndWorst, testAt(`random #${k}`, coords));
}

console.log(`\nWorst combined: ${worst.toFixed(1)}u, worst random: ${rndWorst.toFixed(1)}u`);
console.log(`Total HB samples for cell build: ${morph.stats.samples}`);

function checkApex(desc: string, coords: Record<string, number>): void {
  // V-specific sanity: the inner apex (counter bottom) must stay above the
  // outer apex (glyph bottom) — the reported "inside-out V" failure mode.
  const frac = new Float32Array(n);
  for (const [tag, v] of Object.entries(coords)) {
    const i = byTag.get(tag);
    if (i !== undefined) frac[i] = v;
  }
  const recon = reconstruct(frac);
  const truth = face.sampleOutline(gid, frac);
  const ys = (g: GlyphCurves) => {
    let min = Infinity;
    for (const s of g.segs) for (const p of s.p) min = Math.min(min, p.y);
    return min;
  };
  console.log(
    `${desc.padEnd(30)} recon yMin ${ys(recon).toFixed(0)} vs truth yMin ${ys(truth.curves).toFixed(0)}`,
  );
}
console.log('\n-- V apex (yMin, recon vs truth) --');
checkApex('wght+1 wdth-1', { wght: 1, wdth: -1 });
checkApex('wght+1 opsz+1', { wght: 1, opsz: 1 });
checkApex('wght+0.6 wdth-0.8 opsz+0.5', { wght: 0.6, wdth: -0.8, opsz: 0.5 });

console.log('\n-- all demo glyphs at nasty corners --');
const corners: Record<string, number>[] = [
  { wght: 1, wdth: -1, opsz: 1 },
  { wght: 1, wdth: 1, opsz: -1 },
  { wght: -1, wdth: -1, opsz: -1 },
  { wght: 1, opsz: 1, slnt: -1, GRAD: 1 },
];
for (const ch of [...new Set('VarFont Ag@?&'.replace(' ', ''))]) {
  const g2 = face.layout(ch, defaults)[0]!.glyphId;
  const t0 = performance.now();
  const c2 = morph.ensure(g2, defaults);
  const buildMs = performance.now() - t0;
  let worstG = 0;
  for (const corner of corners) {
    const frac = new Float32Array(n);
    for (const [tag, v] of Object.entries(corner)) {
      const i = byTag.get(tag);
      if (i !== undefined) frac[i] = v;
    }
    const truth = face.sampleOutline(g2, frac);
    const recon: GlyphCurves = {
      segs: c2.base.segs.map((s) => ({ type: s.type, p: s.p.map((p) => ({ ...p })) })),
      bboxMin: { ...c2.base.bboxMin },
      bboxMax: { ...c2.base.bboxMax },
    };
    for (const t of c2.terms) {
      const w = termWeight(t, frac);
      if (w === 0) continue;
      for (let i = 0; i < recon.segs.length; i++) {
        for (let j = 0; j < recon.segs[i]!.p.length; j++) {
          recon.segs[i]!.p[j]!.x += w * t.curves.segs[i]!.p[j]!.x;
          recon.segs[i]!.p[j]!.y += w * t.curves.segs[i]!.p[j]!.y;
        }
      }
    }
    worstG = Math.max(worstG, maxErr(truth.curves, recon));
  }
  console.log(
    `'${ch}'  terms ${String(c2.terms.length).padStart(3)}  build ${buildMs.toFixed(0).padStart(4)}ms  worst corner err ${worstG.toFixed(1)}u`,
  );
}
