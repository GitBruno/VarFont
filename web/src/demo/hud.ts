export interface HudStats {
  fps: number;
  frameMs: number;
  glyphs: number;
  rebuilds: number;
  samples: number;
  section: string;
  mode: string;
}

export function renderHud(el: HTMLElement, stats: HudStats): void {
  el.innerHTML = `
    <div>${stats.frameMs.toFixed(1)} ms · ${stats.fps.toFixed(0)} fps</div>
    <div>glyphs ${stats.glyphs} · cell rebuilds <b>${stats.rebuilds}</b></div>
    <div>FT/HB samples (session) ${stats.samples}</div>
    <div>mode ${stats.mode} · ${stats.section}</div>
  `;
}

export function renderFontInfo(el: HTMLElement, fontLine: string, fontMeta: string): void {
  el.innerHTML = `
    <div class="fontline"></div>
    <div class="muted"></div>
  `;
  (el.firstElementChild as HTMLElement).textContent = fontLine;
  (el.lastElementChild as HTMLElement).textContent = fontMeta;
}

export function buildAxisSliders(
  container: HTMLElement,
  axes: { tag: string; min: number; max: number; default: number }[],
  onChange: (tag: string, value: number) => void,
): { sync: (values: Record<string, number>) => void } {
  container.innerHTML = '';
  const inputs = new Map<string, { range: HTMLInputElement; val: HTMLElement }>();
  for (const a of axes) {
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('label');
    label.textContent = a.tag;
    const range = document.createElement('input');
    range.type = 'range';
    range.min = String(a.min);
    range.max = String(a.max);
    range.step = '0.1';
    range.value = String(a.default);
    const val = document.createElement('div');
    val.className = 'val';
    val.textContent = a.default.toFixed(0);
    range.addEventListener('input', () => {
      const v = parseFloat(range.value);
      val.textContent = v.toFixed(0);
      onChange(a.tag, v);
    });
    row.append(label, range, val);
    container.append(row);
    inputs.set(a.tag, { range, val });
  }
  return {
    sync(values) {
      for (const [tag, ctl] of inputs) {
        const v = values[tag];
        if (v === undefined) continue;
        if (document.activeElement === ctl.range) continue;
        ctl.range.value = String(v);
        ctl.val.textContent = v.toFixed(0);
      }
    },
  };
}
