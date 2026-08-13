import type { AxisInfo } from '../font/fvar';

export type DemoMode = 'anim' | 'pointer' | 'manual';

export interface ChoreographyState {
  mode: DemoMode;
  values: Record<string, number>;
  section: string;
}

const CYCLE = 40; // seconds

/**
 * Studio Dumbar–adjacent kinetic axis driver.
 *
 * The animated values are a pure function of cycle time, so callers can
 * resample them at time offsets (per glyph, per row) to get travelling
 * ripples through the type without any extra state.
 */
export class Choreography {
  mode: DemoMode = 'anim';
  /** Auto-resume the animation after this much idle time in pointer/manual. */
  idleResumeMs = 3500;
  pointerX = 0.5;
  pointerY = 0.5;
  private t0 = performance.now();
  private manual: Record<string, number> = {};
  private lastInteraction = 0;
  /** Snapshot for easing back into the animation after an override. */
  private resumeFrom: Record<string, number> | null = null;
  private resumeT0 = 0;
  private lastValues: Record<string, number> = {};
  private byTag = new Map<string, AxisInfo>();

  constructor(private readonly axes: AxisInfo[]) {
    for (const a of axes) {
      this.manual[a.tag] = a.default;
      this.byTag.set(a.tag, a);
    }
    this.lastValues = { ...this.manual };
  }

  setManual(tag: string, value: number): void {
    this.manual[tag] = value;
    this.mode = 'manual';
    this.lastInteraction = performance.now();
  }

  /** Write a slider value without forcing manual mode (startup sync). */
  manualWrite(tag: string, value: number): void {
    this.manual[tag] = value;
  }

  reset(): void {
    for (const a of this.axes) this.manual[a.tag] = a.default;
    this.t0 = performance.now();
    this.resumeFrom = null;
    this.mode = 'anim';
  }

  setPointer(nx: number, ny: number): void {
    this.pointerX = Math.min(1, Math.max(0, nx));
    this.pointerY = Math.min(1, Math.max(0, ny));
    this.lastInteraction = performance.now();
  }

  /** Animated axis values at cycle time t (seconds). Pure. */
  private animValues(t: number): { values: Record<string, number>; section: string } {
    const values: Record<string, number> = {};
    for (const a of this.axes) values[a.tag] = a.default;
    const set = (tag: string, v: number) => {
      const ax = this.byTag.get(tag);
      if (!ax) return;
      values[tag] = Math.min(ax.max, Math.max(ax.min, v));
    };
    /** Oscillate across the full axis range. */
    const swing = (tag: string, speed: number, phase: number, amount = 0.9) => {
      const ax = this.byTag.get(tag);
      if (!ax) return;
      const mid = (ax.min + ax.max) / 2;
      const span = ((ax.max - ax.min) / 2) * amount;
      set(tag, mid + span * Math.sin(t * speed + phase));
    };
    /** Oscillate gently around the default. */
    const breathe = (tag: string, speed: number, phase: number, amount = 0.8) => {
      const ax = this.byTag.get(tag);
      if (!ax) return;
      const span = Math.min(ax.max - ax.default, ax.default - ax.min) * amount;
      set(tag, ax.default + span * Math.sin(t * speed + phase));
    };

    const cycle = ((t % CYCLE) + CYCLE) % CYCLE;
    let section: string;

    if (cycle < 6) {
      section = 'cuts';
      // Soft-edged beats: quick eases toward alternating extremes.
      const beat = cycle * 2;
      const edge = Math.min(1, (beat % 1) * 4);
      const hi = beat % 2 < 1;
      const u = hi ? edge : 1 - edge;
      set('wght', 100 + u * 900);
      set('wdth', 25 + u * 126);
      set('opsz', 8 + u * 136);
      set('GRAD', -200 + u * 200);
    } else if (cycle < 14) {
      section = 'drift';
      const u = (cycle - 6) / 8;
      const wave = (phase: number) => 0.5 + 0.5 * Math.sin(u * Math.PI * 2 + phase);
      for (let i = 0; i < this.axes.length; i++) {
        const a = this.axes[i]!;
        const w = 0.35 + 0.65 * wave(i * 0.37);
        const mid = a.default;
        const span = Math.min(a.max - mid, mid - a.min) * 0.85;
        values[a.tag] = mid + (w - 0.5) * 2 * span;
      }
    } else if (cycle < 23) {
      section = 'wave';
      // Slow travelling weight/width wave (per-glyph offsets make it ripple).
      swing('wght', 0.9, 0);
      swing('wdth', 0.55, 1.4);
      breathe('slnt', 0.4, 0.6, 1);
      breathe('XTRA', 0.35, 2.1, 0.6);
    } else if (cycle < 33) {
      section = 'breathe';
      // Very slow, calm swell around the default instance.
      breathe('wght', 0.35, 0);
      breathe('opsz', 0.22, 1.1, 1);
      breathe('GRAD', 0.28, 2.4, 0.7);
      breathe('wdth', 0.18, 3.2, 0.5);
    } else {
      section = 'stagger';
      const u = cycle - 33;
      set('wght', 100 + (0.5 + 0.5 * Math.sin(u * 1.7)) * 900);
      set('wdth', 25 + (0.5 + 0.5 * Math.cos(u * 1.1)) * 126);
      set('XTRA', -100 + (0.5 + 0.5 * Math.sin(u * 0.9 + 1)) * 200);
      set('YOPQ', 25 + (0.5 + 0.5 * Math.cos(u * 1.3)) * 110);
      set('slnt', -10 + (0.5 + 0.5 * Math.sin(u * 0.7)) * 10);
    }

    return { values, section };
  }

