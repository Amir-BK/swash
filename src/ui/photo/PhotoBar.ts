/**
 * The camera bar of the photo mode: a slim pane at the bottom that reads like the top display of a
 * camera, 35 mm · 4 m · f/2.8 · 1/250 s · ISO 100 · ±0 · 5600 K, with the time on the left and the shutter
 * on the right. Each value is a dial: drag it, turn the wheel over it or use the arrow keys. Style and format
 * fold away above it. The mouse stays free all the time, as in the photo modes of PC games: the bar is always in
 * reach, the right button held looks around. A legend in the corner names the keys. The PhotoMode in src/app/photo
 * does the work.
 */
import { ASPECTS, KELVIN, type AspectId, type PhotoKey } from '../../app/photo/camera.ts';
import type { DialKey, PhotoMode } from '../../app/photo/PhotoMode.ts';
import { h, setAttribute, setText } from '../dom.ts';
import { icon } from '../icons.ts';
import { usualDevice } from '../inputs.ts';
import { keyCaps, loadKeyboardLayout } from '../keys.ts';
import { Tooltip } from '../tooltip.ts';
import type { UiContext } from '../types.ts';
import { PHOTO } from './strings.ts';

const ICON = {
  play: '<path d="M8.6 6.4v11.2c0 .6.6.9 1.1.6l8.4-5.6c.4-.3.4-.9 0-1.2L9.7 5.8c-.5-.3-1.1 0-1.1.6z"/>',
  pause: '<path d="M9.2 6.6v10.8M14.8 6.6v10.8"/>',
  frame: '<path d="M6.8 6.9v10.2c0 .5.5.8.9.5l7-5.1c.3-.3.3-.7 0-1l-7-5.1c-.4-.3-.9 0-.9.5z"/><path d="M17.6 6.6v10.8"/>',
};
/** Pixels of drag per stop. */
const DRAG = 14;

interface Dial { key: DialKey; element: HTMLButtonElement; value: HTMLElement; unit: HTMLElement; extra: HTMLElement; label: () => string }

export class PhotoBar {
  readonly element: HTMLElement;
  /** The key caps in the top left corner; null without a mouse. */
  readonly legend: HTMLElement | null;
  private readonly tooltip: Tooltip;
  private readonly dials: Dial[] = [];
  private readonly timeButton: HTMLButtonElement;
  private readonly rateButton: HTMLButtonElement;
  private readonly moreButton: HTMLButtonElement;
  private readonly shutter: HTMLButtonElement;
  private readonly details: HTMLElement;
  private readonly status: HTMLElement;
  private readonly mark: HTMLElement;
  private readonly refresh: (() => void)[] = [];
  private statusTimer = 0;

