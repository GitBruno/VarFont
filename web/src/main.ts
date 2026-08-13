import { loadFontFace, loadFontFaceFromBuffer, type FontFace } from './font/hb';
import { MorphCache } from './morph/cell';
import { MorphRenderer } from './gl/renderer';
import { Choreography } from './demo/choreography';
import { buildAxisSliders, renderFontInfo, renderHud } from './demo/hud';

const MAX_TEXT = 40;
const MAX_DRAWS_PER_FRAME = 170;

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
  const hudEl = document.getElementById('hud');
  const hudStatsEl = document.getElementById('hud-stats');
  const fontInfoEl = document.getElementById('font-info');
  const axesEl = document.getElementById('axes');
  const caretEl = document.getElementById('caret');
  if (!canvas || !hudEl || !hudStatsEl || !fontInfoEl || !axesEl || !caretEl)
    throw new Error('missing DOM');

  const renderer = new MorphRenderer(canvas);
  if (!renderer.ok) {
    showBoot(renderer.error || 'WebGL2 init failed', true);
    return;
  }

  // --- Session state (rebuilt when a new font is loaded) ---
  let face: FontFace;
  let morph: MorphCache;
  let choreo: Choreography;
  let sliders: { sync: (values: Record<string, number>) => void };
  let widestAdv = 1;

  let text = 'VarFont';
  let poster = false;

  const btnAnim = document.getElementById('btn-anim') as HTMLButtonElement;
  const btnPointer = document.getElementById('btn-pointer') as HTMLButtonElement;
  const btnPoster = document.getElementById('btn-poster') as HTMLButtonElement;
  const btnReset = document.getElementById('btn-reset') as HTMLButtonElement;
  const btnFont = document.getElementById('btn-font') as HTMLButtonElement;
  const fontFile = document.getElementById('font-file') as HTMLInputElement;

  const setModeButtons = (mode: string) => {
    btnAnim.classList.toggle('active', mode === 'anim');
    btnPointer.classList.toggle('active', mode === 'pointer');
  };

  /** Widest reachable line advance (design units) across per-axis extremes. */
  const updateFit = () => {
    const defaults = face.designDefaults();
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) {
      widestAdv = face.upem;
      return;
    }
    widestAdv = 1;
    for (const line of lines) {
      const lineAdv = (p: number[]) =>
        face.layout(line, p).reduce((s, g) => s + g.xAdvance, 0);
      let widest = lineAdv(defaults);
      // Greedy widest corner: pick each axis's wider end, then measure the
      // combined position (the animation hits multi-axis extremes at once).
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
  };

  const adoptFace = async (newFace: FontFace) => {
    face = newFace;
    renderer.clearGlyphs();
    morph = new MorphCache(face);
    choreo = new Choreography(face.axes);
    sliders = buildAxisSliders(axesEl, face.axes, (tag, value) => {
      choreo.setManual(tag, value);
      setModeButtons('manual');
    });
    const n = face.names;
    const fontLine = [n.family, n.subfamily].filter(Boolean).join(' ');
    const fontMeta = [
      n.version ? `v${n.version}` : '',
      `${face.axes.length} axes`,
      face.numGlyphs ? `${face.numGlyphs} glyphs` : '',
      `${face.upem} upem`,
    ]
      .filter(Boolean)
      .join(' · ');
    renderFontInfo(fontInfoEl, fontLine, fontMeta);
    updateFit();

    const defaults = face.designDefaults();
    const placed0 = face.layout(text || 'VarFont', defaults);
    await morph.prewarm(
      placed0.map((g) => g.glyphId),
      defaults,
      (done, total) => showBoot(`Building morph cells… ${done}/${total}`),
    );
    // Paint one calm frame at the defaults; the idle auto-resume eases into
    // the animation right after.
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

  // --- Initial font ---
  const fontUrl = `${import.meta.env.BASE_URL}RobotoFlex.ttf`;
  showBoot('Loading Roboto Flex + HarfBuzz…');
  await adoptFace(await loadFontFace(fontUrl, (msg) => showBoot(msg)));

  hideBoot();
  hudEl.hidden = false;
  setModeButtons('manual');

  // --- Controls ---
  btnAnim.addEventListener('click', () => {
    choreo.reset();
    setModeButtons('anim');
  });
  btnPointer.addEventListener('click', () => {
    choreo.mode = 'pointer';
    setModeButtons('pointer');
  });
  btnPoster.addEventListener('click', () => {
    poster = !poster;
    btnPoster.classList.toggle('active', poster);
  });
  btnReset.addEventListener('click', () => {
    text = 'VarFont';
    poster = false;
    btnPoster.classList.remove('active');
    updateFit();
    choreo.reset();
    setModeButtons('anim');
  });
  btnFont.addEventListener('click', () => fontFile.click());
  fontFile.addEventListener('change', async () => {
    const f = fontFile.files?.[0];
    if (f) await loadFontBuffer(await f.arrayBuffer(), f.name);
    fontFile.value = '';
  });

  // Drag-and-drop font loading
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f && /\.(ttf|otf)$/i.test(f.name)) await loadFontBuffer(await f.arrayBuffer(), f.name);
  });

  // Pointer interaction on the canvas
  const onPointer = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    choreo.setPointer((clientX - r.left) / r.width, (clientY - r.top) / r.height);
    if (choreo.mode !== 'pointer') {
      choreo.mode = 'pointer';
      setModeButtons('pointer');
    }
  };
  canvas.addEventListener('pointermove', (e) => onPointer(e.clientX, e.clientY));
  canvas.addEventListener('pointerdown', (e) => onPointer(e.clientX, e.clientY));

  // Live text editing: type anywhere. Enter adds a line.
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

  // --- Frame loop ---
  let last = performance.now();
  let fps = 60;
  let frame = 0;

  interface Prepared {
    glyphId: number;
    cell: ReturnType<MorphCache['ensure']>;
    penX: number;
    adv: number;
  }

  /** Ensure cells at per-glyph ripple offsets and accumulate pen positions. */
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

  const frameLoop = (now: number) => {
    const dt = now - last;
    last = now;
    fps = fps * 0.9 + (1000 / Math.max(dt, 0.01)) * 0.1;
    frame++;
    renderer.adaptQuality(dt);

    const state = choreo.tick(now);
    setModeButtons(state.mode);
    sliders.sync(state.values);
    const baseDesign = face.axes.map((a) => state.values[a.tag] ?? a.default);

    morph.beginFrame();

    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.beginFrame(rect.width, rect.height, dpr);

    let glyphCount = 0;

    if (!poster) {
      // --- Word mode: centered block of lines with a travelling ripple ---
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
          renderer.drawGlyph(g.glyphId, {
            cell: g.cell,
            penX: g.penX,
            penY: 0,
            originX,
            originY,
            scale,
            baseline,
          });
          glyphCount++;
        }
        if (li === lines.length - 1) {
          caretX = originX + textW;
          caretY = originY;
        }
      }

      // Caret at the end of the last line
      caretEl.hidden = false;
      caretEl.style.left = `${caretX + 4}px`;
      caretEl.style.top = `${caretY + baseline - emPx * 0.74}px`;
      caretEl.style.height = `${emPx * 0.9}px`;
    } else {
      // --- Poster mode: overlapping marquee rows filling the screen ---
      caretEl.hidden = true;
      const marqueeText = (text.replace(/\n/g, ' ').trim() || 'VarFont') + ' ';
      const rowCount = Math.max(4, Math.min(7, Math.round(rect.height / 170)));
      const spacing = rect.height / rowCount;
      const emPx = spacing * 1.45; // deliberate vertical overlap
      const scale = emPx / face.upem;
      const grays = [1, 0.38, 0.72, 0.5, 0.85, 0.32, 0.62];

      // Draw dim rows first so bright rows layer on top.
      const order = Array.from({ length: rowCount }, (_, r) => r).sort(
        (a, b) => grays[a % grays.length]! - grays[b % grays.length]!,
      );

      for (const r of order) {
        if (glyphCount >= MAX_DRAWS_PER_FRAME) break;
        // Fixed default-instance advances: rows keep a constant width so the
        // marquee scroll is steady while glyphs morph within their slots.
        const placed = face.layout(marqueeText, face.designDefaults());
        const rowAdv = placed.reduce((s, g) => s + g.xAdvance, 0);
        const rowW = rowAdv * scale;
        if (rowW < 4) continue;
        const speed = (r % 2 === 0 ? 1 : -1) * (12 + r * 7); // CSS px/s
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
            // Gradient vector field: axes depend on the glyph's screen position.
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

    if (frame % 2 === 0) {
      renderHud(hudStatsEl, {
        fps,
        frameMs: dt,
        glyphs: glyphCount,
        rebuilds: morph.getFrameRebuilds(),
        samples: morph.stats.samples,
        section: state.section,
        mode: state.mode + (poster ? ' · poster' : ''),
      });
    }

    requestAnimationFrame(frameLoop);
  };

  requestAnimationFrame(frameLoop);
}

main().catch((err) => {
  console.error(err);
  showBoot(String(err?.stack || err), true);
});
