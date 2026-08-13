/** OpenType fvar / avar parsers for variable-font axis metadata. */

export interface AxisInfo {
  tag: string;
  name: string;
  min: number;
  default: number;
  max: number;
}

export interface AvarSegment {
  fromCoord: number;
  toCoord: number;
}

function tagAt(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function findTable(buf: ArrayBuffer, tag: string): { offset: number; length: number } | null {
  const view = new DataView(buf);
  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    if (tagAt(view, o) === tag) {
      return { offset: view.getUint32(o + 8), length: view.getUint32(o + 12) };
    }
  }
  return null;
}

function fixed16_16(view: DataView, offset: number): number {
  return view.getInt32(offset) / 65536;
}

function f2dot14(view: DataView, offset: number): number {
  return view.getInt16(offset) / 16384;
}

export interface FontNames {
  family: string;
  subfamily: string;
  version: string;
}

/** Decode a name-table string record (UTF-16BE for Windows/Unicode, Latin-1 for Mac). */
function decodeNameString(
  view: DataView,
  offset: number,
  length: number,
  platformID: number,
): string {
  if (platformID === 3 || platformID === 0) {
    let s = '';
    for (let i = 0; i + 1 < length; i += 2) s += String.fromCharCode(view.getUint16(offset + i));
    return s;
  }
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}

/** Family / subfamily / version from the OpenType name table. */
export function parseNames(buf: ArrayBuffer): FontNames {
  const out: FontNames = { family: 'Unknown', subfamily: '', version: '' };
  const loc = findTable(buf, 'name');
  if (!loc) return out;
  const view = new DataView(buf, loc.offset, loc.length);
  const count = view.getUint16(2);
  const storage = view.getUint16(4);
  const byId = new Map<number, { s: string; score: number }>();
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 12;
    const platformID = view.getUint16(o);
    const languageID = view.getUint16(o + 4);
    const nameID = view.getUint16(o + 6);
    const length = view.getUint16(o + 8);
    const strOff = view.getUint16(o + 10);
    if (storage + strOff + length > loc.length) continue;
    // Prefer Windows en-US, then any Windows/Unicode, then Mac.
    const score =
      platformID === 3 && languageID === 0x409 ? 3 : platformID === 3 || platformID === 0 ? 2 : 1;
    const prev = byId.get(nameID);
    if (prev && prev.score >= score) continue;
    const s = decodeNameString(view, storage + strOff, length, platformID);
    if (s) byId.set(nameID, { s, score });
  }
  const pick = (...ids: number[]) => {
    for (const id of ids) {
      const hit = byId.get(id);
      if (hit) return hit.s;
    }
    return '';
  };
  out.family = pick(16, 1) || 'Unknown';
  out.subfamily = pick(17, 2);
  out.version = pick(5).replace(/^Version\s*/i, '');
  return out;
}

/** Glyph count from maxp. */
export function parseNumGlyphs(buf: ArrayBuffer): number {
  const loc = findTable(buf, 'maxp');
  if (!loc) return 0;
  return new DataView(buf, loc.offset, loc.length).getUint16(4);
}

export function parseFvar(buf: ArrayBuffer): AxisInfo[] {  const loc = findTable(buf, 'fvar');
  if (!loc) return [];
  const view = new DataView(buf, loc.offset, loc.length);
  const axisOffset = view.getUint16(4);
  const axisCount = view.getUint16(8);
  const axisSize = view.getUint16(10);
  const axes: AxisInfo[] = [];
  for (let i = 0; i < axisCount; i++) {
    const o = axisOffset + i * axisSize;
    const tag = tagAt(view, o);
    axes.push({
      tag,
      name: tag,
      min: fixed16_16(view, o + 4),
      default: fixed16_16(view, o + 8),
      max: fixed16_16(view, o + 12),
    });
  }
  return axes;
}