  constructor(private readonly context: UiContext, private readonly mode: PhotoMode, private readonly shoot: () => Promise<void>) {
    const { signal } = context;
    const say = (text: { de: string; en: string }): string => context.text(text);
    this.tooltip = new Tooltip(signal);
    const button = (name: string, label: () => string, act: () => void, key?: string): HTMLButtonElement => {
      const b = h('button', { class: `sw-camera__button sw-camera__button--${name}`, type: 'button', 'aria-label': label() });
      b.addEventListener('click', act, { signal });
      this.tooltip.attach(b, label, key ? () => key : undefined);
      return b;
    };

    const leave = button('leave', () => say(PHOTO.leave), () => mode.leave(), 'Esc · P');
    leave.append(icon('close'));
    this.timeButton = button('time', () => say(mode.running ? PHOTO.pause : PHOTO.play), () => mode.toggleTime(), '␣');
    this.rateButton = button('rate', () => say(PHOTO.slower), () => mode.slower(), ',');
    const frame = button('frame', () => say(PHOTO.frame), () => mode.step(), '.');
    frame.append(icon(ICON.frame));
    this.moreButton = button('more', () => say(PHOTO.more), () => this.fold(), undefined);
    this.moreButton.append(icon('tune'));
    this.moreButton.setAttribute('aria-expanded', 'false');
    this.shutter = button('shutter', () => say(PHOTO.shutter), () => void this.shoot(), '↵');
    this.shutter.append(h('span', { class: 'sw-camera__release' }));

    const dials = h('div', { class: 'sw-camera__dials' });
    const dial = (key: DialKey, label: () => string): void => {
      const value = h('span', { class: 'sw-dial__value' });
      const unit = h('span', { class: 'sw-dial__unit' });
      const extra = h('span', { class: 'sw-dial__extra' });
      const element = h('button', { class: `sw-dial sw-dial--${key}`, type: 'button', role: 'slider', 'aria-label': label() }, value, unit, extra);
      const d: Dial = { key, element, value, unit, extra, label };
      this.dials.push(d);
      dials.append(element);
      this.tooltip.attach(element, () => `${label()} · ${say(PHOTO.dialHint)}`);
      this.listen(d);
    };
    dial('focal', () => say(PHOTO.focal));
    dial('focus', () => say(PHOTO.focus));
    dial('aperture', () => say(PHOTO.aperture));
    dial('shutter', () => say(PHOTO.shutterTime));
    dial('iso', () => say(mode.state.autoIso ? PHOTO.isoAuto : PHOTO.iso));
    dial('compensation', () => say(mode.state.autoIso ? PHOTO.compensation : PHOTO.meter));
    dial('kelvin', () => say(PHOTO.kelvin));

    const time = h('div', { class: 'sw-camera__group' }, leave, this.timeButton, this.rateButton, frame);
    const end = h('div', { class: 'sw-camera__group' }, this.moreButton, this.shutter);
    const bar = h('div', { class: 'sw-camera__bar', role: 'toolbar', 'aria-label': say(PHOTO.bar) },
      h('div', { class: 'sw-camera__glass' }), time, h('div', { class: 'sw-camera__rule' }), dials, h('div', { class: 'sw-camera__rule' }), end);
    this.details = this.buildDetails();
    this.status = h('div', { class: 'sw-camera__status', role: 'status', 'aria-live': 'polite' });
    this.mark = h('div', { class: 'sw-camera__mark', 'aria-hidden': 'true' });
    this.legend = usualDevice() === 'mouse' ? this.buildLegend() : null;
    this.element = h('div', { class: 'sw-camera', hidden: !mode.active }, this.mark, this.status, this.legend, this.details, bar, this.tooltip.element);

    signal.addEventListener('abort', mode.on((event) => this.changed(event)));
    addEventListener('keydown', (e) => this.key(e), { signal });
    this.update();
  }

  get active(): boolean { return this.mode.active; }
  toggle(): void { this.mode.toggle(); }
  leave(): void { this.mode.leave(); }
  /** Escape: folds style and format away, or else leaves the photo mode. */
  back(): void {
    if (!this.details.hidden) this.fold(false);
    else this.mode.leave();
  }

  // ------------------------------------------------------------------ building