  /**
   * Animated values sampled `offsetSec` in the past — used for per-glyph /
   * per-row ripple. Falls back to the current frame values while the user is
   * interacting or the resume ease is running.
   */
  valuesAt(now: number, offsetSec: number): Record<string, number> {
    if (this.mode !== 'anim' || this.resumeFrom) return this.lastValues;
    return this.animValues((now - this.t0) / 1000 - offsetSec).values;
  }

  /**
   * Poster gradient vector field: axis values as a smooth spatial function of
   * normalized screen position. Each axis is a plane wave whose direction
   * slowly rotates and whose phase drifts, so bold/wide/slant flow across the
   * composition like a field instead of pulsing uniformly.
   */
  fieldAt(now: number, nx: number, ny: number): Record<string, number> {
    if (this.mode !== 'anim' || this.resumeFrom) return this.lastValues;
    const t = (now - this.t0) / 1000;
    const values: Record<string, number> = {};
    for (const a of this.axes) values[a.tag] = a.default;
    const field = (
      tag: string,
      freq: number,
      angle0: number,
      rotSpeed: number,
      drift: number,
      amount: number,
      aroundDefault = false,
    ) => {
      const ax = this.byTag.get(tag);
      if (!ax) return;
      const th = angle0 + t * rotSpeed;
      const proj = (nx - 0.5) * Math.cos(th) + (ny - 0.5) * Math.sin(th);
      const s = Math.sin(2 * Math.PI * proj * freq + t * drift);
      const mid = aroundDefault ? ax.default : (ax.min + ax.max) / 2;
      const span = aroundDefault
        ? Math.min(ax.max - mid, mid - ax.min) * amount
        : ((ax.max - ax.min) / 2) * amount;
      values[tag] = Math.min(ax.max, Math.max(ax.min, mid + span * s));
    };
    field('wght', 1.15, 0.0, 0.05, 0.4, 0.95);
    field('wdth', 0.85, 1.35, -0.04, 0.3, 0.9);
    field('opsz', 0.65, 2.3, 0.03, 0.24, 0.85);
    field('slnt', 1.3, 0.7, 0.06, 0.45, 0.9);
    field('GRAD', 1.05, 2.9, -0.05, 0.34, 0.6, true);
    return values;
  }

  tick(now = performance.now()): ChoreographyState {
    const values: Record<string, number> = {};
    for (const a of this.axes) values[a.tag] = this.manual[a.tag] ?? a.default;

    // Interaction is a temporary override: after a few idle seconds, ease
    // back into the animation instead of staying parked forever.
    if (this.mode !== 'anim' && now - this.lastInteraction > this.idleResumeMs) {
      this.resumeFrom = { ...values };
      this.resumeT0 = now;
      this.mode = 'anim';
    }

    if (this.mode === 'manual') {
      this.lastValues = values;
      return { mode: this.mode, values, section: 'manual' };
    }

    if (this.mode === 'pointer') {
      const wght = this.byTag.get('wght');
      const wdth = this.byTag.get('wdth');
      if (wght) values.wght = wght.min + this.pointerX * (wght.max - wght.min);
      if (wdth) values.wdth = wdth.min + this.pointerY * (wdth.max - wdth.min);
      const opsz = this.byTag.get('opsz');
      if (opsz) {
        values.opsz =
          opsz.min + (0.5 + 0.5 * Math.sin(this.pointerX * Math.PI)) * (opsz.max - opsz.min);
      }
      this.lastValues = values;
      return { mode: this.mode, values, section: 'pointer' };
    }

    const anim = this.animValues((now - this.t0) / 1000);
    Object.assign(values, anim.values);

    // Ease from the interaction snapshot into the animated values.
    if (this.resumeFrom) {
      const u = (now - this.resumeT0) / 900;
      if (u >= 1) {
        this.resumeFrom = null;
      } else {
        const e = u * u * (3 - 2 * u); // smoothstep
        for (const a of this.axes) {
          const from = this.resumeFrom[a.tag] ?? a.default;
          values[a.tag] = from + (values[a.tag]! - from) * e;
        }
      }
    }

    // Keep manual mirror in sync so sliders reflect animation
    for (const a of this.axes) this.manual[a.tag] = values[a.tag]!;
    this.lastValues = values;
    return { mode: this.mode, values, section: anim.section };
  }
}
