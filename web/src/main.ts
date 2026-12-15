import { loadFontFace, loadFontFaceFromBuffer, type FontFace } from './font/hb';
import { MorphCache } from './morph/cell';
import {
  MorphRenderer,
  type DirectGlyphDraw,
  type GlyphDraw,
  type HandleHit,
} from './gl/renderer';

type BackendMode = 'gpu' | 'cpu';
type SceneMode = 'wave' | 'stress' | 'xray';

const PRIMARY_AXES = ['wght', 'wdth', 'opsz', 'GRAD', 'slnt'];

const WAVE_LINES_DESKTOP = [
  'Axis drags become GPU uniforms — zero curve rebuilds.',
  'Sphinx of black quartz, judge my vow. 0123456789',
  'Hamburgefonstiv · Exact-area analytic coverage',
];

const WAVE_LINES_MOBILE = [
  'Axis drags → GPU uniforms.',
  'Zero curve rebuilds per frame.',
  'Sphinx of black quartz · 012345',
];

const STRESS_CORPUS = (
  'VarFont morphs variable typography directly on the GPU — axis drags become shader uniforms with zero curve rebuilds and zero per-frame uploads. ' +
  'Sphinx of black quartz, judge my vow. Pack my box with five dozen liquor jugs. ' +
  'Hamburgefonstiv & The quick brown fox jumps over a lazy dog. ' +
  'Exact-area analytic coverage evaluates quadratic Bezier outlines at arbitrary resolution with live variable kerning and full justification. ' +
  'ABCDEFGHIJKLM NOPQRSTUVWXYZ 0123456789 abcdefghijklm nopqrstuvwxyz — ' +
  'Knot-lattice delta textures encode every master and interior avar knot once; weight, width, optical size, grade, and slant animate freely across the screen. '
).trim().split(/\s+/);

interface AxisSliderRef {
  tag: string;
  index: number;
  min: number;
  max: number;
  def: number;
  row: HTMLElement;
  range: HTMLInputElement;
  val: HTMLElement;
}

interface SparkSample {
  ms: number;
  mode: BackendMode;
}

interface KernTerm {
  axis: number;
  neg: number;
  pos: number;
}

interface KernCross {
  axis1: number;
  sign1: 1 | -1;
  axis2: number;
  sign2: 1 | -1;
  delta: number;
}

interface PlacedItem {
  glyphId: number;
  isSpace: boolean;
  defAdv: number;
  kern0: number;
  kernTerms: KernTerm[];
  kernCross: KernCross[];
}

function showError(msg: string): void {
  const el = document.getElementById('err')!;
  el.hidden = false;
  el.textContent = msg;
}