  private buildDetails(): HTMLElement {
    const { context, mode } = this;
    const { signal } = context;
    const say = (text: { de: string; en: string }): string => context.text(text);
    const rows: HTMLElement[] = [];
    const row = (label: string, ...content: HTMLElement[]): void => {
      rows.push(h('div', { class: 'sw-camera__row' }, h('span', { class: 'sw-camera__name' }, label), ...content));
    };
    const choice = <T extends string | number>(key: PhotoKey, options: { value: T; text: string }[], label: string): HTMLElement => {
      const group = h('div', { class: 'sw-camera__choice', role: 'radiogroup', 'aria-label': label });
      const buttons = options.map((o) => {
        const b = h('button', { class: 'sw-camera__option', type: 'button', role: 'radio' }, o.text);
        b.addEventListener('click', () => mode.set(key, o.value as never), { signal });
        group.append(b);
        return b;
      });
      this.refresh.push(() => buttons.forEach((b, i) => setAttribute(b, 'aria-checked', String(mode.state[key] === options[i].value))));
      return group;
    };
    const toggle = (key: 'grid' | 'preview', label: string): HTMLElement => {
      const b = h('button', { class: 'sw-camera__switch', type: 'button', role: 'switch', 'aria-label': label }, h('span', { class: 'sw-camera__knob' }));
      b.addEventListener('click', () => mode.set(key, !mode.state[key]), { signal });
      this.refresh.push(() => setAttribute(b, 'aria-checked', String(mode.state[key])));
      return b;
    };
    const slider = (key: 'vignette' | 'aberration' | 'grain', label: string): HTMLElement => {
      const input = h('input', { class: 'sw-camera__range', type: 'range', min: 0, max: 100, step: 1, 'aria-label': label });
      const out = h('span', { class: 'sw-camera__amount' });
      input.addEventListener('input', () => mode.set(key, Number(input.value) / 100), { signal });
      // The arrows belong to the slider here, not to the flight.
      input.addEventListener('keydown', (e) => e.stopPropagation(), { signal });
      this.refresh.push(() => {
        const v = Math.round(mode.state[key] * 100);
        if (document.activeElement !== input) input.value = String(v);
        setText(out, `${v} %`);
      });
      return h('div', { class: 'sw-camera__slide' }, input, out);
    };
    const aspects = (Object.keys(ASPECTS) as AspectId[]).map((id) => ({ value: id, text: id }));
    row(say(PHOTO.aspect), choice('aspect', aspects, say(PHOTO.aspect)));
    row(say(PHOTO.grid), toggle('grid', say(PHOTO.grid)));
    row(say(PHOTO.vignette), slider('vignette', say(PHOTO.vignette)));
    row(say(PHOTO.aberration), slider('aberration', say(PHOTO.aberration)));
    row(say(PHOTO.grain), slider('grain', say(PHOTO.grain)));
    const pixels = h('span', { class: 'sw-camera__amount' });
    this.refresh.push(() => { const [w, hh] = mode.shotSize(); setText(pixels, `${w} × ${hh}`); });
    row(say(PHOTO.size), choice('size', [1, 2, 3].map((n) => ({ value: n, text: `${n}×` })), say(PHOTO.size)), pixels);
    row(say(PHOTO.preview), toggle('preview', say(PHOTO.preview)));
    const touch = matchMedia('(pointer: coarse)').matches;
    const keys = h('p', { class: 'sw-camera__keys' }, say(touch ? PHOTO.touchKeys : PHOTO.keys));
    return h('div', { class: 'sw-camera__details', hidden: true }, h('div', { class: 'sw-camera__glass' }), ...rows, keys);
  }

  /** The keys that matter most, as key caps in the corner: what big games show in their photo modes. */
  private buildLegend(): HTMLElement {
    const { context } = this;
    const say = (text: { de: string; en: string }): string => context.text(text);
    const items: [string[], { de: string; en: string }][] = [
      [['MouseRight'], PHOTO.look], [['KeyW', 'KeyA', 'KeyS', 'KeyD'], PHOTO.fly], [['MouseLeft'], PHOTO.focusHere],
      [['Wheel'], PHOTO.zoom], [['Enter'], PHOTO.shoot], [['Escape'], PHOTO.quit],
    ];
    const legend = h('div', { class: 'sw-camera__legend', role: 'note', 'aria-label': say(PHOTO.legend) });
    const draw = (): void => {
      legend.replaceChildren(...items.map(([keys, label]) => {
        const caps = keys.flatMap((key) => keyCaps(key, context.language)).map((cap) => (cap.icon
          ? h('kbd', { class: 'sw-key sw-key--picture', role: 'img', 'aria-label': cap.title }, icon(cap.icon))
          : h('kbd', { class: 'sw-key' }, cap.text)));
        return h('span', { class: 'sw-camera__legend-item' }, h('span', { class: 'sw-camera__legend-keys' }, ...caps), say(label));
      }));
    };
    draw();
    // On other keyboard layouts the letters follow once the browser has told them.
    void loadKeyboardLayout().then(() => { if (!context.signal.aborted) draw(); });
    return legend;
  }

