/**
 * Immediate-mode character UI in the spirit of ImTui (ggerganov/imtui):
 * a Dear ImGui-shaped panel made of a cell grid. Glyphs are drawn with the
 * same VarFont morph path as the wordmark — a first test toward a GPU font
 * editor, not a DOM overlay.
 */

export type Rgb = [number, number, number];

export const C = {
  text: [0.88, 0.88, 0.9] as Rgb,
  dim: [0.48, 0.48, 0.5] as Rgb,
  title: [1, 1, 1] as Rgb,
  accent: [0.45, 0.82, 1] as Rgb,
  hot: [1, 0.86, 0.38] as Rgb,
  on: [0.95, 0.97, 1] as Rgb,
  fill: [0.4, 0.78, 0.98] as Rgb,
  win: [0.62, 0.62, 0.65] as Rgb,
  good: [0.45, 0.9, 0.55] as Rgb,
};

export interface BoxChars {
  h: string;
  v: string;
  tl: string;
  tr: string;
  bl: string;
  br: string;
}

export const BOX_ASCII: BoxChars = {
  h: '-',
  v: '|',
  tl: '+',
  tr: '+',
  bl: '+',
  br: '+',
};

export const BOX_UNICODE: BoxChars = {
  h: '─',
  v: '│',
  tl: '┌',
  tr: '┐',
  bl: '└',
  br: '┘',
};

export interface TuiCell {
  ch: string;
  color: Rgb;
}

export class ImTui {
  cols = 36;
  rows = 2;
  originX = 10;
  originY = 10;
  cellW = 9;
  cellH = 16;
  box: BoxChars = BOX_ASCII;

  mx = -1;
  my = -1;
  down = false;
  clicked = false;
  released = false;
  /** Right-side title-bar badge (dock id while dragging / docked). */
  badge = '';

  private cells: TuiCell[] = [];
  private active = '';
  private cx = 1;
  private cy = 1;
  private innerW = 34;

  get activeId(): string {
    return this.active;
  }

  contains(cssX: number, cssY: number): boolean {
    return (
      cssX >= this.originX &&
      cssY >= this.originY &&
      cssX < this.originX + this.cols * this.cellW &&
      cssY < this.originY + this.rows * this.cellH
    );
  }

  titleContains(cssX: number, cssY: number): boolean {
    return (
      cssX >= this.originX &&
      cssY >= this.originY &&
      cssX < this.originX + this.cols * this.cellW &&
      cssY < this.originY + this.cellH
    );
  }

  cellAt(cssX: number, cssY: number): { c: number; r: number } {
    return {
      c: Math.floor((cssX - this.originX) / this.cellW),
      r: Math.floor((cssY - this.originY) / this.cellH),
    };
  }

  setPointer(cssX: number, cssY: number, down: boolean, clicked: boolean, released: boolean): void {
    const { c, r } = this.cellAt(cssX, cssY);
    this.mx = c;
    this.my = r;
    this.down = down;
    this.clicked = clicked;
    this.released = released;
  }

  begin(originX: number, originY: number, cellW: number, cellH: number, cols: number, box: BoxChars): void {
    this.originX = originX;
    this.originY = originY;
    this.cellW = cellW;
    this.cellH = cellH;
    this.cols = cols;
    this.box = box;
    this.innerW = cols - 2;
    this.cx = 1;
    this.cy = 1;
    this.rows = 2;
    this.cells = Array.from({ length: cols * 80 }, () => ({ ch: ' ', color: C.text }));
  }

  finish(title: string): void {
    const b = this.box;
    const last = this.cy; // first free row = bottom border
    this.rows = last + 1;
    for (let x = 0; x < this.cols; x++) {
      this.put(x, 0, b.h, C.win);
      this.put(x, last, b.h, C.win);
    }
    this.put(0, 0, b.tl, C.win);
    this.put(this.cols - 1, 0, b.tr, C.win);
    this.put(0, last, b.bl, C.win);
    this.put(this.cols - 1, last, b.br, C.win);
    const t = `:: ${title} `;
    this.write(2, 0, t.slice(0, this.cols - 4), C.title);
    if (this.badge) {
      const tag = this.badge.slice(0, 4);
      this.write(this.cols - tag.length - 2, 0, tag, C.hot);
    }
    for (let y = 1; y < last; y++) {
      this.put(0, y, b.v, C.win);
      this.put(this.cols - 1, y, b.v, C.win);
    }
    this.clicked = false;
    this.released = false;
  }

  newline(n = 1): void {
    this.cy += n;
    this.cx = 1;
  }

  text(s: string, color: Rgb = C.text): void {
    this.write(1, this.cy, s.slice(0, this.innerW), color);
    this.newline();
  }

  spacer(): void {
    this.newline();
  }

  button(id: string, label: string, on = false): boolean {
    const s = `[${label}]`;
    if (this.cx + s.length > this.innerW + 1) this.newline();
    const x = this.cx;
    const y = this.cy;
    const w = s.length;
    const h = this.hovered(x, y, w, 1);
    if (h && this.clicked) this.active = id;
    const press = this.active === id && this.released && h;
    if (this.released && this.active === id) this.active = '';
    if (on) {
      this.write(x, y, s, h ? C.hot : C.on);
    } else {
      this.write(x, y, s, h ? C.hot : C.accent);
    }
    this.cx += w + 1;
    return press;
  }

