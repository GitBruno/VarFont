import { loadFontFace, loadFontFaceFromBuffer, type FontFace } from './font/hb';
import { MorphCache } from './morph/cell';
import { MorphRenderer, type GlyphDraw, type HandleHit, type WireSolo } from './gl/renderer';
import { Choreography } from './demo/choreography';
import {
  C,
  ImTui,
  TUI_CHARSET,
  charsetGlyphs,
  probeBox,
  type BoxChars,
} from './demo/tui';

const MAX_TEXT = 40;
const MAX_DRAWS_PER_FRAME = 170;
/** GPU cache ids for the TUI face so they never collide with the wordmark font. */
const TUI_GID = 1 << 20;

type Dock = 'tl' | 'tr' | 'bl' | 'br' | 'free';

const AXIS_GROUPS: { id: string; label: string; tags: string[] }[] = [
  { id: 'style', label: 'Style', tags: ['opsz', 'wght', 'wdth', 'slnt', 'GRAD'] },
  { id: 'stroke', label: 'Stroke', tags: ['XOPQ', 'YOPQ', 'XTRA'] },
  { id: 'vert', label: 'Vertical', tags: ['YTUC', 'YTLC', 'YTAS', 'YTDE', 'YTFI'] },
];

function groupAxes<T extends { tag: string }>(axes: T[]): { id: string; label: string; axes: T[] }[] {
  const used = new Set<string>();
  const out: { id: string; label: string; axes: T[] }[] = [];
  for (const g of AXIS_GROUPS) {
    const hit = axes.filter((a) => g.tags.includes(a.tag));
    if (hit.length === 0) continue;
    for (const a of hit) used.add(a.tag);
    out.push({ id: g.id, label: g.label, axes: hit });
  }
  const rest = axes.filter((a) => !used.has(a.tag));
  if (rest.length) out.push({ id: 'other', label: 'Other', axes: rest });
  return out;
}

function dockOrigin(
  dock: Dock,
  vw: number,
  vh: number,
  w: number,
  h: number,
  margin: number,
): { x: number; y: number } {
  const right = vw - w - margin;
  const bottom = vh - h - margin;
  if (dock === 'tr') return { x: right, y: margin };
  if (dock === 'bl') return { x: margin, y: bottom };
  if (dock === 'br') return { x: right, y: bottom };
  return { x: margin, y: margin };
}

function snapDock(x: number, y: number, w: number, h: number, vw: number, vh: number, margin: number): Dock | null {
  const thresh = 56;
  const left = x < margin + thresh;
  const right = x + w > vw - margin - thresh;
  const top = y < margin + thresh;
  const bot = y + h > vh - margin - thresh;
  if (top && left) return 'tl';
  if (top && right) return 'tr';
  if (bot && left) return 'bl';
  if (bot && right) return 'br';
  return null;
}

function showBoot(msg: string, isError = false): void {
  const boot = document.getElementById('boot');
  if (!boot) return;
  boot.hidden = false;
  boot.textContent = msg;
  boot.classList.toggle('error', isError);
}

function hideBoot(): void {
  document.getElementById('boot')!.hidden = true;
}