  /** Drag, wheel and keys on a dial. */
  private listen(d: Dial): void {
    const { signal } = this.context;
    const { element } = d;
    let start: { x: number; y: number; steps: number; id: number } | null = null;
    element.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { x: e.clientX, y: e.clientY, steps: 0, id: e.pointerId };
      try { element.setPointerCapture(e.pointerId); } catch { /* gone */ }
    }, { signal });
    element.addEventListener('pointermove', (e) => {
      if (!start || e.pointerId !== start.id) return;
      // Right and up turn the dial up.
      const along = e.clientX - start.x - (e.clientY - start.y);
      const steps = Math.trunc(along / DRAG);
      if (steps !== start.steps) {
        this.mode.turnDial(d.key, steps - start.steps);
        start.steps = steps;
        element.classList.add('sw-dial--turning');
      }
    }, { signal });
    const end = (): void => { start = null; element.classList.remove('sw-dial--turning'); };
    element.addEventListener('pointerup', end, { signal });
    element.addEventListener('pointercancel', end, { signal });
    element.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX;
      if (delta) this.mode.turnDial(d.key, Math.sign(delta));
    }, { signal, passive: false });
    element.addEventListener('keydown', (e) => {
      const steps = ({ ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 3, PageDown: -3, Home: -99, End: 99 } as Record<string, number>)[e.key];
      if (!steps) return;
      e.preventDefault();
      e.stopPropagation();
      this.mode.turnDial(d.key, steps);
    }, { signal });
  }

  // ------------------------------------------------------------------ behaviour

  private fold(open = this.details.hidden !== false): void {
    this.details.hidden = !open;
    this.element.classList.toggle('sw-camera--details', open);
    setAttribute(this.moreButton, 'aria-expanded', String(open));
    if (open) this.update();
  }

  /** Keys of the photo mode that are not the flight's: Enter, Space, comma, full stop, G, F. */
  private key(e: KeyboardEvent): void {
    const { mode } = this;
    if (!mode.active || e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
    switch (e.code) {
      case 'Enter': case 'NumpadEnter': void this.shoot(); break;
      case 'Space': mode.toggleTime(); break;
      case 'Period': mode.step(); break;
      case 'Comma': mode.slower(); break;
      case 'KeyG': mode.set('grid', !mode.state.grid); break;
      case 'KeyF': mode.focusAt(0.5, 0.5); break;
      default: return;
    }
    e.preventDefault();
  }

  private changed(event: string): void {
    const { mode } = this;
    if (event === 'mode') {
      this.element.hidden = !mode.active;
      if (!mode.active) { this.fold(false); this.tooltip.hide(); }
    }
    if (event === 'focus') this.showFocus();
    if (event === 'progress') {
      this.element.classList.toggle('sw-camera--busy', mode.busy);
      this.shutter.style.setProperty('--sw-progress', String(mode.progress));
      if (mode.busy) this.say(`${this.context.text(PHOTO.exposing)} … ${Math.round(mode.progress * 100)} %`, 0);
      else this.say('', 0);
    }
    this.update();
  }

  private say(text: string, ms: number): void {
    clearTimeout(this.statusTimer);
    setText(this.status, text);
    this.status.classList.toggle('sw-camera__status--shown', text !== '');
    if (ms) this.statusTimer = window.setTimeout(() => this.say('', 0), ms);
  }

  private showFocus(): void {
    const { mode, context } = this;
    const at = mode.focusPoint;
    this.say(`${context.text(PHOTO.focused)} ${this.format('focus').join(' ')}`, 1400);
    if (!at || context.reducedMotion()) return;
    const scale = context.scale();
    this.mark.style.translate = `${((at.u * innerWidth) / scale).toFixed(1)}px ${((at.v * innerHeight) / scale).toFixed(1)}px`;
    this.mark.classList.remove('sw-camera__mark--shown');
    void this.mark.offsetWidth;
    this.mark.classList.add('sw-camera__mark--shown');
  }

  private update(): void {
    const { mode } = this;
    const s = mode.state;
    for (const d of this.dials) {
      const [value, unit, extra = ''] = this.format(d.key);
      setText(d.value, value);
      setText(d.unit, unit);
      setText(d.extra, extra);
      setAttribute(d.element, 'aria-valuetext', `${value} ${unit} ${extra}`.trim());
      setAttribute(d.element, 'aria-label', d.label());
    }
    const comp = this.dials.find((d) => d.key === 'compensation')!.element;
    comp.classList.toggle('sw-dial--meter', !s.autoIso);
    this.dials.find((d) => d.key === 'iso')!.element.classList.toggle('sw-dial--auto', s.autoIso);
    this.dials.find((d) => d.key === 'kelvin')!.element.classList.toggle('sw-dial--neutral', s.kelvin === KELVIN.daylight);
    this.timeButton.replaceChildren(icon(mode.running ? ICON.pause : ICON.play));
    setAttribute(this.timeButton, 'aria-label', this.context.text(mode.running ? PHOTO.pause : PHOTO.play));
    setAttribute(this.timeButton, 'aria-pressed', String(!mode.running));
    const rate = mode.rate === 1 ? '1×' : mode.rate === 0.25 ? '¼×' : '⅒×';
    setText(this.rateButton, rate);
    this.rateButton.classList.toggle('sw-camera__button--on', mode.running && mode.rate < 1);
    this.shutter.disabled = mode.busy;
    if (!this.details.hidden) for (const f of this.refresh) f();
  }

  /** A dial's value as a camera shows it: number and unit. */
  private format(key: DialKey): [string, string, string?] {
    const { mode, context } = this;
    const s = mode.state;
    const de = context.language === 'de';
    const num = (v: number, digits: number): string => {
      const t = v.toFixed(digits);
      return de ? t.replace('.', ',') : t;
    };
    switch (key) {
      case 'focal': return [String(Math.round(s.focal)), 'mm'];
      case 'focus':
        if (s.focus >= 999) return ['∞', ''];
        if (s.focus < 1) return [String(Math.round(s.focus * 100)), 'cm'];
        return [num(s.focus, s.focus < 10 ? 1 : 0), 'm'];
      case 'aperture': return [`f/${s.aperture < 10 ? s.aperture.toFixed(1).replace(/\.0$/, '') : Math.round(s.aperture)}`, ''];
      case 'shutter': {
        const t = s.shutter;
        if (t >= 0.95) return [num(t, 0), 's'];
        if (t >= 0.3) return [num(t, 1), 's'];
        return [`1/${Math.round(1 / t)}`, 's'];
      }
      case 'iso': {
        const iso = s.autoIso ? mode.readout.iso : s.iso;
        // Auto picks any value; shown as the nearest third stop, as cameras do.
        const shown = s.autoIso ? thirdStop(iso) : iso;
        // Brighter than ISO 50 allows: the camera puts on a neutral density filter, in whole stops.
        const nd = s.autoIso ? Math.round(mode.filter) : 0;
        return [`${s.autoIso ? 'A ' : ''}${shown}`, 'ISO', nd > 0 ? `ND ${nd}` : ''];
      }
      case 'compensation': {
        const v = s.autoIso ? s.compensation : clampMeter(mode.readout.meter);
        const r = Math.round(v * 10) / 10;
        return [`${r > 0 ? '+' : r < 0 ? '−' : '±'}${num(Math.abs(r), 1)}`, 'EV'];
      }
      case 'kelvin': return [String(s.kelvin), 'K'];
    }
  }
}

const THIRDS = [50, 64, 80, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 10000, 12800];
function thirdStop(iso: number): number {
  return THIRDS.reduce((a, b) => (Math.abs(Math.log(b / iso)) < Math.abs(Math.log(a / iso)) ? b : a));
}
const clampMeter = (v: number): number => Math.max(-9.9, Math.min(9.9, v));
