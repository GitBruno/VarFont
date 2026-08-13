/** NaN/degeneracy scan over demo glyphs at animated positions. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFontFaceFromBuffer } from '../src/font/hb';
import { MorphCache, termWeight } from '../src/morph/cell';

const here = dirname(fileURLToPath(import.meta.url));
const buf = readFileSync(join(here, '..', 'public', 'RobotoFlex.ttf'));
const face = await loadFontFaceFromBuffer(
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
);
const morph = new MorphCache(face);
const defaults = face.designDefaults();
const n = face.axes.length;

let bad = 0;
for (const ch of [...new Set('VarFont')]) {
  const gid = face.layout(ch, defaults)[0]!.glyphId;
  const cell = morph.ensure(gid, defaults);
  // Scan term payloads.
  for (const t of cell.terms) {
    if (t.center !== undefined && (!(t.wl! > 0) || !(t.wr! > 0))) {
      console.log(`'${ch}' BAD HAT span: center=${t.center} wl=${t.wl} wr=${t.wr}`);
      bad++;
    }
    if (!Number.isFinite(t.adv)) {
      console.log(`'${ch}' BAD adv`, t);
      bad++;
    }
    for (const s of t.curves.segs) {
      for (const p of s.p) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          console.log(`'${ch}' BAD term point`, t.axis, t.sign, t.center);
          bad++;
        }
      }
    }
  }
  // Scan weights + advance at random animated positions.
  let seed = 999;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
  for (let k = 0; k < 200; k++) {
    const frac = new Float32Array(n);
    for (let i = 0; i < n; i++) frac[i] = rand() * 2 - 1;
    cell.frac.set(frac);
    let adv = cell.baseAdv;
    for (const t of cell.terms) {
      const w = termWeight(t, frac);
      if (!Number.isFinite(w) || w < -1e-6 || w > 1 + 1e-6) {
        console.log(`'${ch}' BAD weight ${w}`, t.axis, t.sign, t.center, t.wl, t.wr);
        bad++;
      }
      adv += w * t.adv;
    }
    if (!Number.isFinite(adv) || adv < 0 || adv > face.upem * 3) {
      console.log(`'${ch}' SUSPECT advance ${adv} at`, [...frac].map((v) => v.toFixed(2)).join(','));
      bad++;
    }
  }
  console.log(`'${ch}' terms=${cell.terms.length} baseAdv=${cell.baseAdv} ok`);
}
console.log(bad === 0 ? 'ALL SANE' : `${bad} PROBLEMS`);