async function main(): Promise<void> {
  const canvas = document.getElementById('gl') as HTMLCanvasElement;
  const sparkCanvas = document.getElementById('spark') as HTMLCanvasElement;
  const sparkCtx = sparkCanvas.getContext('2d')!;

  const btnGpu = document.getElementById('mode-gpu') as HTMLButtonElement;
  const btnCpu = document.getElementById('mode-cpu') as HTMLButtonElement;
  const btnWave = document.getElementById('scene-wave') as HTMLButtonElement;
  const btnStress = document.getElementById('scene-stress') as HTMLButtonElement;
  const btnXray = document.getElementById('scene-xray') as HTMLButtonElement;
  const btnPlay = document.getElementById('btn-play') as HTMLButtonElement;
  const btnLcd = document.getElementById('btn-lcd') as HTMLButtonElement;
  const btnDrawer = document.getElementById('btn-drawer') as HTMLButtonElement;
  const btnCloseSheet = document.getElementById('btn-close-sheet') as HTMLButtonElement;
  const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
  const btnLoad = document.getElementById('btn-load') as HTMLButtonElement;
  const btnMoreAxes = document.getElementById('btn-more-axes') as HTMLButtonElement;
  const drawer = document.getElementById('drawer') as HTMLElement;
  const specimenInput = document.getElementById('specimen-input') as HTMLInputElement;
  const fontFile = document.getElementById('font-file') as HTMLInputElement;
  const fontNameEl = document.getElementById('font-name') as HTMLElement;
  const fontMetaEl = document.getElementById('font-meta') as HTMLElement;
  const axesPrimaryEl = document.getElementById('axes-primary') as HTMLElement;
  const axesExtraEl = document.getElementById('axes-extra') as HTMLElement;
  const xrayNote = document.getElementById('xray-note') as HTMLElement;
  const dropOverlay = document.getElementById('drop-overlay') as HTMLElement;

  const mFps = document.getElementById('m-fps') as HTMLElement;
  const mMs = document.getElementById('m-ms') as HTMLElement;
  const mGpu = document.getElementById('m-gpu') as HTMLElement;
  const mCpu = document.getElementById('m-cpu') as HTMLElement;
  const mUp = document.getElementById('m-up') as HTMLElement;
  const mGlyphs = document.getElementById('m-glyphs') as HTMLElement;

  const renderer = new MorphRenderer(canvas);
  if (!renderer.ok) {
    showError(renderer.error || 'WebGL2 initialization failed.');
    return;
  }

  let face!: FontFace;
  let morph!: MorphCache;
  let defaults: number[] = [];
  let manualDesign: number[] = [];
  const pinnedAxes = new Set<number>();
  let axisIndexByTag = new Map<string, number>();
  let sliders: AxisSliderRef[] = [];

  let backend: BackendMode = 'gpu';
  let scene: SceneMode = 'wave';
  let playing = true;
  let heroText = 'VarFont';
  let extraAxesOpen = false;
  let animClock = 0;

  // Shaped line cache (string -> PlacedItem[] with variable GPOS kerning terms),
  // built once per unique string and cleared only when the font changes.
  const lineCache = new Map<string, PlacedItem[]>();
  let stressCacheKey = '';
  let stressCachedLines: PlacedItem[][] = [];
  let stressCachedEm = 28;
  let stressCachedTargetW = 800;
  let stressCachedRowStep = 38;
  // Last X-Ray frame draws for interactive control-point picking/dragging.
  let xrayDraws: { glyphId: number; draw: GlyphDraw }[] = [];
  let activeDrag: { hit: HandleHit; scale: number; lastX: number; lastY: number } | null = null;

  // Rolling sparkline buffer
  const SPARK_N = 66;
  const sparkBuf: SparkSample[] = [];
  let smoothWorkMs = 0;
  let smoothFrameMs = 16.6;
  let lastHudUpdate = 0;

  const lookupString = (str: string): PlacedItem[] => {
    const cached = lineCache.get(str);
    if (cached) return cached;

    const base = face.layout(str, defaults);
    const out: PlacedItem[] = base.map((g) => ({
      glyphId: g.glyphId,
      isSpace: str.charCodeAt(g.cluster) === 32,
      defAdv: g.rawAdvance || face.upem * 0.45,
      kern0: g.kern,
      kernTerms: [],
      kernCross: [],
    }));

    // Capture variable GPOS kerning deltas once per axis at min/max extremes
    // plus wght×wdth quadrant cross-terms so multi-axis kerning never overshoots.
    const probe = [...defaults];
    const axisNeg: Array<number[] | null> = new Array(face.axes.length).fill(null);
    const axisPos: Array<number[] | null> = new Array(face.axes.length).fill(null);
    for (let a = 0; a < face.axes.length; a++) {
      const ax = face.axes[a]!;
      let negKerns: number[] | null = null;
      let posKerns: number[] | null = null;
      if (ax.min < ax.default - 1e-4) {
        probe[a] = ax.min;
        const laid = face.layout(str, probe);
        if (laid.length === out.length) negKerns = laid.map((g) => g.kern);
      }
      if (ax.max > ax.default + 1e-4) {
        probe[a] = ax.max;
        const laid = face.layout(str, probe);
        if (laid.length === out.length) posKerns = laid.map((g) => g.kern);
      }
      probe[a] = ax.default;
      axisNeg[a] = negKerns;
      axisPos[a] = posKerns;
      for (let i = 0; i < out.length; i++) {
        const it = out[i]!;
        const dNeg = negKerns ? negKerns[i]! - it.kern0 : 0;
        const dPos = posKerns ? posKerns[i]! - it.kern0 : 0;
        if (Math.abs(dNeg) > 0.5 || Math.abs(dPos) > 0.5) {
          it.kernTerms.push({ axis: a, neg: dNeg, pos: dPos });
        }
      }
    }

    // Add wght × wdth corner coupling (4 quadrants) so simultaneous bold+wide
    // or thin+condensed pairs match HarfBuzz exactly instead of double-adding deltas.
    const iWght = axisIndexByTag.get('wght');
    const iWdth = axisIndexByTag.get('wdth');
    if (iWght !== undefined && iWdth !== undefined) {
      const ax1 = face.axes[iWght]!;
      const ax2 = face.axes[iWdth]!;
      const signs: Array<1 | -1> = [-1, 1];
      for (const s1 of signs) {
        const v1 = s1 < 0 ? ax1.min : ax1.max;
        if (Math.abs(v1 - ax1.default) < 1e-4) continue;
        const k1Arr = s1 < 0 ? axisNeg[iWght] : axisPos[iWght];
        for (const s2 of signs) {
          const v2 = s2 < 0 ? ax2.min : ax2.max;
          if (Math.abs(v2 - ax2.default) < 1e-4) continue;
          const k2Arr = s2 < 0 ? axisNeg[iWdth] : axisPos[iWdth];
          probe[iWght] = v1;
          probe[iWdth] = v2;
          const corner = face.layout(str, probe);
          probe[iWght] = ax1.default;
          probe[iWdth] = ax2.default;
          if (corner.length !== out.length) continue;
          for (let i = 0; i < out.length; i++) {
            const it = out[i]!;
            const k1 = k1Arr ? k1Arr[i]! : it.kern0;
            const k2 = k2Arr ? k2Arr[i]! : it.kern0;
            const predicted = k1 + k2 - it.kern0;
            const residual = corner[i]!.kern - predicted;
            if (Math.abs(residual) > 0.5) {
              it.kernCross.push({ axis1: iWght, sign1: s1, axis2: iWdth, sign2: s2, delta: residual });
            }
          }
        }
      }
    }

    // Cap cache size if user types many transient specimen strings.
    if (lineCache.size > 128) lineCache.clear();
    lineCache.set(str, out);
    return out;
  };

  const buildSliders = (): void => {
    axesPrimaryEl.innerHTML = '';
    axesExtraEl.innerHTML = '';
    sliders = [];

    const makeRow = (axIndex: number, container: HTMLElement) => {
      const a = face.axes[axIndex]!;
      const row = document.createElement('div');
      row.className = 'axis-row';
      const label = document.createElement('label');
      label.textContent = a.tag;
      const range = document.createElement('input');
      range.type = 'range';
      range.min = String(a.min);
      range.max = String(a.max);
      range.step = String((a.max - a.min) > 20 ? 1 : 0.1);
      range.value = String(a.default);
      const val = document.createElement('span');
      val.className = 'val';
      val.textContent = a.default.toFixed(Math.abs(a.max - a.min) <= 20 ? 1 : 0);

      range.addEventListener('input', () => {
        const v = parseFloat(range.value);
        manualDesign[axIndex] = v;
        pinnedAxes.add(axIndex);
        row.classList.add('pinned');
        label.title = 'Click to release back to animation';
        val.textContent = v.toFixed(Math.abs(a.max - a.min) <= 20 ? 1 : 0);
      });

      label.addEventListener('click', () => {
        if (!pinnedAxes.has(axIndex)) return;
        pinnedAxes.delete(axIndex);
        manualDesign[axIndex] = a.default;
        row.classList.remove('pinned');
        label.title = '';
        range.value = String(a.default);
        val.textContent = a.default.toFixed(Math.abs(a.max - a.min) <= 20 ? 1 : 0);
      });

      row.append(label, range, val);
      container.append(row);
      sliders.push({ tag: a.tag, index: axIndex, min: a.min, max: a.max, def: a.default, row, range, val });
    };

    const used = new Set<number>();
    for (const tag of PRIMARY_AXES) {
      const idx = axisIndexByTag.get(tag);
      if (idx !== undefined) {
        makeRow(idx, axesPrimaryEl);
        used.add(idx);
      }
    }
    let extraCount = 0;
    for (let i = 0; i < face.axes.length; i++) {
      if (used.has(i)) continue;
      if (used.size < 5) {
        makeRow(i, axesPrimaryEl);
        used.add(i);
      } else {
        makeRow(i, axesExtraEl);
        extraCount++;
      }
    }
    btnMoreAxes.hidden = extraCount === 0;
    btnMoreAxes.textContent = extraAxesOpen
      ? `Hide extra axes (${extraCount})`
      : `Show all ${face.axes.length} axes (+${extraCount})`;
    axesExtraEl.hidden = !extraAxesOpen;
  };

  const adoptFace = (newFace: FontFace): void => {
    face = newFace;
    morph = new MorphCache(face);
    renderer.clearGlyphs();
    lineCache.clear();
    stressCacheKey = '';
    defaults = face.designDefaults();
    manualDesign = [...defaults];
    pinnedAxes.clear();
    axisIndexByTag = new Map();
    for (let i = 0; i < face.axes.length; i++) {
      axisIndexByTag.set(face.axes[i]!.tag, i);
    }
    const name = [face.names.family, face.names.subfamily].filter(Boolean).join(' ') || 'Custom Font';
    fontNameEl.textContent = name;
    fontMetaEl.textContent = `${face.axes.length} axes · ${face.upem} upem · ${face.numGlyphs} glyphs`;
    buildSliders();

    // Pre-warm the hero word synchronously (~35 ms) so frame 1 always paints
    // the complete headline cleanly while subtitle lines finish in 2-3 frames.
    for (const it of lookupString(heroText)) {
      if (it.glyphId !== 0 && !it.isSpace) {
        morph.ensure(it.glyphId, defaults);
      }
    }
  };

  const syncButtons = (): void => {
    btnGpu.classList.toggle('active', backend === 'gpu');
    btnGpu.classList.toggle('gpu', backend === 'gpu');
    btnCpu.classList.toggle('active', backend === 'cpu');
    btnCpu.classList.toggle('cpu', backend === 'cpu');

    btnWave.classList.toggle('active', scene === 'wave');
    btnStress.classList.toggle('active', scene === 'stress');
    btnXray.classList.toggle('active', scene === 'xray');

    btnPlay.textContent = playing ? 'Pause' : 'Play';
    btnPlay.classList.toggle('on', playing);
    btnLcd.classList.toggle('on', renderer.lcd);
    xrayNote.hidden = scene !== 'xray';
    canvas.classList.toggle('xray', scene === 'xray');
    renderer.wire = scene === 'xray';
  };

  // Evaluate wave axis coordinates for a given time `t` and spatial `phase`.
  // Any axis adjusted manually stays pinned to its slider value while all
  // other axes continue animating live.
  const evalAxes = (t: number, phase: number, out: number[], gentleWdth = false): void => {
    for (let i = 0; i < defaults.length; i++) out[i] = defaults[i]!;

    const waveAxis = (tag: string, speed: number, phaseScale: number, amp = 0.88, bias = 0) => {
      const idx = axisIndexByTag.get(tag);
      if (idx === undefined || pinnedAxes.has(idx)) return;
      const a = face.axes[idx]!;
      const mid = (a.min + a.max) * 0.5 + bias * (a.max - a.min);
      const half = (a.max - a.min) * 0.5 * amp;
      const v = mid + half * Math.sin(t * speed - phase * phaseScale);
      out[idx] = Math.min(a.max, Math.max(a.min, v));
    };

    waveAxis('wght', 1.05, 0.42, 0.90);
    waveAxis('wdth', 0.72, 0.30, gentleWdth ? 0.30 : 0.72);
    // Keep opsz in phase across the line (phaseScale = 0) so adjacent
    // lowercase glyphs share a uniform x-height instead of bobbing vertically.
    waveAxis('opsz', 0.48, 0.0, 0.85);
    waveAxis('GRAD', 0.92, 0.36, 0.85);
    waveAxis('slnt', 0.65, 0.28, gentleWdth ? 0.50 : 0.80);

    // For custom fonts without standard axis tags, animate the first 3 axes gently.
    if (
      !axisIndexByTag.has('wght') &&
      !axisIndexByTag.has('wdth') &&
      !axisIndexByTag.has('opsz')
    ) {
      const count = Math.min(3, face.axes.length);
      for (let i = 0; i < count; i++) {
        if (pinnedAxes.has(i)) continue;
        const a = face.axes[i]!;
        const mid = (a.min + a.max) * 0.5;
        const half = (a.max - a.min) * 0.45;
        out[i] = mid + half * Math.sin(t * (0.85 + i * 0.25) - phase * 0.35);
      }
    }

    // Apply all manually pinned slider overrides live on top of the wave.
    for (const idx of pinnedAxes) {
      out[idx] = manualDesign[idx]!;
    }
  };

  const drawSparkline = (): void => {
    const w = sparkCanvas.width;
    const h = sparkCanvas.height;
    sparkCtx.clearRect(0, 0, w, h);

    let peakMs = 8;
    for (let i = 0; i < sparkBuf.length; i++) {
      if (sparkBuf[i]!.ms > peakMs) peakMs = sparkBuf[i]!.ms;
    }
    const maxScaleMs = peakMs * 1.25;
    if (16.6 < maxScaleMs) {
      const y60 = h - (16.6 / maxScaleMs) * (h - 4) - 2;
      sparkCtx.strokeStyle = 'rgba(255,255,255,0.14)';
      sparkCtx.lineWidth = 1;
      sparkCtx.beginPath();
      sparkCtx.moveTo(0, y60);
      sparkCtx.lineTo(w, y60);
      sparkCtx.stroke();
    }

    const barW = w / SPARK_N;
    for (let i = 0; i < sparkBuf.length; i++) {
      const s = sparkBuf[i]!;
      const norm = Math.min(1, s.ms / maxScaleMs);
      const bh = Math.max(2, norm * (h - 4));
      sparkCtx.fillStyle = s.mode === 'gpu' ? '#4ade80' : '#f87171';
      sparkCtx.fillRect(i * barW, h - bh - 1, Math.max(1, barW - 0.5), bh);
    }
  };

  // UI listeners
  btnGpu.addEventListener('click', () => {
    backend = 'gpu';
    syncButtons();
  });
  btnCpu.addEventListener('click', () => {
    backend = 'cpu';
    syncButtons();
  });
  btnWave.addEventListener('click', () => {
    scene = 'wave';
    syncButtons();
  });
  btnStress.addEventListener('click', () => {
    scene = 'stress';
    syncButtons();
  });
  btnXray.addEventListener('click', () => {
    scene = 'xray';
    syncButtons();
  });
  btnPlay.addEventListener('click', () => {
    playing = !playing;
    syncButtons();
  });
  btnLcd.addEventListener('click', () => {
    renderer.lcd = !renderer.lcd;
    syncButtons();
  });
  btnDrawer.addEventListener('click', () => {
    const closed = drawer.classList.toggle('closed');
    btnDrawer.classList.toggle('on', !closed);
  });
  btnCloseSheet.addEventListener('click', () => {
    drawer.classList.add('closed');
    btnDrawer.classList.remove('on');
  });
  btnMoreAxes.addEventListener('click', () => {
    extraAxesOpen = !extraAxesOpen;
    axesExtraEl.hidden = !extraAxesOpen;
    const extraCount = axesExtraEl.childElementCount;
    btnMoreAxes.textContent = extraAxesOpen
      ? `Hide extra axes (${extraCount})`
      : `Show all ${face.axes.length} axes (+${extraCount})`;
  });
  btnReset.addEventListener('click', () => {
    manualDesign = [...defaults];
    pinnedAxes.clear();
    playing = true;
    renderer.revertEdits();
    for (const s of sliders) {
      s.row.classList.remove('pinned');
      s.range.value = String(s.def);
      s.val.textContent = s.def.toFixed(Math.abs(s.max - s.min) <= 20 ? 1 : 0);
    }
    syncButtons();
  });
  specimenInput.addEventListener('input', () => {
    heroText = specimenInput.value || 'VarFont';
  });
  btnLoad.addEventListener('click', () => fontFile.click());
  fontFile.addEventListener('change', async () => {
    const f = fontFile.files?.[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const loaded = await loadFontFaceFromBuffer(buf);
      adoptFace(loaded);
    } catch (e) {
      showError(`Failed to load ${f.name}: ${e instanceof Error ? e.message : e}`);
    }
    fontFile.value = '';
  });

  // Drag-and-drop variable .ttf/.otf anywhere on window
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const loaded = await loadFontFaceFromBuffer(buf);
      adoptFace(loaded);
    } catch (err) {
      showError(`Failed to load ${f.name}: ${err instanceof Error ? err.message : err}`);
    }
  });

  // X-Ray interactive control-point hover + direct GPU delta-buffer drag
  const canvasCoords = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  };
  canvas.addEventListener('pointerdown', (ev) => {
    if (scene !== 'xray' || backend !== 'gpu') return;
    const p = canvasCoords(ev);
    for (const item of xrayDraws) {
      const hit = renderer.pickHandle(item.glyphId, item.draw, p.x, p.y, 18);
      if (hit) {
        activeDrag = { hit, scale: item.draw.scale, lastX: p.x, lastY: p.y };
        renderer.hot = hit;
        canvas.setPointerCapture(ev.pointerId);
        return;
      }
    }
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (scene !== 'xray' || backend !== 'gpu') {
      renderer.hot = null;
      return;
    }
    const p = canvasCoords(ev);
    if (activeDrag) {
      const dx = (p.x - activeDrag.lastX) / activeDrag.scale;
      const dy = -(p.y - activeDrag.lastY) / activeDrag.scale;
      renderer.nudgeHandle(activeDrag.hit, dx, dy);
      activeDrag.lastX = p.x;
      activeDrag.lastY = p.y;
      return;
    }
    let found: HandleHit | null = null;
    for (const item of xrayDraws) {
      found = renderer.pickHandle(item.glyphId, item.draw, p.x, p.y, 18);
      if (found) break;
    }
    renderer.hot = found;
  });
  const endDrag = () => {
    activeDrag = null;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // Boot the compact 382 KB RobotoFlex-demo.ttf (all 13 variable axes intact)
  try {
    const loaded = await loadFontFace(`${import.meta.env.BASE_URL}RobotoFlex-demo.ttf`);
    adoptFace(loaded);
  } catch (err) {
    showError(`Could not load RobotoFlex-demo.ttf:\n${err instanceof Error ? err.message : err}`);
    return;
  }

  syncButtons();

  // Helper to draw a line of text centered at (centerX, originY) at emPx.
  // When `justifyW` > 0, full-justifies the line to exact width `justifyW` px
  // (keeping intra-word variable kerning intact and distributing slack across
  // word spaces, falling back to micro-tracking on spaceless lines).
  const scratchDesign: number[] = [];
  const drawLine = (
    items: PlacedItem[],
    centerX: number,
    originY: number,
    emPx: number,
    timeSec: number,
    phaseOffset: number,
    phaseStep: number,
    color: [number, number, number],
    alpha: number,
    recordXray: boolean,
    counters: { cpuExtracts: number; cellBuildsThisFrame: number; maxCellBuilds: number },
    gentleWdth = false,
    justifyW = 0,
  ): void => {
    const scale = emPx / face.upem;
    const baseline = emPx * 0.8;
    const advances: number[] = new Array(items.length);
    const cellsOrCurves: Array<ReturnType<MorphCache['ensure']> | ReturnType<FontFace['sampleOutline']>['curves'] | null> =
      new Array(items.length);
    // Snapshot each character's own blend vector because MorphCache shares one
    // MorphCell per unique glyphId (mutating cell.frac on repeat letters).
    const fracs: Array<Float32Array | null> = new Array(items.length);

    let totalAdv = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (it.glyphId === 0 || it.isSpace) {
        advances[i] = it.defAdv;
        cellsOrCurves[i] = null;
        fracs[i] = null;
        continue;
      }
      evalAxes(timeSec, phaseOffset + i * phaseStep, scratchDesign, gentleWdth);
      if (backend === 'gpu') {
        const cached = morph.cells.get(it.glyphId);
        if (!cached) {
          if (counters.cellBuildsThisFrame >= counters.maxCellBuilds) {
            // Progressive warm-up: skip building more cells this frame so first paint never stalls.
            advances[i] = it.defAdv;
            cellsOrCurves[i] = null;
            fracs[i] = null;
            continue;
          }
          counters.cellBuildsThisFrame++;
        }
        const beforeSamples = morph.stats.samples;
        const cell = morph.ensure(it.glyphId, scratchDesign);
        counters.cpuExtracts += morph.stats.samples - beforeSamples;
        const adv = morph.advance(cell);
        advances[i] = adv;
        cellsOrCurves[i] = cell;
        fracs[i] = new Float32Array(cell.frac);
      } else {
        // Honest CPU baseline: re-instance outline in HarfBuzz WASM on every glyph every frame.
        const blend = morph.currentBlend(scratchDesign);
        const sampled = face.sampleOutline(it.glyphId, blend);
        counters.cpuExtracts++;
        advances[i] = sampled.advance;
        cellsOrCurves[i] = sampled.curves;
        fracs[i] = new Float32Array(blend);
      }
    }

    // Apply variable OpenType GPOS kerning using the pair-midpoint blend vector.
    for (let i = 0; i < items.length; i++) {
      let adv = advances[i]!;
      const it = items[i]!;
      let k = it.kern0;
      if (it.kernTerms.length > 0 || it.kernCross.length > 0) {
        const f0 = fracs[i];
        const f1 = i + 1 < items.length ? fracs[i + 1] : null;
        if (f0 || f1) {
          for (const term of it.kernTerms) {
            const b =
              f0 && f1
                ? 0.5 * (f0[term.axis]! + f1[term.axis]!)
                : (f0 ?? f1)![term.axis]!;
            k += b < 0 ? -b * term.neg : b * term.pos;
          }
          for (const cross of it.kernCross) {
            const b1 =
              f0 && f1
                ? 0.5 * (f0[cross.axis1]! + f1[cross.axis1]!)
                : (f0 ?? f1)![cross.axis1]!;
            const b2 =
              f0 && f1
                ? 0.5 * (f0[cross.axis2]! + f1[cross.axis2]!)
                : (f0 ?? f1)![cross.axis2]!;
            const w1 = cross.sign1 > 0 ? Math.max(b1, 0) : Math.max(-b1, 0);
            const w2 = cross.sign2 > 0 ? Math.max(b2, 0) : Math.max(-b2, 0);
            k += w1 * w2 * cross.delta;
          }
        }
      }
      adv += k;
      advances[i] = adv;
      totalAdv += adv;
    }

    // Typographic full justification: preserve exact intra-word kerning, flex word
    // spaces first, and fall back to even micro-tracking on spaceless lines.
    if (justifyW > 0 && items.length > 1) {
      const targetAdv = justifyW / scale;
      let slack = targetAdv - totalAdv;
      let spaceCount = 0;
      for (let i = 1; i < items.length - 1; i++) {
        if (items[i]!.isSpace) spaceCount++;
      }
      if (spaceCount > 0) {
        const minSpace = face.upem * 0.2;
        const maxExtra = face.upem * 0.85;
        const perSpace = Math.min(maxExtra, slack / spaceCount);
        let used = 0;
        for (let i = 1; i < items.length - 1; i++) {
          if (!items[i]!.isSpace) continue;
          const next = Math.max(minSpace, advances[i]! + perSpace);
          used += next - advances[i]!;
          advances[i] = next;
        }
        totalAdv += used;
        slack -= used;
      }
      if (Math.abs(slack) > 0.5) {
        const rawGap = slack / (items.length - 1);
        const maxTrack = face.upem * 0.22;
        const perGap = Math.max(-face.upem * 0.08, Math.min(maxTrack, rawGap));
        let used = 0;
        for (let i = 0; i < items.length - 1; i++) {
          advances[i] = advances[i]! + perGap;
          used += perGap;
        }
        totalAdv += used;
      }
    }

    const lineW = totalAdv * scale;
    const originX = centerX - lineW * 0.5;
    let penX = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const payload = cellsOrCurves[i];
      if (payload) {
        if (backend === 'gpu') {
          const cell = payload as ReturnType<MorphCache['ensure']>;
          const f = fracs[i];
          if (f) cell.frac.set(f);
          const draw: GlyphDraw = {
            cell,
            penX,
            penY: 0,
            originX,
            originY,
            scale,
            baseline,
            color,
            alpha,
          };
          renderer.drawGlyph(it.glyphId, draw);
          if (recordXray) xrayDraws.push({ glyphId: it.glyphId, draw });
        } else {
          const draw: DirectGlyphDraw = {
            penX,
            penY: 0,
            originX,
            originY,
            scale,
            baseline,
            color,
            alpha,
          };
          renderer.drawCpuCurves(payload as ReturnType<FontFace['sampleOutline']>['curves'], draw);
        }
      }
      penX += advances[i]!;
    }
  };

  let lastTs = performance.now();

  const frame = (now: number): void => {
    const dtMs = Math.min(100, Math.max(0.5, now - lastTs));
    lastTs = now;
    if (playing) animClock += dtMs * 0.001;

    const workStart = performance.now();
    const cssW = window.innerWidth;
    const cssH = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    renderer.beginFrame(cssW, cssH, dpr);
    xrayDraws = [];

    const isPhone = cssW < 680;
    const sheetOpen = !drawer.classList.contains('closed');
    const topPad = isPhone ? 104 : 74;
    const botPad = isPhone && sheetOpen ? Math.min(cssH * 0.46, 360) : 74;
    const usableH = Math.max(120, cssH - topPad - botPad);
    const centerX = cssW * 0.5;
    const maxLinePx = Math.max(200, cssW - (isPhone ? 24 : 56));
    const counters = { cpuExtracts: 0, cellBuildsThisFrame: 0, maxCellBuilds: 16 };

    if (scene === 'wave') {
      const heroItems = lookupString(heroText);
      const heroRefAdv = heroItems.reduce((s, it) => s + it.defAdv, 0) || face.upem;
      const heroMaxByW = (maxLinePx / (heroRefAdv * 1.28)) * face.upem;
      const heroEm = Math.max(36, Math.min(heroMaxByW, cssW * 0.16, usableH * 0.36, 172));

      const waveLines = isPhone ? WAVE_LINES_MOBILE : WAVE_LINES_DESKTOP;
      const longestSubAdv = Math.max(
        ...waveLines.map((l) => lookupString(l).reduce((s, it) => s + it.defAdv, 0)),
        face.upem,
      );
      const subMaxByW = (maxLinePx / (longestSubAdv * 1.12)) * face.upem;
      const subEm = Math.max(12.5, Math.min(subMaxByW, isPhone ? 18 : 28));
      const blockH = heroEm * 1.18 + waveLines.length * subEm * 1.55;
      let y = topPad + Math.max(0, (usableH - blockH) * 0.46);

      drawLine(
        heroItems,
        centerX,
        y,
        heroEm,
        animClock,
        0,
        0.55,
        [0.92, 0.925, 0.935],
        1.0,
        false,
        counters,
      );
      y += heroEm * 1.22;

      for (let r = 0; r < waveLines.length; r++) {
        const lineItems = lookupString(waveLines[r]!);
        const shade = r === 0 ? 0.74 : r === 1 ? 0.56 : 0.42;
        const col: [number, number, number] = [shade, shade + 0.005, shade + 0.01];
        drawLine(
          lineItems,
          centerX,
          y,
          subEm,
          animClock,
          1.4 + r * 1.15,
          0.18,
          col,
          1.0,
          false,
          counters,
          true,
        );
        y += subEm * 1.55;
      }
    } else if (scene === 'stress') {
      // Book-proportioned full-justified variable-font page with generous editorial margins.
      const targetW = isPhone
        ? Math.max(220, cssW - 44)
        : Math.max(320, Math.min(cssW * 0.66, 840, cssW - 128));
      const bookH = usableH * 0.84;
      const emPx = Math.max(18, Math.min(32, Math.round(Math.sqrt(targetW * bookH) * 0.036)));
      const rowStep = Math.round(emPx * 1.44);
      const rowCount = Math.max(6, Math.min(18, Math.floor(bookH / rowStep)));
      const cacheKey = `${Math.round(targetW / 12)}x${rowCount}@${emPx}`;

      if (cacheKey !== stressCacheKey) {
        // Measure word widths once at default axes (1 HarfBuzz call per word, no cache churn).
        const scale = emPx / face.upem;
        const spaceW = (face.layout(' ', defaults)[0]?.xAdvance ?? face.upem * 0.28) * scale;
        const wordWidths = STRESS_CORPUS.map((w) => {
          const laid = face.layout(w, defaults);
          let adv = 0;
          for (const g of laid) adv += g.xAdvance;
          return adv * scale;
        });
        const fillBudget = targetW * 0.91;
        const built: PlacedItem[][] = [];
        let wi = 0;
        for (let r = 0; r < rowCount; r++) {
          let line = '';
          let wPx = 0;
          while (true) {
            const idx = wi % STRESS_CORPUS.length;
            const word = STRESS_CORPUS[idx]!;
            const ww = wordWidths[idx]!;
            const nextW = line ? wPx + spaceW + ww : ww;
            if (line && nextW > fillBudget) break;
            line = line ? `${line} ${word}` : word;
            wPx = nextW;
            wi++;
            if (wPx >= fillBudget * 0.86) break;
          }
          built.push(lookupString(line));
        }
        stressCacheKey = cacheKey;
        stressCachedLines = built;
        stressCachedEm = emPx;
        stressCachedTargetW = targetW;
        stressCachedRowStep = rowStep;
      }

      const rows = stressCachedLines.length;
      const totalH = rows * stressCachedRowStep;
      let y = topPad + Math.max(0, (usableH - totalH) * 0.5);

      for (let r = 0; r < rows; r++) {
        const tRow = rows > 1 ? r / (rows - 1) : 0.5;
        const depth = 0.56 + 0.34 * Math.sin(tRow * Math.PI);
        drawLine(
          stressCachedLines[r]!,
          centerX,
          y,
          stressCachedEm,
          animClock,
          r * 0.65,
          0.19,
          [depth, depth + 0.005, depth + 0.01],
          1.0,
          false,
          counters,
          true,
          stressCachedTargetW,
        );
        y += stressCachedRowStep;
      }
    } else {
      // X-Ray Hull mode: 1–3 giant editable glyphs rendered via bezier.frag.glsl
      const sampleStr = (heroText.trim() || 'Var').slice(0, isPhone ? 2 : 3);
      const items = lookupString(sampleStr);
      const refAdv = items.reduce((s, it) => s + it.defAdv, 0) || face.upem;
      const emByW = (maxLinePx / (refAdv * 1.2)) * face.upem;
      const emPx = Math.min(emByW, usableH * 0.78, 360);
      const y = topPad + Math.max(0, (usableH - emPx) * 0.45);
      drawLine(
        items,
        centerX,
        y,
        emPx,
        animClock,
        0,
        0.75,
        [0.95, 0.97, 1.0],
        1.0,
        true,
        counters,
      );
    }

    renderer.endFrame();
    const workMs = performance.now() - workStart;
    smoothWorkMs = smoothWorkMs === 0 ? workMs : smoothWorkMs * 0.85 + workMs * 0.15;
    smoothFrameMs = smoothFrameMs * 0.9 + dtMs * 0.1;

    sparkBuf.push({ ms: workMs, mode: backend });
    if (sparkBuf.length > SPARK_N) sparkBuf.shift();

    // Update HUD & sliders at ~12 Hz to keep DOM cost near zero.
    if (now - lastHudUpdate > 80) {
      lastHudUpdate = now;
      const fps = Math.min(240, Math.round(1000 / Math.max(1, smoothFrameMs)));
      mFps.textContent = String(fps);
      mMs.textContent = `${smoothWorkMs.toFixed(1)} ms`;
      if (renderer.gpuMs !== null) {
        mGpu.textContent = `${renderer.gpuMs.toFixed(2)} ms`;
        mGpu.title = `Hardware WebGL2 GPU time (EXT_disjoint_timer_query_webgl2) · ${renderer.frameReconPasses} recon passes`;
      } else {
        mGpu.textContent = `${renderer.frameReconPasses} pass`;
        mGpu.title = 'GPU recon shader passes/frame (browser disabled EXT_disjoint_timer_query_webgl2)';
      }
      mGpu.className = `v ${backend === 'gpu' ? 'good' : ''}`;
      mCpu.textContent = String(counters.cpuExtracts);
      mCpu.className = `v ${counters.cpuExtracts === 0 ? 'good' : 'warn'}`;
      mUp.textContent = String(renderer.frameUploads);
      mUp.className = `v ${renderer.frameUploads === 0 ? 'good' : 'warn'}`;
      mGlyphs.textContent = String(renderer.frameDraws);
      drawSparkline();

      // Sync unpinned sliders gently when animating so the user sees live axis coordinates.
      if (playing && !drawer.classList.contains('closed')) {
        evalAxes(animClock, 0, scratchDesign);
        for (const s of sliders) {
          if (pinnedAxes.has(s.index) || document.activeElement === s.range) continue;
          const v = scratchDesign[s.index] ?? s.def;
          s.range.value = String(v);
          s.val.textContent = v.toFixed(Math.abs(s.max - s.min) <= 20 ? 1 : 0);
        }
      }
    }

    requestAnimationFrame(frame);
  };

  requestAnimationFrame(frame);
}

main().catch((err) => {
  showError(err instanceof Error ? err.stack || err.message : String(err));
});