  slider(id: string, tag: string, value: number, min: number, max: number, decimals = 0): number {
    this.cx = 1;
    const y = this.cy;
    const label = tag.padEnd(4, ' ').slice(0, 4);
    this.write(1, y, label, C.dim);
    const barX = 6;
    const barW = Math.max(8, this.innerW - 12);
    const valStr = value.toFixed(decimals).padStart(4, ' ');
    this.write(barX + barW + 1, y, valStr, C.text);
    const t = max === min ? 0 : (value - min) / (max - min);
    const fillN = Math.round(Math.max(0, Math.min(1, t)) * (barW - 2));
    this.put(barX, y, '[', C.dim);
    this.put(barX + barW - 1, y, ']', C.dim);
    for (let i = 0; i < barW - 2; i++) {
      this.put(barX + 1 + i, y, i < fillN ? '#' : '.', i < fillN ? C.fill : C.dim);
    }
    const h = this.hovered(barX, y, barW, 1);
    if (h && this.clicked) this.active = id;
    let out = value;
    if (this.active === id && this.down) {
      const u = (this.mx - (barX + 1)) / Math.max(1, barW - 2);
      out = min + Math.max(0, Math.min(1, u)) * (max - min);
    }
    if (this.released && this.active === id) this.active = '';
    this.newline();
    return out;
  }

  collapse(id: string, label: string, open: boolean): boolean {
    this.cx = 1;
    const y = this.cy;
    const s = `${open ? 'v' : '>'} ${label}`;
    const h = this.hovered(1, y, s.length, 1);
    if (h && this.clicked) open = !open;
    this.write(1, y, s, h ? C.hot : C.title);
    this.newline();
    void id;
    return open;
  }

  selectable(id: string, label: string, selected: boolean): boolean {
    const s = selected ? `>${label}` : ` ${label}`;
    const y = this.cy;
    const h = this.hovered(1, y, Math.min(s.length, this.innerW), 1);
    if (h && this.clicked) selected = true;
    this.write(1, y, s.slice(0, this.innerW), selected ? C.hot : h ? C.accent : C.text);
    this.newline();
    void id;
    return selected && h && this.clicked;
  }

  cycle(id: string, label: string, options: string[], index: number): number {
    this.cx = 1;
    const y = this.cy;
    this.write(1, y, label.slice(0, 6).padEnd(6, ' '), C.dim);
    const left = this.hovered(8, y, 3, 1);
    const right = this.hovered(this.innerW - 2, y, 3, 1);
    this.write(8, y, '[<]', left ? C.hot : C.accent);
    const name = (options[index] ?? '').slice(0, this.innerW - 16);
    this.write(12, y, name, C.text);
    this.write(this.innerW - 2, y, '[>]', right ? C.hot : C.accent);
    let i = index;
    if (left && this.clicked) i = (i + options.length - 1) % options.length;
    if (right && this.clicked) i = (i + 1) % options.length;
    this.newline();
    void id;
    return i;
  }

  visible(): TuiCell[] {
    return this.cells.slice(0, this.cols * this.rows);
  }

  pixelW(): number {
    return this.cols * this.cellW;
  }

  pixelH(): number {
    return this.rows * this.cellH;
  }

  private hovered(x: number, y: number, w: number, h: number): boolean {
    return this.mx >= x && this.mx < x + w && this.my >= y && this.my < y + h;
  }

  private fill(x: number, y: number, w: number, h: number, ch: string, color: Rgb): void {
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) this.put(x + c, y + r, ch, color);
  }

  private write(x: number, y: number, s: string, color: Rgb): void {
    for (let i = 0; i < s.length; i++) this.put(x + i, y, s[i]!, color);
  }

  private put(x: number, y: number, ch: string, color: Rgb): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= 80) return;
    this.cells[y * this.cols + x] = { ch, color };
  }
}

/** Glyph ids for a charset, skipping .notdef. */
export function charsetGlyphs(face: { layout: (t: string, d: number[]) => { glyphId: number }[] }, defaults: number[], chars: string): number[] {
  const ids: number[] = [];
  for (const ch of chars) {
    if (ch === ' ') continue;
    const g = face.layout(ch, defaults)[0];
    if (g && g.glyphId > 0) ids.push(g.glyphId);
  }
  return [...new Set(ids)];
}

export function probeBox(face: { layout: (t: string, d: number[]) => { glyphId: number }[] }, defaults: number[]): BoxChars {
  const ok = [...'─│┌┐└┘'].every((ch) => (face.layout(ch, defaults)[0]?.glyphId ?? 0) > 0);
  return ok ? BOX_UNICODE : BOX_ASCII;
}

export const TUI_CHARSET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,;:+-*/=<>[](){}|#@_~'\"%&?! v>" +
  '─│┌┐└┘';