/** Per-axis avar segment maps (normalized design → normalized blend). */
export function parseAvar(buf: ArrayBuffer, axisCount: number): AvarSegment[][] {
  const loc = findTable(buf, 'avar');
  const identity: AvarSegment[][] = Array.from({ length: axisCount }, () => [
    { fromCoord: -1, toCoord: -1 },
    { fromCoord: 0, toCoord: 0 },
    { fromCoord: 1, toCoord: 1 },
  ]);
  if (!loc) return identity;
  const view = new DataView(buf, loc.offset, loc.length);
  const major = view.getUint16(0);
  if (major !== 1) return identity;
  // OpenType avar: major, minor, reserved, axisCount
  const count = view.getUint16(6);
  let o = 8;
  const maps: AvarSegment[][] = [];
  for (let i = 0; i < count; i++) {
    const pairCount = view.getUint16(o);
    o += 2;
    const segs: AvarSegment[] = [];
    for (let p = 0; p < pairCount; p++) {
      segs.push({ fromCoord: f2dot14(view, o), toCoord: f2dot14(view, o + 2) });
      o += 4;
    }
    maps.push(segs.length ? segs : identity[0]!);
  }
  while (maps.length < axisCount) maps.push(identity[0]!);
  return maps.slice(0, axisCount);
}

/** Design value → normalized [-1,1] (pre-avar). */
export function designToNormalized(axis: AxisInfo, design: number): number {
  const v = Math.min(axis.max, Math.max(axis.min, design));
  if (v < axis.default) {
    const den = axis.default - axis.min;
    return den > 1e-9 ? (v - axis.default) / den : 0;
  }
  if (v > axis.default) {
    const den = axis.max - axis.default;
    return den > 1e-9 ? (v - axis.default) / den : 0;
  }
  return 0;
}

/** Normalized (pre-avar) → design. */
export function normalizedToDesign(axis: AxisInfo, norm: number): number {
  const n = Math.min(1, Math.max(-1, norm));
  if (n < 0) return axis.default + n * (axis.default - axis.min);
  if (n > 0) return axis.default + n * (axis.max - axis.default);
  return axis.default;
}

function mapSegments(segs: AvarSegment[], x: number, fromKey: 'fromCoord' | 'toCoord'): number {
  const toKey = fromKey === 'fromCoord' ? 'toCoord' : 'fromCoord';
  if (segs.length === 0) return x;
  if (x <= segs[0]![fromKey]) return segs[0]![toKey];
  for (let i = 0; i + 1 < segs.length; i++) {
    const a = segs[i]!;
    const b = segs[i + 1]!;
    if (x <= b[fromKey]) {
      const t = (x - a[fromKey]) / (b[fromKey] - a[fromKey] || 1);
      return a[toKey] + t * (b[toKey] - a[toKey]);
    }
  }
  return segs[segs.length - 1]![toKey];
}

export function applyAvar(segs: AvarSegment[], normDesign: number): number {
  return mapSegments(segs, normDesign, 'fromCoord');
}

/**
 * Interior avar knots per half-axis (post-avar blend positions in (0,1)),
 * where the variation model can bend (intermediate masters typically sit on
 * avar breakpoints). `pos` for blend (0,1); `neg` for (-1,0) as magnitudes.
 */
export function avarInteriorKnots(segs: AvarSegment[]): { pos: number[]; neg: number[] } {
  const pos: number[] = [];
  const neg: number[] = [];
  for (const s of segs) {
    const t = s.toCoord;
    if (t > 1e-4 && t < 1 - 1e-4) pos.push(t);
    else if (t < -1e-4 && t > -1 + 1e-4) neg.push(-t);
  }
  pos.sort((a, b) => a - b);
  neg.sort((a, b) => a - b);
  return { pos, neg };
}

export function invertAvar(segs: AvarSegment[], blend: number): number {
  return mapSegments(segs, blend, 'toCoord');
}

export function designToBlend(axis: AxisInfo, segs: AvarSegment[], design: number): number {
  return applyAvar(segs, designToNormalized(axis, design));
}

export function blendToDesign(axis: AxisInfo, segs: AvarSegment[], blend: number): number {
  return normalizedToDesign(axis, invertAvar(segs, blend));
}
