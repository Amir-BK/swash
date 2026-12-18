/**
 * Chooses between light and dark glass from the brightness of the picture and
 * keeps the light on the glass edge up to date. Writes to the document only
 * when a visible step is reached, so it can be fed several times per second.
 */
import { clamp, lerp, smoothstep } from './dom.ts';
import { css, type Rgb } from './daylight.ts';

export type GlassVariant = 'light' | 'dark';

/**
 * Targets: the right third of the picture averages 0.49 by day (5 % of
 * the time below 0.36) and 0.15 at night. The gap between both limits keeps the glass from flickering.
 */
const TO_DARK = 0.3;
const TO_LIGHT = 0.38;
/** Shortest time between two changes in milliseconds. */
const DWELL = 1200;
/**
 * Shortest time between two writes of the light, in milliseconds. Each write restyles the whole
 * interface (about 1 ms), and a hairline does not need to follow a dragged time of day every frame.
 */
const LIGHT_GAP = 100;

export class Theme {
  variant: GlassVariant = 'light';
  private level: number | null = null;
  private veil = -1;
  private changedAt = -Infinity;
  private angle = NaN;
  private colour = '';
  private held = false;
  private active = false;
  private light: { x: number; y: number; colour: Rgb } | null = null;
  private lightAt = -Infinity;
  private lightTimer = 0;

  constructor(private readonly root: HTMLElement) {
    this.show('light');
    this.setVeil(0.5);
  }

  /** While no glass is on the screen nothing is written to the document. */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (!on) return;
    // Caught up at once and without a fade, since the glass is still invisible.
    this.root.style.transition = 'none';
    this.changedAt = -Infinity;
    if (this.level !== null) this.settle(this.level);
    if (this.light) this.showLight(this.light.x, this.light.y, this.light.colour);
    void getComputedStyle(this.root).color;
    this.root.style.transition = '';
  }

  /** While a slider moves the glass must not change under the hand. */
  hold(on: boolean): void {
    this.held = on;
    if (!on && this.active && this.level !== null) this.settle(this.level);
  }

  /** Mean brightness of the displayed picture, 0..1, gamma encoded as on screen. A guess is taken as it is, measurements are smoothed. */
  setLuminance(value: number, guess = false): void {
    if (!Number.isFinite(value)) return;
    const next = clamp(value, 0, 1);
    this.level = this.level === null || guess ? next : lerp(this.level, next, 0.3);
    if (this.active && !this.held) this.settle(this.level);
  }

  private settle(level: number): void {
    const now = performance.now();
    const wanted: GlassVariant = this.variant === 'light' ? (level < TO_DARK ? 'dark' : 'light') : (level > TO_LIGHT ? 'light' : 'dark');
    if (wanted !== this.variant && now - this.changedAt > DWELL) {
      this.changedAt = now;
      this.show(wanted);
    }
    this.setVeil(level);
  }

  private show(variant: GlassVariant): void {
    this.variant = variant;
    this.root.dataset.glass = variant;
  }

  /** Light glass needs more body over a dark picture, dark glass over a bright one. */
  private setVeil(level: number): void {
    const veil = this.variant === 'light' ? lerp(0.66, 0.54, smoothstep(0.34, 0.6, level)) : lerp(0.44, 0.66, smoothstep(0.12, 0.42, level));
    if (Math.abs(veil - this.veil) < 0.015) return;
    this.veil = veil;
    this.root.style.setProperty('--sw-veil-strength', veil.toFixed(3));
  }

  /** Direction towards the light on the screen: x to the right, y up. */
  setLight(x: number, y: number, colour: Rgb): void {
    this.light = { x, y, colour };
    if (!this.active || this.lightTimer) return;
    const wait = this.lightAt + LIGHT_GAP - performance.now();
    if (wait <= 0) this.flushLight();
    else this.lightTimer = window.setTimeout(() => { this.lightTimer = 0; if (this.active) this.flushLight(); }, wait);
  }

  private flushLight(): void {
    if (!this.light) return;
    this.lightAt = performance.now();
    this.showLight(this.light.x, this.light.y, this.light.colour);
  }

  private showLight(x: number, y: number, colour: Rgb): void {
    const angle = Math.round((Math.atan2(x, y) * 180) / Math.PI);
    if (Number.isFinite(angle) && (Number.isNaN(this.angle) || Math.abs(((angle - this.angle + 540) % 360) - 180) >= 3)) {
      this.angle = angle;
      this.root.style.setProperty('--sw-light-angle', `${angle}deg`);
    }
    const text = css(colour);
    if (text !== this.colour) {
      this.colour = text;
      this.root.style.setProperty('--sw-light', text);
    }
  }
}