async function main(): Promise<void> {
  const canvas = document.getElementById('gl') as HTMLCanvasElement | null;
  const caretEl = document.getElementById('caret');
  const fontFile = document.getElementById('font-file') as HTMLInputElement | null;
  if (!canvas || !caretEl || !fontFile) throw new Error('missing DOM');

  const renderer = new MorphRenderer(canvas);
  if (!renderer.ok) {
    showBoot(renderer.error || 'WebGL2 init failed', true);
    return;
  }

  let face: FontFace;
  let morph: MorphCache;
  let tuiFace: FontFace;
  let tuiMorph: MorphCache;
  let choreo: Choreography;
  let widestAdv = 1;
  let box: BoxChars;
  let fontLine = '';
  let fontMeta = '';
  const gidOf = new Map<string, number>();
  const charOf = new Map<number, string>();

  let text = 'VarFont';
  let poster = false;
  let fontOpen = true;
  let masterIndex = 0;
  let dock: Dock = 'tl';
  let panelX = 10;
  let panelY = 10;
  let lastPanelW = 0;
  let lastPanelH = 0;
  let winDrag: { dx: number; dy: number } | null = null;
  let hoverDock: Dock | null = null;
  const axisOpen: Record<string, boolean> = { style: true, stroke: false, vert: false, other: true };
  const tui = new ImTui();
  let masters: { label: string; solo: WireSolo; edit: boolean }[] = [
    { label: 'Live preview', solo: { kind: 'live' }, edit: false },
  ];
  let mastersOpen = true;

  const selectMaster = (i: number) => {
    masterIndex = Math.max(0, Math.min(i, masters.length - 1));
    renderer.solo = masters[masterIndex]!.solo;
    renderer.hot = null;
  };

  const rebuildMasters = () => {
    masters = [
      { label: 'Live preview', solo: { kind: 'live' }, edit: false },
      { label: 'Default', solo: { kind: 'base' }, edit: true },
    ];
    for (let i = 0; i < face.axes.length; i++) {
      const a = face.axes[i]!;
      if (a.min < a.default - 1e-6) masters.push({ label: `${a.tag} -`, solo: { kind: 'term', axis: i, sign: -1 }, edit: true });
      if (a.max > a.default + 1e-6) masters.push({ label: `${a.tag} +`, solo: { kind: 'term', axis: i, sign: 1 }, edit: true });
    }
    selectMaster(1);
  };

  const cacheTuiGids = () => {
    gidOf.clear();
    const defaults = tuiFace.designDefaults();
    for (const ch of TUI_CHARSET) {
      if (ch === ' ') continue;
      const g = tuiFace.layout(ch, defaults)[0];
      if (g && g.glyphId > 0) gidOf.set(ch, g.glyphId);
    }
  };

  const cacheWordmarkChars = () => {
    charOf.clear();
    const defaults = face.designDefaults();
    for (const ch of TUI_CHARSET + text) {
      if (ch === ' ' || ch === '\n') continue;
      const g = face.layout(ch, defaults)[0];
      if (g && g.glyphId > 0 && !charOf.has(g.glyphId)) charOf.set(g.glyphId, ch);
    }
  };

  const updateFit = () => {
    const defaults = face.designDefaults();
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      widestAdv = face.upem;
      return;
    }
    widestAdv = 1;
    for (const line of lines) {
      const lineAdv = (p: number[]) => face.layout(line, p).reduce((s, g) => s + g.xAdvance, 0);
      let widest = lineAdv(defaults);
      const greedy = [...defaults];
      for (let i = 0; i < face.axes.length; i++) {
        const pMin = [...defaults];
        pMin[i] = face.axes[i]!.min;
        const pMax = [...defaults];
        pMax[i] = face.axes[i]!.max;
        const aMin = lineAdv(pMin);
        const aMax = lineAdv(pMax);
        widest = Math.max(widest, aMin, aMax);
        greedy[i] = aMax >= aMin ? face.axes[i]!.max : face.axes[i]!.min;
      }
      widest = Math.max(widest, lineAdv(greedy));
      widestAdv = Math.max(widestAdv, widest);
    }
    cacheWordmarkChars();
  };

  const adoptFace = async (newFace: FontFace) => {
    face = newFace;
    renderer.clearGlyphs((id) => id >= TUI_GID && id < 0x200000);
    morph = new MorphCache(face);
    choreo = new Choreography(face.axes);
    rebuildMasters();
    const n = face.names;
    fontLine = [n.family, n.subfamily].filter(Boolean).join(' ') || 'untitled';
    fontMeta = [
      n.version ? `v${n.version}` : '',
      `${face.axes.length} axes`,
      face.numGlyphs ? `${face.numGlyphs} glyphs` : '',
      `${face.upem} upem`,
    ]
      .filter(Boolean)
      .join(' · ');
    updateFit();

    const defaults = face.designDefaults();
    const placed0 = face.layout(text || 'VarFont', defaults);
    await morph.prewarm(
      placed0.map((g) => g.glyphId),
      defaults,
      (done, total) => showBoot(`Building morph cells… ${done}/${total}`),
    );
    choreo.mode = 'manual';
    for (const a of face.axes) choreo.manualWrite(a.tag, a.default);
  };

  const loadFontBuffer = async (buf: ArrayBuffer, label: string) => {
    try {
      showBoot(`Loading ${label}…`);
      const newFace = await loadFontFaceFromBuffer(buf, (msg) => showBoot(msg));
      await adoptFace(newFace);
      hideBoot();
    } catch (err) {
      showBoot(`Could not load ${label}: ${err instanceof Error ? err.message : err}`, true);
      window.setTimeout(hideBoot, 3000);
    }
  };

  showBoot('Loading JetBrains Mono + HarfBuzz…');
  tuiFace = await loadFontFace(`${import.meta.env.BASE_URL}JetBrainsMono.ttf`, (msg) => showBoot(msg));
  tuiMorph = new MorphCache(tuiFace);
  {
    const tuiDef = tuiFace.designDefaults();
    box = probeBox(tuiFace, tuiDef);
    cacheTuiGids();
    await tuiMorph.prewarm(
      charsetGlyphs(tuiFace, tuiDef, TUI_CHARSET),
      tuiDef,
      (done, total) => showBoot(`Building TUI cells… ${done}/${total}`),
    );
  }

  showBoot('Loading Roboto Flex + HarfBuzz…');
  await adoptFace(await loadFontFace(`${import.meta.env.BASE_URL}RobotoFlex.ttf`, (msg) => showBoot(msg)));
  hideBoot();

  fontFile.addEventListener('change', async () => {
    const f = fontFile.files?.[0];
    if (f) await loadFontBuffer(await f.arrayBuffer(), f.name);
    fontFile.value = '';
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f && /\.(ttf|otf)$/i.test(f.name)) await loadFontBuffer(await f.arrayBuffer(), f.name);
  });

  let drawn: { glyphId: number; draw: GlyphDraw }[] = [];
  let drag: { hit: HandleHit; x: number; y: number; scale: number } | null = null;
  let ptrDown = false;
  let ptrClicked = false;
  let ptrReleased = false;
  let ptrX = 0;
  let ptrY = 0;

  const cssPos = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const pickAt = (cssX: number, cssY: number) => {
    for (let i = drawn.length - 1; i >= 0; i--) {
      const g = drawn[i]!;
      const hit = renderer.pickHandle(g.glyphId, g.draw, cssX, cssY);
      if (hit) return { hit, scale: g.draw.scale };
    }
    return null;
  };
  const onPointerField = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    choreo.setPointer((clientX - r.left) / r.width, (clientY - r.top) / r.height);
    if (choreo.mode !== 'pointer') choreo.mode = 'pointer';
  };

  canvas.addEventListener('pointerdown', (e) => {
    const p = cssPos(e);
    ptrX = p.x;
    ptrY = p.y;
    ptrDown = true;
    ptrClicked = true;
    if (tui.titleContains(p.x, p.y)) {
      winDrag = { dx: p.x - tui.originX, dy: p.y - tui.originY };
      dock = 'free';
      hoverDock = null;
      canvas.style.cursor = 'grabbing';
      canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (tui.contains(p.x, p.y)) {
      canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (renderer.wire && !poster && masters[masterIndex]?.edit) {
      const hit = pickAt(p.x, p.y);
      if (hit) {
        drag = { hit: hit.hit, x: e.clientX, y: e.clientY, scale: hit.scale };
        renderer.hot = hit.hit;
        canvas.style.cursor = 'grabbing';
        canvas.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
    }
    onPointerField(e.clientX, e.clientY);
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = cssPos(e);
    ptrX = p.x;
    ptrY = p.y;
    if (winDrag) {
      const r = canvas.getBoundingClientRect();
      const w = lastPanelW || 200;
      const h = lastPanelH || 200;
      panelX = Math.min(Math.max(0, p.x - winDrag.dx), Math.max(0, r.width - w));
      panelY = Math.min(Math.max(0, p.y - winDrag.dy), Math.max(0, r.height - h));
      hoverDock = snapDock(panelX, panelY, w, h, r.width, r.height, 10);
      canvas.style.cursor = 'grabbing';
      e.preventDefault();
      return;
    }
    if (drag) {
      renderer.nudgeHandle(drag.hit, (e.clientX - drag.x) / drag.scale, -(e.clientY - drag.y) / drag.scale);
      drag.x = e.clientX;
      drag.y = e.clientY;
      e.preventDefault();
      return;
    }
    if (tui.titleContains(p.x, p.y)) {
      canvas.style.cursor = 'grab';
      return;
    }
    if (tui.contains(p.x, p.y) || (ptrDown && tui.activeId)) {
      canvas.style.cursor = 'pointer';
      return;
    }
    if (renderer.wire && !poster && masters[masterIndex]?.edit) {
      const hit = pickAt(p.x, p.y);
      renderer.hot = hit?.hit ?? null;
      canvas.style.cursor = hit ? 'grab' : 'crosshair';
      return;
    }
    onPointerField(e.clientX, e.clientY);
  });
  canvas.addEventListener('pointerup', () => {
    if (winDrag) {
      const r = canvas.getBoundingClientRect();
      const w = lastPanelW || 200;
      const h = lastPanelH || 200;
      const snap = hoverDock ?? snapDock(panelX, panelY, w, h, r.width, r.height, 10);
      if (snap) {
        dock = snap;
        const o = dockOrigin(snap, r.width, r.height, w, h, 10);
        panelX = o.x;
        panelY = o.y;
      } else {
        dock = 'free';
      }
      winDrag = null;
      hoverDock = null;
    }
    drag = null;
    ptrDown = false;
    ptrReleased = true;
  });

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const active = document.activeElement;
    const inControl = active instanceof HTMLInputElement || active instanceof HTMLButtonElement;
    if (e.key === 'Backspace') {
      if (inControl) return;
      text = text.slice(0, -1);
      updateFit();
      e.preventDefault();
    } else if (e.key === 'Enter') {
      if (inControl) return;
      if (text.length < MAX_TEXT && text.split('\n').length < 4) {
        text += '\n';
        updateFit();
      }
      e.preventDefault();
    } else if (e.key.length === 1) {
      if (inControl && active instanceof HTMLElement) active.blur();
      if (text.length < MAX_TEXT) {
        text += e.key;
        updateFit();
      }
      if (e.key === ' ') e.preventDefault();
    }
  });

  let last = performance.now();
  let fps = 60;
  let frame = 0;

  interface Prepared {
    glyphId: number;
    cell: ReturnType<MorphCache['ensure']>;
    penX: number;
    adv: number;
  }

  const prepareLine = (
    now: number,
    lineText: string,
    baseDesign: number[],
    offsetBase: number,
    offsetStep: number,
  ): { glyphs: Prepared[]; totalAdv: number } => {
    const placed = face.layout(lineText, baseDesign);
    const glyphs: Prepared[] = [];
    let pen = 0;
    for (let i = 0; i < placed.length; i++) {
      const g = placed[i]!;
      if (g.glyphId === 0) {
        pen += g.xAdvance;
        continue;
      }
      const values = choreo.valuesAt(now, offsetBase + i * offsetStep);
      const design = face.axes.map((a) => values[a.tag] ?? a.default);
      const cell = morph.ensure(g.glyphId, design);
      const adv = cell.base.segs.length > 0 ? morph.advance(cell) : g.xAdvance;
      glyphs.push({ glyphId: g.glyphId, cell, penX: pen, adv });
      pen += adv;
    }
    return { glyphs, totalAdv: pen };
  };

  const drawEditor = (
    axisValues: Record<string, number>,
    stats: {
    fps: number;
    frameMs: number;
    glyphs: number;
    rebuilds: number;
    samples: number;
    section: string;
    mode: string;
  }): number => {
    const defaults = tuiFace.designDefaults();
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    // Floor so a fractional viewport cannot flip the grid a pixel every frame.
    const cellH = Math.max(13, Math.min(18, Math.floor(rect.height / 48)));
    const mAdv = tuiFace.layout('M', defaults)[0]?.xAdvance ?? tuiFace.upem * 0.6;
    const scale = (cellH * 0.82) / tuiFace.upem;
    const cellW = Math.max(7, Math.ceil(mAdv * scale - 1e-6));
    const cols = Math.min(40, Math.max(32, Math.floor((rect.width * 0.34) / cellW)));
    const margin = Math.floor(10 * dpr) / dpr;
    const pw = lastPanelW || cols * cellW;
    const ph = lastPanelH || 200;
    let originX: number;
    let originY: number;
    if (winDrag) {
      originX = panelX;
      originY = panelY;
    } else if (dock !== 'free') {
      const o = dockOrigin(dock, rect.width, rect.height, pw, ph, margin);
      originX = o.x;
      originY = o.y;
      panelX = o.x;
      panelY = o.y;
    } else {
      originX = panelX;
      originY = panelY;
    }
    originX = Math.floor(Math.max(0, Math.min(originX, rect.width - 40)) * dpr) / dpr;
    originY = Math.floor(Math.max(0, Math.min(originY, rect.height - 40)) * dpr) / dpr;

    if (winDrag) tui.setPointer(-1, -1, false, false, false);
    else tui.setPointer(ptrX, ptrY, ptrDown, ptrClicked, ptrReleased);
    tui.badge = hoverDock ?? (dock !== 'free' ? dock : '');
    tui.begin(originX, originY, cellW, cellH, cols, box);

    tui.text(`${stats.frameMs.toFixed(1)} ms  ${stats.fps.toFixed(0)} fps`, C.dim);
    tui.text(`glyphs ${stats.glyphs}  rebuilds ${stats.rebuilds}`, stats.rebuilds === 0 ? C.good : C.hot);
    tui.text(`samples ${stats.samples}`, C.dim);
    tui.text(`${stats.mode}  ${stats.section}`, C.dim);
    tui.spacer();

    if (tui.button('anim', 'Anim', choreo.mode === 'anim')) choreo.reset();
    if (tui.button('ptr', 'Pointer', choreo.mode === 'pointer')) choreo.mode = 'pointer';
    if (tui.button('poster', 'Poster', poster)) {
      poster = !poster;
      if (poster) renderer.wire = false;
    }
    if (tui.button('wire', 'Wire', renderer.wire)) {
      renderer.wire = !renderer.wire;
      if (renderer.wire) {
        poster = false;
        if (!masters[masterIndex]?.edit) selectMaster(masters.findIndex((m) => m.solo.kind === 'base'));
        mastersOpen = true;
      }
    }
    if (tui.button('subpx', 'Subpx', renderer.lcd)) renderer.lcd = !renderer.lcd;
    tui.newline();
    if (tui.button('reset', 'Reset')) {
      text = 'VarFont';
      poster = false;
      renderer.wire = false;
      renderer.sharpen = 0.85;
      renderer.revertEdits();
      renderer.hot = null;
      updateFit();
      choreo.reset();
    }

    if (renderer.wire) {
      tui.spacer();
      mastersOpen = tui.collapse('masters', 'Masters', mastersOpen);
      if (mastersOpen) {
        for (let i = 0; i < masters.length; i++) {
          const m = masters[i]!;
          if (tui.selectable(`mst-${i}`, m.label, i === masterIndex)) selectMaster(i);
        }
      }
      const cur = masters[masterIndex];
      const hit = renderer.hot;
      if (!cur?.edit) {
        tui.text('pick a master to sculpt', C.dim);
      } else if (hit) {
        const kind = hit.pt === 1 ? 'off-curve' : 'on-curve';
        const ch = charOf.get(hit.glyphId) ?? `g${hit.glyphId}`;
        tui.text(`${cur.label}  ${ch}  ${kind}`, C.hot);
      } else {
        tui.text(`editing ${cur.label}  grab a point`, C.dim);
      }
    }

    tui.spacer();
    fontOpen = tui.collapse('font', 'Font', fontOpen);
    if (fontOpen) {
      tui.text(fontLine, C.text);
      tui.text(fontMeta, C.dim);
      for (const g of groupAxes(face.axes)) {
        axisOpen[g.id] = tui.collapse(`axg-${g.id}`, g.label, axisOpen[g.id] ?? g.id === 'style');
        if (!axisOpen[g.id]) continue;
        for (const a of g.axes) {
          const cur = axisValues[a.tag] ?? a.default;
          const v = tui.slider(`ax-${a.tag}`, a.tag, cur, a.min, a.max);
          if (v !== cur) choreo.setManual(a.tag, v);
        }
      }
      renderer.sharpen = tui.slider('sharp', 'shrp', renderer.sharpen, 0, 2, 2);
      if (tui.button('load', 'Load font')) fontFile.click();
    }

    tui.spacer();
    tui.text('type to edit  drop .ttf', C.dim);
    if (tui.button('repo', 'repo')) window.open('https://github.com/GitBruno/VarFont', '_blank');
    if (tui.button('paper', 'paper'))
      window.open('https://github.com/GitBruno/VarFont/blob/master/paper/paper.md', '_blank');
    tui.newline();

    tui.finish('VarFont');
    lastPanelW = tui.pixelW();
    lastPanelH = tui.pixelH();

    if (winDrag && hoverDock) {
      const ghost = dockOrigin(hoverDock, rect.width, rect.height, lastPanelW, lastPanelH, margin);
      renderer.fillRect(ghost.x - 4, ghost.y - 4, lastPanelW + 8, lastPanelH + 8, [0.25, 0.55, 0.85], 0.22);
    }
    renderer.fillRect(tui.originX - 4, tui.originY - 4, lastPanelW + 8, lastPanelH + 8, [0.03, 0.03, 0.035], 0.86);

    const baseline = cellH * 0.78;
    let n = 0;
    const grid = tui.visible();
    for (let i = 0; i < grid.length; i++) {
      const cell = grid[i]!;
      if (cell.ch === ' ') continue;
      const gid = gidOf.get(cell.ch);
      if (!gid) continue;
      const col = i % tui.cols;
      const row = (i / tui.cols) | 0;
      const mc = tuiMorph.ensure(gid, defaults);
      if (mc.base.segs.length === 0) continue;
      renderer.drawGlyph(TUI_GID + gid, {
        cell: mc,
        penX: 0,
        penY: 0,
        originX: tui.originX + col * tui.cellW,
        originY: tui.originY + row * tui.cellH,
        scale,
        baseline,
        color: cell.color,
        filled: true,
      });
      n++;
    }
    ptrClicked = false;
    ptrReleased = false;
    return n;
  };

  const frameLoop = (now: number) => {
    const dt = now - last;
    last = now;
    fps = fps * 0.9 + (1000 / Math.max(dt, 0.01)) * 0.1;
    frame++;
    renderer.adaptQuality(dt);

    const state = choreo.tick(now);
    const baseDesign = face.axes.map((a) => state.values[a.tag] ?? a.default);

    morph.beginFrame();

    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    renderer.beginFrame(rect.width, rect.height, dpr);

    let glyphCount = 0;
    drawn = [];

    if (!poster) {
      const lines = text.split('\n');
      const leading = 1.06;
      const emPx = Math.min(
        rect.height * 0.4,
        (rect.width * 0.92) / (widestAdv / face.upem),
        (rect.height * 0.72) / (lines.length * leading),
      );
      const scale = emPx / face.upem;
      const blockH = lines.length * leading * emPx;
      const blockTop = (rect.height - blockH) * 0.44;
      const baseline = emPx * 0.8;
      let caretX = rect.width * 0.5;
      let caretY = blockTop;

      for (let li = 0; li < lines.length; li++) {
        const line = prepareLine(now, lines[li]!, baseDesign, li * 0.22, 0.09);
        const textW = line.totalAdv * scale;
        const originX = (rect.width - textW) * 0.5;
        const originY = blockTop + li * leading * emPx;

        for (const g of line.glyphs) {
          if (g.cell.base.segs.length === 0) continue;
          const draw = {
            cell: g.cell,
            penX: g.penX,
            penY: 0,
            originX,
            originY,
            scale,
            baseline,
          };
          renderer.drawGlyph(g.glyphId, draw);
          drawn.push({ glyphId: g.glyphId, draw });
          glyphCount++;
        }
        if (li === lines.length - 1) {
          caretX = originX + textW;
          caretY = originY;
        }
      }

      caretEl.hidden = renderer.wire;
      caretEl.style.left = `${caretX + 4}px`;
      caretEl.style.top = `${caretY + baseline - emPx * 0.74}px`;
      caretEl.style.height = `${emPx * 0.9}px`;
    } else {
      caretEl.hidden = true;
      const marqueeText = (text.replace(/\n/g, ' ').trim() || 'VarFont') + ' ';
      const rowCount = Math.max(4, Math.min(7, Math.round(rect.height / 170)));
      const spacing = rect.height / rowCount;
      const emPx = spacing * 1.45;
      const scale = emPx / face.upem;
      const grays = [1, 0.38, 0.72, 0.5, 0.85, 0.32, 0.62];
      const order = Array.from({ length: rowCount }, (_, r) => r).sort(
        (a, b) => grays[a % grays.length]! - grays[b % grays.length]!,
      );

      for (const r of order) {
        if (glyphCount >= MAX_DRAWS_PER_FRAME) break;
        const placed = face.layout(marqueeText, face.designDefaults());
        const rowAdv = placed.reduce((s, g) => s + g.xAdvance, 0);
        const rowW = rowAdv * scale;
        if (rowW < 4) continue;
        const speed = (r % 2 === 0 ? 1 : -1) * (12 + r * 7);
        const shift = ((((now / 1000) * speed) % rowW) + rowW) % rowW;
        const baseline = spacing * (r + 0.92);
        const ny = (baseline - emPx * 0.35) / rect.height;
        const gray = grays[r % grays.length]!;
        const color: [number, number, number] = [gray, gray, gray];

        for (let x0 = -shift; x0 < rect.width; x0 += rowW) {
          for (const g of placed) {
            if (glyphCount >= MAX_DRAWS_PER_FRAME) break;
            if (g.glyphId === 0) continue;
            const gx = x0 + g.x * scale;
            if (gx > rect.width || gx + g.xAdvance * scale < 0) continue;
            const nx = (gx + g.xAdvance * scale * 0.5) / rect.width;
            const values = choreo.fieldAt(now, nx, ny);
            const design = face.axes.map((a) => values[a.tag] ?? a.default);
            const cell = morph.ensure(g.glyphId, design);
            if (cell.base.segs.length === 0) continue;
            renderer.drawGlyph(g.glyphId, {
              cell,
              penX: g.x,
              penY: 0,
              originX: x0,
              originY: 0,
              scale,
              baseline,
              color,
            });
            glyphCount++;
          }
        }
      }
    }

    glyphCount += drawEditor(state.values, {
      fps,
      frameMs: dt,
      glyphs: glyphCount,
      rebuilds: morph.getFrameRebuilds(),
      samples: morph.stats.samples,
      section: state.section,
      mode:
        state.mode +
        (poster ? ' poster' : '') +
        (renderer.wire ? ' wire' : '') +
        (renderer.lcd ? (renderer.lcdDraws > 0 ? ' lcd' : ' gray') : ''),
    });

    requestAnimationFrame(frameLoop);
  };

  requestAnimationFrame(frameLoop);
}

main().catch((err) => {
  console.error(err);
  showBoot(String(err?.stack || err), true);
});
